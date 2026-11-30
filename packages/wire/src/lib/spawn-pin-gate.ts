/**
 * @ag/tribe/21052 — stale-pin daemon auto-spawn gate.
 *
 * Observed during the 2026-07-10 d463c5b lifecycle rollout: the moment the old
 * daemon was terminated for a controlled replacement, an adapter's
 * connect-failure fallback auto-spawned a daemon FROM ITS OWN (stale) source
 * tree and won the socket — silently resurrecting the pin the operator had
 * just retired. The replacement daemon then found the socket taken and exited
 * politely. Nothing was loud about the downgrade.
 *
 * The mechanism here makes that class fail closed without any new
 * gate/script/manifest:
 *
 *   - The daemon, immediately after BINDING the socket, writes a sidecar file
 *     `<socketPath>.pin` recording the source pin it runs (the existing
 *     code-pin capture). The file intentionally survives the daemon's death —
 *     "the last pin that ever bound this socket" is exactly the reference an
 *     auto-spawner must not downgrade past.
 *   - Every auto-spawn path (adapter `connectOrStart` fallback, and the daemon
 *     boot itself as the second door) evaluates its OWN source pin against the
 *     sidecar before spawning/binding:
 *
 *       equal                      → allow (normal restart of the same code)
 *       no sidecar / unknown pins  → allow, loudly (cannot prove; standalone
 *                                    deploys must not brick — same philosophy
 *                                    as code-pin's "never a false fresh")
 *       sidecar pin NOT an object
 *       in the source tree         → REFUSE (a newer tree always contains its
 *                                    ancestors, so a tree that has never seen
 *                                    the last-bound pin is provably not a
 *                                    descendant of it)
 *       source pin IS an ancestor
 *       of the sidecar pin         → REFUSE (proven downgrade — the observed
 *                                    incident)
 *       diverged (neither contains
 *       the other)                 → allow, loudly (dev forks are legitimate;
 *                                    the class killed here is resurrect-OLDER)
 *
 * The one window this cannot close by construction: the very first upgrade,
 * before the new pin has ever bound (the sidecar still names the old pin, and
 * old == old is a legal restart). That window belongs to the operator's
 * controlled-replace rail (terminate → immediately start from the verified
 * checkout), which is how the d463c5b rollout ultimately succeeded.
 */

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { createLogger } from "loggily"
import { HAB_LAUNCH_REQUIRED_MARKERS } from "../daemon-environment.ts"
import { HAB_SERVICE_NAME_ENV, HAB_SESSION_HABITAT_ROOT_ENV } from "./hab-session-env.ts"

const log = createLogger("tribe:spawn-pin-gate")

/** Source identity belongs to the probed checkout, never to a caller-selected git context. */
function gitProbeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
}

/**
 * `reason` is the operator-facing explanation. A refusal always carries one;
 * an allow carries one only when it is loud, and null in the silent case.
 */
export type SpawnSourceDecision = { allow: true; reason: string | null } | { allow: false; reason: string }

const short = (sha: string): string => sha.slice(0, 12)

/**
 * Pure decision over facts the IO layer gathers. Deterministically unit-tested;
 * no git, no fs.
 */
export function evaluateSpawnSource(input: {
  /** HEAD pin of the tree the daemon script would run from (null = no git). */
  sourcePin: string | null
  /** Pin recorded by the last daemon that bound this socket (null = no sidecar). */
  lastBoundPin: string | null
  /** Is lastBoundPin a known object in the source tree? (null = not checked). */
  lastPinKnownToSource: boolean | null
  /** Is sourcePin an ancestor of lastBoundPin? (null = not provable). */
  sourceIsAncestorOfLast: boolean | null
  /**
   * Is lastBoundPin an ancestor of sourcePin, i.e. is this a forward upgrade? (null or absent = not asked or not
   * provable). Without it, a forward move and a fork look alike: both answer false to the question above (25074).
   */
  lastIsAncestorOfSource?: boolean | null
}): SpawnSourceDecision {
  const { sourcePin, lastBoundPin, lastPinKnownToSource, sourceIsAncestorOfLast } = input
  const lastIsAncestorOfSource = input.lastIsAncestorOfSource ?? null
  if (!lastBoundPin) return { allow: true, reason: null } // nothing ever bound — first start
  if (!sourcePin) {
    return {
      allow: true,
      reason: `spawn source has no resolvable git pin; last bound pin is ${short(lastBoundPin)} — cannot prove freshness, allowing loudly`,
    }
  }
  if (sourcePin === lastBoundPin) return { allow: true, reason: null }
  if (lastPinKnownToSource === false) {
    return {
      allow: false,
      reason: `stale spawn source: tree at ${short(sourcePin)} does not contain last-bound pin ${short(lastBoundPin)} — a descendant always contains its ancestors; refusing to resurrect older code (21052)`,
    }
  }
  if (sourceIsAncestorOfLast === true) {
    return {
      allow: false,
      reason: `stale spawn source: ${short(sourcePin)} is an ancestor of last-bound pin ${short(lastBoundPin)} — refusing to resurrect older code (21052)`,
    }
  }
  if (lastIsAncestorOfSource === true) return { allow: true, reason: null } // a forward upgrade
  if (sourceIsAncestorOfLast === false && lastIsAncestorOfSource === false) {
    return {
      allow: true,
      reason: `spawn source ${short(sourcePin)} diverges from last-bound pin ${short(lastBoundPin)} (neither is the other's ancestor) — allowing loudly (dev fork?)`,
    }
  }
  return {
    allow: true,
    reason: `ancestry of spawn source ${short(sourcePin)} vs last-bound pin ${short(lastBoundPin)} is indeterminate — cannot prove staleness, allowing loudly`,
  }
}

/** Sidecar path convention: right next to the socket, survives daemon death. */
export function pinSidecarPath(socketPath: string): string {
  return `${socketPath}.pin`
}

export interface PinSidecar {
  pin: string
  pid: number
  atMs: number
  /** Who bound the socket (24906); null for a sidecar written before the owner was recorded. */
  owner: SocketOwner | null
}

/** Best-effort read; a missing or corrupt sidecar is null (first start / legacy). */
export function readPinSidecar(socketPath: string): PinSidecar | null {
  const p = pinSidecarPath(socketPath)
  if (!existsSync(p)) return null
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as Partial<PinSidecar>
    if (typeof parsed.pin === "string" && parsed.pin.length >= 7) {
      return {
        pin: parsed.pin,
        pid: Number(parsed.pid ?? 0),
        atMs: Number(parsed.atMs ?? 0),
        owner: isSocketOwner(parsed.owner) ? parsed.owner : null,
      }
    }
  } catch {
    /* corrupt sidecar = no evidence; the gate stays loud-but-open */
  }
  return null
}

/** Called by the daemon RIGHT AFTER binding the socket. Never throws. */
export function writePinSidecar(
  socketPath: string,
  pin: string | null,
  pid: number = process.pid,
  owner: SocketOwner = socketOwnerForBinder(process.env),
): void {
  if (!pin) return // no provable pin (standalone/no-git) — leave prior evidence in place
  try {
    writeFileSync(pinSidecarPath(socketPath), JSON.stringify({ pin, pid, atMs: Date.now(), owner }))
  } catch (err) {
    log.warn?.(`could not write pin sidecar for ${socketPath}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 24906 — who last bound the socket, recorded beside its pin. hab restarts the
 * daemon it owns; a client, or a binder outside hab, must not start one in its
 * place. Observed 2026-09-17: hab's wire daemon stopped at 09:35:31 and
 * unlinked its socket, and four seconds later a tribe CLI poll started a
 * standalone supervisor that held the rail outside hab.
 */
export type SocketOwner = `hab:${string}` | "standalone"

function isSocketOwner(value: unknown): value is SocketOwner {
  return value === "standalone" || (typeof value === "string" && /^hab:\S+$/u.test(value))
}

function habServiceOf(owner: SocketOwner): string | null {
  return owner === "standalone" ? null : owner.slice("hab:".length)
}

/** A binder's owner comes from its own env: `hab:<service>` under a hab service, else standalone. */
export function socketOwnerForBinder(env: Readonly<NodeJS.ProcessEnv>): SocketOwner {
  const service = env[HAB_SERVICE_NAME_ENV]?.trim()
  return service && !/\s/u.test(service) ? `hab:${service}` : "standalone"
}

/**
 * Pure owner decision. hab's own binder always proceeds; a binder outside hab
 * refuses a socket hab owned last. A sidecar that recorded no owner cannot
 * prove hab owns the socket, so it allows loudly, like an unprovable pin.
 */
export function evaluateSocketOwner(input: {
  lastOwner: SocketOwner | null
  binderOwner: SocketOwner
}): SpawnSourceDecision {
  if (habServiceOf(input.binderOwner) !== null) return { allow: true, reason: null }
  if (input.lastOwner === null) {
    return {
      allow: true,
      reason:
        "the socket's pin sidecar records no owner (written before 24906) — cannot prove hab owns this socket, allowing loudly",
    }
  }
  const service = habServiceOf(input.lastOwner)
  if (service === null) return { allow: true, reason: null }
  // `hh-hab` is the hh habitat's wrapper command (renamed from main-hab, 25149).
  return {
    allow: false,
    reason: `this socket was last bound by hab service "${service}", which hab restarts — refusing to start a daemon outside hab in its place; restart it with: hh-hab up ${service} (24906)`,
  }
}

/** The owner gate at a socket: no sidecar means nothing ever bound it, which allows silently. */
export function evaluateSocketOwnerForSocket(socketPath: string, binderOwner: SocketOwner): SpawnSourceDecision {
  const sidecar = readPinSidecar(socketPath)
  if (!sidecar) return { allow: true, reason: null }
  return evaluateSocketOwner({ lastOwner: sidecar.owner, binderOwner })
}

/**
 * A client hab launched never starts a daemon: hab owns the daemon it declares and brings it back.
 * The habitat root and launch id identify a managed seat, including hosted
 * provider children that lack the instruction anchor (39586).
 *
 * 33946: the marker test is the whole proof, and TRIBE_SOCKET is NOT one of the markers. On
 * 2026-11-12 a reboot wiped /run/user/3001 (socket and pin sidecar) while hab's wire unit was still
 * stuck spawning; a seat hook then minted a standalone daemon on hab's socket with no identity
 * verifier. The gate scoped itself by TRIBE_SOCKET, which hh.hab.tsx never exports for ordinary
 * seats, so `handed` was always undefined and the gate always allowed — inert exactly where it
 * mattered. A client hab launched does not start a daemon on ANY socket: hab supervises the one it
 * declares, and an explicit `tribe daemon`/`tribe-wire` start is the sanctioned manual door (it is
 * not a client start).
 *
 * A hab SERVICE is exempt: it is the supervised binder itself, and its hot-reload mints the
 * lifecycle owner for the socket it owns.
 */
export function evaluateHabLaunchedClient(input: {
  env: Readonly<NodeJS.ProcessEnv>
  socketPath: string
}): SpawnSourceDecision {
  const { env, socketPath } = input
  if (!HAB_LAUNCH_REQUIRED_MARKERS.every((name) => env[name]?.trim())) return { allow: true, reason: null }
  if (env[HAB_SERVICE_NAME_ENV]?.trim()) return { allow: true, reason: null }
  return {
    allow: false,
    reason:
      `@gate/wire-managed-socket-owned: Wire daemon unavailable at ${socketPath}. ` +
      `Contact the Wire service owner for habitat ${env[HAB_SESSION_HABITAT_ROOT_ENV]}. ` +
      "If Hab supervises Wire, restore it with: hh-hab up wire",
  }
}

function git(cwd: string, args: string[]): { status: number; stdout: string } {
  try {
    const stdout = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      env: gitProbeEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    })
    return { status: 0, stdout: stdout.trim() }
  } catch (err) {
    const status = (err as { status?: number }).status
    return { status: typeof status === "number" ? status : 1, stdout: "" }
  }
}

/**
 * Gather the decision facts for a daemon script path, then decide. IO wrapper
 * over the pure predicate — call sites log `reason` and either proceed or
 * refuse based on `allow`.
 */
export function evaluateSpawnSourceForScript(daemonScript: string, socketPath: string): SpawnSourceDecision {
  return evaluateSpawnSourceForTree(dirname(daemonScript), socketPath)
}

/** Same gate keyed by a directory inside the source tree (the daemon's own boot door). */
export function evaluateSpawnSourceForTree(tree: string, socketPath: string): SpawnSourceDecision {
  const sidecar = readPinSidecar(socketPath)
  if (!sidecar) return { allow: true, reason: null }
  const head = git(tree, ["rev-parse", "HEAD"])
  const sourcePin = head.status === 0 && head.stdout !== "" ? head.stdout : null
  let lastPinKnownToSource: boolean | null = null
  let sourceIsAncestorOfLast: boolean | null = null
  let lastIsAncestorOfSource: boolean | null = null
  if (sourcePin && sourcePin !== sidecar.pin) {
    lastPinKnownToSource = git(tree, ["cat-file", "-e", `${sidecar.pin}^{commit}`]).status === 0
    if (lastPinKnownToSource) {
      const ancestry = (from: string, to: string): boolean | null => {
        const status = git(tree, ["merge-base", "--is-ancestor", from, to]).status
        return status === 0 ? true : status === 1 ? false : null
      }
      sourceIsAncestorOfLast = ancestry(sourcePin, sidecar.pin)
      lastIsAncestorOfSource = ancestry(sidecar.pin, sourcePin)
    }
  }
  return evaluateSpawnSource({
    sourcePin,
    lastBoundPin: sidecar.pin,
    lastPinKnownToSource,
    sourceIsAncestorOfLast,
    lastIsAncestorOfSource,
  })
}
