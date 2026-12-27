#!/usr/bin/env bun
/**
 * Tribe plugin server — stable adapter supervisor.
 *
 * The MCP server runtime lives in `tribe-wire/stdio`. This file is the plugin's
 * stable invocation point: it owns Claude Code's stdio channel and supervises
 * one adapter child, replacing that child without replacing the host channel.
 *
 * Why this exists: Claude Code's `.mcp.json` `command` runs a single
 * script. Pointing it at `node_modules/tribe-wire/.../stdio-adapter.mjs`
 * is brittle (resolution depends on dist layout); pointing it at this
 * file gives us a stable entry path that survives package layout changes.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { fileURLToPath } from "node:url"
import { readDaemonCodeView } from "tribe-wire/lib/code-identity"
import { parseTribeArgs } from "tribe-wire/lib/config-light"
import { TRIBE_BUN_FLAGS } from "tribe-wire/lib/daemon-environment"
import { resolveSocketPath } from "tribe-wire/lib/socket"
import { isTribeNameShape } from "tribe-wire/lib/persona-name"
import {
  adapterEntryForRoot,
  codeRootWaitWindowMs,
  evaluateAdapterRestart,
  evaluateCodeRootWait,
  judgeSeatAncestry,
  PROVIDER_PARENT_REMEDY,
  resolveProviderParentPid,
  type ProviderParent,
} from "./supervisor-policy.ts"
import {
  buildPluginAdapterEnvironment,
  PLUGIN_PERSONA_REFUSAL_EXIT_CODE,
  PLUGIN_REEXEC_EXIT_CODE,
} from "./supervisor-environment.ts"
import { NESTED_HOST_REFUSED_DECISION, recordAdapterExit, resolveAdapterExitRecord } from "./supervisor-exit-record.ts"
import {
  newSupervisorToken,
  resolveSupervisorClaimPath,
  resolveSupervisorClaimPollMs,
  startSupervisorClaimWatch,
  writeSupervisorClaim,
  type SupervisorClaimWatch,
} from "./supervisor-claim.ts"
import { readParentPid } from "tribe-wire/lib/process-parent"
import {
  TRIBE_NAME_ENV,
  TRIBE_PLUGIN_ADAPTER_CHILD_ENV,
  TRIBE_PLUGIN_HANDOVER_CATALOG_ENV,
  TRIBE_PLUGIN_HOST_INITIALIZE_ENV,
} from "tribe-wire/lib/session-identity-env"
import { tribeLaunchDelivery } from "tribe-wire/lib/mcp-surface"
import {
  startDegradedServer,
  startStdinProxy,
  type DegradedServer,
  type DegradedState,
  type StdinProxy,
} from "./supervisor-degraded.ts"

const PLUGIN_CHILD = TRIBE_PLUGIN_ADAPTER_CHILD_ENV
const REEXEC_EXIT_CODE = PLUGIN_REEXEC_EXIT_CODE
const REEXEC_JOINED_OFFSET = 1
const GENERATION_REEXEC_OFFSET = 2
const LAST_REEXEC_EXIT_CODE = REEXEC_EXIT_CODE + GENERATION_REEXEC_OFFSET + REEXEC_JOINED_OFFSET
const REMEDY =
  "tribe plugin adapter refused a repeated deterministic replacement; run /mcp reconnect after repairing the reported cause or reinstall the Tribe plugin."
/** The same socket the adapter child resolves: this argv's `--socket`, else TRIBE_SOCKET, else the XDG default. */
const DAEMON_SOCKET_PATH = resolveSocketPath(parseTribeArgs().socket)

function supervisedIdentity(
  message: unknown,
): { name: string; joined: boolean; announcedDelivery?: string } | undefined {
  if (typeof message !== "object" || message === null || !("tribePluginIdentity" in message)) return undefined
  const identity = (message as { tribePluginIdentity?: unknown }).tribePluginIdentity
  if (typeof identity !== "object" || identity === null) return undefined
  const { name, joined, announcedDelivery } = identity as {
    name?: unknown
    joined?: unknown
    announcedDelivery?: unknown
  }
  if (typeof name !== "string" || !isTribeNameShape(name) || typeof joined !== "boolean") return undefined
  return typeof announcedDelivery === "string" && announcedDelivery.length > 0
    ? { name, joined, announcedDelivery }
    : { name, joined }
}

function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }> {
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, error }))
    child.once("exit", (code, signal) => resolve({ code, signal }))
  })
}

function waitForRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs)
  })
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Why the wait for the daemon's landing root ended. `stopped` and `unpublished` both carry no root, and the caller
 * must tell them apart: only `unpublished` is the cold-start refusal. A `resolved` root still needs one stop
 * re-check before the spawn, because a stop handler can run while the reply is already in flight (28380).
 */
type AdapterCodeRoot =
  | { readonly kind: "resolved"; readonly root: string }
  | { readonly kind: "stopped" }
  | { readonly kind: "unpublished"; readonly reason: string }

/**
 * The landing root the daemon publishes, waited for with one named stderr line per attempt (27531). A COLD START
 * gives up after the measured window, because the host is waiting on this process for its MCP handshake; a RESPAWN
 * never gives up, because the host's MCP endpoint has to survive a daemon that is merely restarting. BOTH waits end
 * on the supervisor's own stop condition (28380): `isStopping` is read before every attempt, so a stop that arrives
 * while this is parked on the daemon ends the retry instead of leaving the supervisor waiting behind a host that has
 * already gone.
 */
async function resolveAdapterCodeRoot(
  isFirstSpawn: () => boolean,
  isStopping: () => boolean,
  onTry: (state: DegradedState) => void = () => {},
): Promise<AdapterCodeRoot> {
  const windowMs = codeRootWaitWindowMs(process.env, (line) => process.stderr.write(`${line}\n`))
  const waitStartedAt = Date.now()
  let attempt = 0
  for (;;) {
    if (isStopping()) return { kind: "stopped" }
    let failure: string
    try {
      const view = await readDaemonCodeView(DAEMON_SOCKET_PATH)
      if (view.root !== null) return { kind: "resolved", root: view.root }
      failure = "the daemon answered but published no code root (daemon.code_identity.root absent)"
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    const decision = evaluateCodeRootWait(
      { firstSpawn: isFirstSpawn(), waitedMs: Date.now() - waitStartedAt, attempt },
      { windowMs },
    )
    process.stderr.write(
      `tribe plugin supervisor: no landing root to spawn the adapter from (${failure}); attempt ${attempt + 1}` +
        (decision.giveUp ? `; ${decision.reason}\n` : `, retrying in ${decision.retryDelayMs} ms\n`),
    )
    if (decision.giveUp) return { kind: "unpublished", reason: `${failure}; ${decision.reason}` }
    onTry({ cause: failure, attempt: attempt + 1, nextInMs: decision.retryDelayMs })
    await waitForRetry(decision.retryDelayMs)
    attempt += 1
  }
}

async function superviseAdapter(): Promise<void> {
  // The wrapper is an implementation detail between the provider host and
  // the adapter. A managed Hab launch supplies the authoritative harness PID;
  // a standalone plugin uses the wrapper's actual provider parent. Capture the
  // resolved boundary once so every child/re-exec reports one logical owner.
  let providerParent: ProviderParent
  try {
    providerParent = resolveProviderParentPid(process.env, process, processExists, (line) =>
      process.stderr.write(`${line}\n`),
    )
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : PROVIDER_PARENT_REMEDY}\n`)
    process.exitCode = 2
    return
  }
  let active: ChildProcess | null = null
  let stopping = false
  let consecutiveReexecs = 0
  let lastRetryDelayMs = 0
  let firstSpawn = true
  let resumeJoined = false
  let reportedJoined = false
  // 28743 — this supervisor lives for one provider session, so it is the process
  // that remembers an announcement the replaced adapter child had made. The child
  // reports the signature after it writes the banner; every later spawn is seeded
  // with it and announces only when the acknowledged mode differs.
  let announcedDelivery: string | undefined
  // The host keeps its last tools/list response across child replacements until it lists again.
  let servedCatalog: string | undefined
  let claimWatch: SupervisorClaimWatch | null = null
  // #42077: set once a cold start answered the host itself; the stdin proxy exists once a landing adapter took over.
  let degraded: DegradedServer | null = null
  let stdinProxy: StdinProxy | null = null
  const exitRecord = resolveAdapterExitRecord(process.env)
  // 29567: a provider run inside this seat inherits the seat's launch declaration. Its supervisor must neither claim
  // the seat's slot nor connect as the seat, so it records its own row in the seat's exit record and exits.
  const ancestry = judgeSeatAncestry(providerParent.declared ? providerParent.pid : null, process.ppid, readParentPid)
  if (ancestry.kind === "unmeasured") process.stderr.write(`${ancestry.warning}\n`)
  if (ancestry.kind === "nested") {
    recordAdapterExit(exitRecord, {
      adapterPid: undefined,
      code: null,
      signal: null,
      decision: NESTED_HOST_REFUSED_DECISION,
      reason: ancestry.reason,
    })
    process.stderr.write(`tribe plugin supervisor: ${ancestry.reason}; exit 2\n`)
    process.exitCode = 2
    return
  }
  const launchName = process.env[TRIBE_NAME_ENV]?.trim()
  let resumeName = launchName && isTribeNameShape(launchName) ? launchName : undefined
  const forward = (signal: NodeJS.Signals) => {
    stopping = true
    claimWatch?.stop()
    active?.kill(signal)
  }
  process.once("SIGINT", () => forward("SIGINT"))
  process.once("SIGTERM", () => forward("SIGTERM"))

  // #27459 gap-5 - claim this launch's supervisor slot. A host can spawn a new
  // MCP supervisor without closing the old stdio pipe; the old adapter then
  // never sees EOF and the old pair lingers for days. The newest supervisor
  // takes the claim over on its own start, and this one yields on the next poll.
  const claimPath = resolveSupervisorClaimPath(process.env)
  if (claimPath !== null) {
    const token = newSupervisorToken()
    try {
      writeSupervisorClaim(claimPath, { token, pid: process.pid, atMs: Date.now() })
      claimWatch = startSupervisorClaimWatch({
        path: claimPath,
        token,
        pollMs: resolveSupervisorClaimPollMs(process.env),
        onSuperseded: () => {
          process.stderr.write(
            "tribe plugin supervisor: a newer supervisor for this launch took over the claim; exiting\n",
          )
          forward("SIGTERM")
        },
      })
    } catch (error) {
      // NO SILENT ERRORS: no claim means no takeover, and the reason is named.
      process.stderr.write(
        `tribe plugin supervisor: could not claim ${claimPath} ` +
          `(${error instanceof Error ? error.message : String(error)}); a superseded supervisor will not yield\n`,
      )
    }
  }

  while (!stopping) {
    const startedAt = Date.now()
    const resolution = await resolveAdapterCodeRoot(
      // Once degraded, the cold start is over: the wait never gives up again (respawn policy).
      () => firstSpawn && degraded === null,
      () => stopping,
      (state) => degraded?.note(state),
    )
    if (resolution.kind === "unpublished") {
      // #42077 (@cto 2933146c, 1074102d): the cold start's handshake budget is spent and the daemon has published no
      // landing root. Giving up here used to be terminal: no claude-acp or codex host respawns an MCP server, so
      // the seat stayed without Tribe for the life of its host process (2026-12-08: eight hosted seats). The
      // supervisor now answers the host itself from the adapter's own surface (data, never adapter code: 27531)
      // and keeps waiting for the root with the respawn backoff, forever; the handover below starts the landing
      // adapter when it appears. No exit row: nothing exited, and the seat is visibly not joined meanwhile.
      const launch = tribeLaunchDelivery(
        buildPluginAdapterEnvironment(process.env, providerParent.pid, undefined, exitRecord.path, announcedDelivery),
      )
      const role = parseTribeArgs().role
      degraded = startDegradedServer(
        launch,
        typeof role === "string" ? role : undefined,
        { cause: resolution.reason, attempt: 0, nextInMs: 0 },
        {
          input: process.stdin,
          write: (line) => process.stdout.write(line),
          log: (line) => process.stderr.write(`${line}\n`),
          // The host left before any root appeared: end the wait, as the handshake budget used to (@dev/12 d08b23ba).
          onHostGone: () => {
            stopping = true
            claimWatch?.stop()
          },
        },
      )
      continue
    }
    // A stop handler may have run while that reply was in flight, and neither the wait nor this path used to look
    // (28380): a child born now would outlive the host that just went away, and the forwarded signal has no active
    // child to reach. The stop is named, because a supervisor that quits without a line is a silent error.
    if (resolution.kind === "stopped" || stopping) {
      process.stderr.write(
        "tribe plugin supervisor: stop observed while waiting for the daemon's landing root; no adapter was started\n",
      )
      return
    }
    const codeRoot = resolution.root
    const canResumeJoined = resumeJoined && resumeName !== undefined
    // #42077 handover: the first spawn after a degraded start takes the session over as a respawn. The host's
    // stdin has been read by the supervisor, so from here on it reaches every adapter through a pipe the supervisor
    // feeds: first the bytes read but not yet parsed, then everything after (@cto 1074102d condition 2).
    let hostInitialize: string | undefined
    if (degraded !== null && stdinProxy === null) {
      const handover = degraded.handover()
      stdinProxy = startStdinProxy(process.stdin, handover.remainder)
      servedCatalog = handover.servedCatalogDigest ?? ""
      hostInitialize = JSON.stringify(handover.hostInitialize)
    }
    const stdio: Array<"inherit" | "pipe" | "ignore" | "ipc" | number> = [
      stdinProxy === null ? "inherit" : "pipe",
      "inherit",
      "inherit",
      "ipc",
    ]
    const args = [...TRIBE_BUN_FLAGS, adapterEntryForRoot(codeRoot), ...process.argv.slice(2)]
    active = spawn(process.execPath, args, {
      stdio,
      env: {
        ...buildPluginAdapterEnvironment(
          process.env,
          providerParent.pid,
          canResumeJoined && resumeName !== undefined ? { name: resumeName } : undefined,
          exitRecord.path,
          announcedDelivery,
        ),
        [TRIBE_PLUGIN_HANDOVER_CATALOG_ENV]: servedCatalog,
        [TRIBE_PLUGIN_HOST_INITIALIZE_ENV]: hostInitialize,
      },
    })
    if (stdinProxy !== null && active.stdin !== null) stdinProxy.attach(active.stdin)
    const handedOver = hostInitialize !== undefined
    if (handedOver) {
      process.stderr.write(
        `tribe plugin supervisor: degraded session handed to the landing adapter (pid ${active.pid ?? "unknown"}, root ${codeRoot})\n`,
      )
    }
    firstSpawn = false
    let registrationLogged = !handedOver
    const child = active
    child.on("message", (message) => {
      if (active !== child) return
      if (
        typeof message === "object" &&
        message !== null &&
        "tribePluginCatalog" in message &&
        typeof message.tribePluginCatalog === "string" &&
        /^[0-9a-f]{32}$/u.test(message.tribePluginCatalog)
      ) {
        servedCatalog = message.tribePluginCatalog
        return
      }
      const identity = supervisedIdentity(message)
      if (identity !== undefined) {
        resumeName = identity.name
        reportedJoined = identity.joined
        if (identity.announcedDelivery !== undefined) announcedDelivery = identity.announcedDelivery
        if (!registrationLogged) {
          registrationLogged = true
          process.stderr.write(
            `tribe plugin supervisor: the landing adapter registered as ${identity.name} after the degraded start; tribe is connected\n`,
          )
        }
      }
    })
    const adapterPid = active.pid
    const result = await waitForExit(active)
    active = null
    const exit = { adapterPid, code: result.code, signal: result.signal, error: result.error }
    if (stopping) {
      recordAdapterExit(exitRecord, { ...exit, decision: "host-stop" })
      return
    }
    // Code 0 means only that the host closed the adapter's stdin: a replacement
    // would inherit fd 0 at EOF, so this endpoint is done. A signal aimed at the
    // child alone exits 128+signo and takes the retry path below (25661).
    if (!result.error && result.code === 0) {
      recordAdapterExit(exitRecord, { ...exit, decision: "clean-exit" })
      process.exitCode = 0
      return
    }
    if (!result.error && result.code === PLUGIN_PERSONA_REFUSAL_EXIT_CODE) {
      // The adapter already printed the daemon's repair message. This exit is
      // reserved for that decided refusal, so neither retry nor print again.
      recordAdapterExit(exitRecord, { ...exit, decision: "stop" })
      process.exitCode = 2
      return
    }

    const requestedReexec =
      result.code !== null && result.code >= REEXEC_EXIT_CODE && result.code <= LAST_REEXEC_EXIT_CODE
    let maxConsecutiveReexecs: number | undefined
    if (requestedReexec && result.code !== null) {
      const reexecOffset = result.code - REEXEC_EXIT_CODE
      resumeJoined = reexecOffset % GENERATION_REEXEC_OFFSET === REEXEC_JOINED_OFFSET
      const generationChange = reexecOffset >= GENERATION_REEXEC_OFFSET
      maxConsecutiveReexecs = generationChange ? Number.POSITIVE_INFINITY : 1
    } else {
      // The wrapper is the provider's stable stdio endpoint. An unexpected
      // adapter crash must not tear that endpoint down and require a human
      // /mcp reconnect. Preserve the adapter's last authoritative join state
      // and apply the same capped, jittered backoff used for daemon-generation
      // replacements. The retry count is deliberately unbounded: this wrapper
      // is the provider's only MCP endpoint, so exhausting it converts a child
      // fault into a permanent `Transport closed` for the live host session.
      resumeJoined = reportedJoined
      maxConsecutiveReexecs = Number.POSITIVE_INFINITY
    }
    const decision = evaluateAdapterRestart(
      consecutiveReexecs,
      lastRetryDelayMs,
      Date.now() - startedAt,
      maxConsecutiveReexecs,
    )
    consecutiveReexecs = decision.consecutiveReexecs
    lastRetryDelayMs = decision.retryDelayMs
    recordAdapterExit(exitRecord, {
      ...exit,
      decision: decision.retry ? "retry" : "stop",
      attempt: decision.consecutiveReexecs,
      ...(decision.retry ? { retryDelayMs: decision.retryDelayMs } : {}),
    })
    if (!decision.retry) {
      const cause = result.error?.message ?? `exit=${String(result.code)} signal=${String(result.signal)}`
      process.stderr.write(`${REMEDY} (${cause})\n`)
      process.exitCode = 2
      return
    }
    if (!requestedReexec) {
      const cause = result.error?.message ?? `exit=${String(result.code)} signal=${String(result.signal)}`
      process.stderr.write(
        `tribe plugin adapter exited unexpectedly; retrying in ${decision.retryDelayMs}ms ` +
          `(attempt ${decision.consecutiveReexecs}, ${cause})\n`,
      )
    }
    await waitForRetry(decision.retryDelayMs)
  }
  claimWatch?.stop()
}

if (process.env[PLUGIN_CHILD] === "1") await import("tribe-wire/stdio")
else await superviseAdapter()
