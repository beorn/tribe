#!/usr/bin/env bun
/**
 * Live-run driver for #44360/#44392: put the ahp-host plugin into the running wire,
 * prove one Hightea turn reaches a seat, and roll it back.
 *
 * The steps are separate on purpose — a live run is observed between them:
 *
 *   join     register once with Hightea (POST /api/ws/<team>/join/<code>); the host
 *            owner's hostId+secret land in <state-dir>/host.json (0600), never in git
 *            and never in a message.
 *   seat     write <state-dir>/seats.json for one seat (the file the plugin's
 *            agents/list reads). @dev/4 is the first live seat.
 *   restart  restart the wire service and confirm the plugin reports active. The
 *            plugin is file-gated: it is inert when host.json+seats.json are absent,
 *            so rollback is `rollback` (move the files aside) plus the same restart.
 *   capture  read the first turn's log lines from the daemon log, prove no token
 *            material appears in them, and write them under <artifacts-dir>.
 *   rollback take the host offline: move the files aside, restart, confirm inert.
 *   status   print what the daemon says about the plugin right now.
 *   all      join, seat, restart, capture.
 *
 * Every expected resource that is missing fails loudly and names what was looked at
 * (path, command, filter). A "no lines" answer is never silent: it prints the exact
 * log path and the exact filter that matched nothing.
 *
 * Usage:
 *   bun packages/daemon/scripts/ahp-live-run.ts <step> [flags]
 *   Flags: --state-dir, --artifacts-dir, --service (default wire), --seat,
 *          --member-id, --wake (push|pull), --log, --timeout-ms, --https-base,
 *          --team, --join-code, --json
 */
import { existsSync, mkdirSync, chmodSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const HOST_SCHEMA = "tribe.ahp-host/host/1"
export const SEATS_SCHEMA = "tribe.ahp-host/seats/1"
export const PLUGIN_NAME = "ahp-host"
export const LOG_NAMESPACE = "tribe:ahp-host"
/** The plugin is env-gated: without these in the resolved wire env it reports unavailable (rollback = unset + restart). */
export const GATE_ENV = ["TRIBE_AHP_URL", "TRIBE_AHP_TEAM"] as const

export interface HostRecord {
  schema: typeof HOST_SCHEMA
  hostId: string
  secret: string
  joinedAt: string
}

export interface SeatRow {
  seat: string
  memberId: string
  wake: "push" | "pull"
}

export interface SeatsFile {
  schema: typeof SEATS_SCHEMA
  seats: SeatRow[]
}

export class LiveRunError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LiveRunError"
  }
}

/** Parse the join answer. The body's keys are named on refusal, never its values (it carries the secret). */
export function parseJoinAnswer(body: unknown, joinedAt: string): HostRecord {
  const pick = (value: unknown): { hostId?: unknown; secret?: unknown } =>
    value && typeof value === "object" ? (value as { hostId?: unknown; secret?: unknown }) : {}
  const outer = pick(body)
  const inner = pick((body as { result?: unknown } | undefined)?.result)
  const hostId = outer.hostId ?? inner.hostId
  const secret = outer.secret ?? inner.secret
  if (typeof hostId !== "string" || hostId.length === 0 || typeof secret !== "string" || secret.length === 0) {
    const keys = body && typeof body === "object" ? Object.keys(body as object) : []
    throw new LiveRunError(
      `join answer carries no hostId+secret at the top level or under result; keys received: [${keys.join(", ")}]`,
    )
  }
  return { schema: HOST_SCHEMA, hostId, secret, joinedAt }
}

/** Upsert one seat row; a seat named twice is refused rather than silently overwritten. */
export function upsertSeat(file: SeatsFile | undefined, row: SeatRow): SeatsFile {
  const seats = file?.seats ?? []
  const existing = seats.findIndex((s) => s.seat === row.seat)
  if (existing !== -1 && seats[existing]!.memberId !== row.memberId) {
    throw new LiveRunError(
      `seat ${row.seat} already has memberId ${seats[existing]!.memberId}; refusing to overwrite with ${row.memberId}`,
    )
  }
  const next = existing === -1 ? [...seats, row] : seats.map((s) => (s.seat === row.seat ? row : s))
  return { schema: SEATS_SCHEMA, seats: next }
}

/**
 * The token-absent proof's mechanical half: no captured line may contain the host secret,
 * and at least one line must look like the relayed turn. Both failures name the log path.
 */
export function assertNoTokenMaterial(lines: string[], secret: string, source: string): void {
  if (secret.length === 0) throw new LiveRunError("host secret is empty; refusing to call the proof token-absent")
  const leaked = lines.filter((line) => line.includes(secret))
  if (leaked.length > 0) {
    throw new LiveRunError(`${leaked.length} captured line(s) from ${source} contain the host secret; not token-absent`)
  }
}

export function assertTurnSeen(lines: string[], filter: string, logPath: string, waitedMs: number): void {
  if (lines.length === 0) {
    throw new LiveRunError(
      `no log lines matched ${JSON.stringify(filter)} in ${logPath} within ${waitedMs} ms; ` +
        `the wire may not have loaded the plugin, or its logger name changed`,
    )
  }
  if (!lines.some((line) => /turn|relay/i.test(line))) {
    throw new LiveRunError(
      `${lines.length} line(s) matched ${JSON.stringify(filter)} in ${logPath}, but none names a turn or relay; ` +
        `the first turn may not have happened yet`,
    )
  }
}

/**
 * `tribe status` prints one line per plugin the daemon considered (#43728):
 * `    ahp-host: active`, `    name: inactive — reason`, `    name: DOWN — cause`.
 * A missing line is a loud failure that names every plugin line that was printed.
 */
export function parsePluginStatus(text: string): Record<string, unknown> {
  const line = text.split("\n").find((l) => new RegExp(`^\\s*${PLUGIN_NAME}: `).test(l))
  if (!line) {
    const seen = text
      .split("\n")
      .map((l) => l.match(/^\s{4}([A-Za-z0-9_/-]+): (active|inactive|DOWN)/))
      .filter((m): m is RegExpMatchArray => m !== null)
      .map((m) => m[1])
    throw new LiveRunError(
      `tribe status printed no plugin line for ${PLUGIN_NAME}; plugin lines seen: [${seen.join(", ")}] ` +
        `(the wire may not have the ahp-host plugin registered yet)`,
    )
  }
  const match = line.trim().match(new RegExp(`^${PLUGIN_NAME}: (active|inactive|DOWN)(?: — (.*))?$`))
  if (!match) throw new LiveRunError(`cannot parse the ${PLUGIN_NAME} plugin line: ${JSON.stringify(line)}`)
  const [, state, detail] = match
  return state === "active"
    ? { name: PLUGIN_NAME, active: true }
    : { name: PLUGIN_NAME, active: false, [state === "DOWN" ? "error" : "reason"]: detail ?? "no reason recorded" }
}

// ---------------------------------------------------------------------------
// Step plumbing
// ---------------------------------------------------------------------------

interface Options {
  stateDir: string
  artifactsDir: string
  service: string
  seat: string
  memberId?: string
  wake: "push" | "pull"
  log?: string
  timeoutMs: number
  httpsBase?: string
  team?: string
  joinCode?: string
  json: boolean
}

export function defaultStateDir(): string {
  const habitat = "/hh/main.hab/state/tribe/ahp-host"
  return process.env.AHP_HOST_STATE_DIR ?? habitat
}

export function defaultLogPath(): string {
  return process.env.LOG_FILE ?? join(process.env.HOME ?? homedir(), ".local/share/tribe/daemon.log")
}

function parseOptions(argv: string[]): { step: string; options: Options } {
  const [step, ...rest] = argv
  if (!step) throw new LiveRunError("missing step (join|seat|restart|capture|rollback|status|all)")
  const options: Options = {
    stateDir: defaultStateDir(),
    artifactsDir: join(defaultStateDir(), "artifacts"),
    service: "wire",
    seat: "@dev/4",
    wake: "push",
    timeoutMs: 300_000,
    json: false,
  }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!
    const value = () => {
      const v = rest[++i]
      if (v === undefined) throw new LiveRunError(`${flag} needs a value`)
      return v
    }
    switch (flag) {
      case "--state-dir": options.stateDir = value(); break
      case "--artifacts-dir": options.artifactsDir = value(); break
      case "--service": options.service = value(); break
      case "--seat": options.seat = value(); break
      case "--member-id": options.memberId = value(); break
      case "--wake": {
        const wake = value()
        if (wake !== "push" && wake !== "pull") throw new LiveRunError(`--wake must be push or pull, got ${wake}`)
        options.wake = wake
        break
      }
      case "--log": options.log = value(); break
      case "--timeout-ms": options.timeoutMs = Number(value()); break
      case "--https-base": options.httpsBase = value(); break
      case "--team": options.team = value(); break
      case "--join-code": options.joinCode = value(); break
      case "--json": options.json = true; break
      default: throw new LiveRunError(`unknown flag ${flag}`)
    }
  }
  return { step, options }
}

function say(options: Options, line: string): void {
  if (!options.json) process.stdout.write(`${line}\n`)
}

function report(options: Options, value: Record<string, unknown>): void {
  if (options.json) process.stdout.write(`${JSON.stringify(value)}\n`)
}

function hostPath(options: Options): string {
  return join(options.stateDir, "host.json")
}
function seatsPath(options: Options): string {
  return join(options.stateDir, "seats.json")
}

function readJson<T>(path: string, what: string): T {
  if (!existsSync(path)) throw new LiveRunError(`${what} is missing at ${path}; nothing was read`)
  return JSON.parse(readFileSync(path, "utf8")) as T
}

async function restartService(options: Options): Promise<void> {
  say(options, `restart: hh-hab restart ${options.service}`)
  const restart = Bun.spawnSync(["hh-hab", "restart", options.service], { stdout: "pipe", stderr: "pipe" })
  if (restart.exitCode !== 0) {
    throw new LiveRunError(
      `hh-hab restart ${options.service} exited ${restart.exitCode}: ${restart.stderr.toString().trim()}`,
    )
  }
  say(options, "restart: waiting for the wire to answer health")
  const deadline = Date.now() + 90_000
  let last = "no attempt"
  while (Date.now() < deadline) {
    const health = Bun.spawnSync(["bun", "packages/wire/src/cli.ts", "health", "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    last = health.exitCode === 0 ? "ok" : `${health.exitCode}: ${health.stderr.toString().trim()}`
    if (health.exitCode === 0) {
      say(options, `restart: wire healthy (health --json answered)`)
      return
    }
    await Bun.sleep(1000)
  }
  throw new LiveRunError(`wire did not become healthy within 90 s of restarting ${options.service}; last: ${last}`)
}

/** Read the resolved plan and refuse when the env gate is absent — an env-gated plugin restarts inert otherwise. */
function assertGateEnv(options: Options): void {
  const plan = Bun.spawnSync(["hh-hab", "config", "print"], { stdout: "pipe", stderr: "pipe" })
  if (plan.exitCode !== 0) {
    throw new LiveRunError(`hh-hab config print exited ${plan.exitCode}: ${plan.stderr.toString().trim()}`)
  }
  const doc = JSON.parse(plan.stdout.toString()) as { habitants?: Array<{ name?: string; env?: Record<string, unknown> }> }
  const wire = doc.habitants?.find((h) => h.name === options.service)
  if (!wire) {
    throw new LiveRunError(
      `the resolved plan names no habitant ${options.service}; habitant names: [${(doc.habitants ?? []).map((h) => String(h.name)).join(", ")}]`,
    )
  }
  const env = wire.env ?? {}
  const missing = GATE_ENV.filter((key) => !(key in env) || String(env[key] ?? "").length === 0)
  if (missing.length > 0) {
    throw new LiveRunError(
      `the resolved ${options.service} env has no ${missing.join(", ")}; the plugin is env-gated, so declare them in /hh/hh.hab.tsx and run hh-hab up ${options.service} before this restart`,
    )
  }
}

async function pluginStatus(options: Options): Promise<Record<string, unknown>> {
  const status = Bun.spawnSync(["bun", "packages/wire/src/cli.ts", "status"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  if (status.exitCode !== 0) {
    throw new LiveRunError(`tribe status exited ${status.exitCode}: ${status.stderr.toString().trim()}`)
  }
  return parsePluginStatus(status.stdout.toString())
}

async function joinHost(options: Options): Promise<void> {
  const { httpsBase, team, joinCode } = options
  if (!httpsBase || !team || !joinCode) {
    throw new LiveRunError("join needs --https-base, --team and --join-code (or their env names below)")
  }
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 })
  const url = `${httpsBase.replace(/\/$/, "")}/api/ws/${encodeURIComponent(team)}/join/${encodeURIComponent(joinCode)}`
  say(options, `join: POST ${url.replace(/\/join\/.*$/, "/join/<code>")}`)
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  const text = await response.text()
  if (!response.ok) throw new LiveRunError(`join answered HTTP ${response.status} from ${url.replace(/\/join\/.*$/, "/join/<code>")}`)
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new LiveRunError("join answer is not JSON; refusing to guess the hostId")
  }
  const record = parseJoinAnswer(body, new Date().toISOString())
  const path = hostPath(options)
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  say(options, `join: wrote ${path} (0600) for hostId ${record.hostId}`)
  report(options, { step: "join", hostId: record.hostId, path })
}

async function seat(options: Options): Promise<void> {
  if (!options.memberId) throw new LiveRunError("seat needs --member-id (the Hightea member id for this seat)")
  const path = seatsPath(options)
  const current = existsSync(path) ? readJson<SeatsFile>(path, "seat file") : undefined
  const next = upsertSeat(current, { seat: options.seat, memberId: options.memberId, wake: options.wake })
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  say(options, `seat: wrote ${path} with ${next.seats.length} seat(s): ${next.seats.map((s) => `${s.seat} (${s.wake})`).join(", ")}`)
  report(options, { step: "seat", path, seats: next.seats.map((s) => ({ seat: s.seat, wake: s.wake })) })
}

async function restart(options: Options): Promise<void> {
  assertGateEnv(options)
  const missing = [hostPath(options), seatsPath(options)].filter((p) => !existsSync(p))
  if (missing.length > 0) {
    throw new LiveRunError(`cannot restart with the plugin enabled: missing ${missing.join(", ")} (run join and seat first)`)
  }
  await restartService(options)
  const plugin = await pluginStatus(options)
  if (plugin.active !== true) {
    throw new LiveRunError(
      `plugin ${PLUGIN_NAME} is not active after restart: ${JSON.stringify(plugin)} (host.json and seats.json are present at ${options.stateDir})`,
    )
  }
  say(options, `restart: plugin ${PLUGIN_NAME} active`)
  report(options, { step: "restart", plugin })
}

async function capture(options: Options): Promise<void> {
  const logPath = options.log ?? defaultLogPath()
  if (!existsSync(logPath)) {
    throw new LiveRunError(`daemon log ${logPath} does not exist; nothing was captured (set --log or LOG_FILE)`)
  }
  const startOffset = statSync(logPath).size
  say(options, `capture: from ${logPath} at byte ${startOffset}, filter ${JSON.stringify(LOG_NAMESPACE)}, ${options.timeoutMs} ms`)
  const lines: string[] = []
  const deadline = Date.now() + options.timeoutMs
  while (Date.now() < deadline) {
    const current = statSync(logPath).size
    if (current < startOffset) {
      throw new LiveRunError(`${logPath} shrank below the capture start (${current} < ${startOffset}); the log rotated`)
    }
    if (current > startOffset) {
      const chunk = readFileSync(logPath).subarray(startOffset).toString("utf8")
      for (const line of chunk.split("\n")) {
        if (line.includes(LOG_NAMESPACE)) lines.push(line)
      }
    }
    if (lines.some((line) => /turn|relay/i.test(line))) break
    await Bun.sleep(2000)
  }
  const host = readJson<HostRecord>(hostPath(options), "host record")
  assertTurnSeen(lines, LOG_NAMESPACE, logPath, options.timeoutMs)
  assertNoTokenMaterial(lines, host.secret, logPath)
  mkdirSync(options.artifactsDir, { recursive: true, mode: 0o700 })
  const artifact = join(options.artifactsDir, `ahp-turn-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`)
  writeFileSync(artifact, lines.join("\n") + "\n", { mode: 0o600 })
  say(options, `capture: ${lines.length} line(s) matched; no host secret in them; wrote ${artifact}`)
  report(options, { step: "capture", lines: lines.length, artifact, tokenAbsent: true })
}

async function rollback(options: Options): Promise<void> {
  const moved: string[] = []
  for (const path of [seatsPath(options), hostPath(options)]) {
    if (existsSync(path)) {
      renameSync(path, `${path}.rolled-back-${Date.now()}`)
      moved.push(path)
    }
  }
  say(options, moved.length > 0 ? `rollback: moved aside ${moved.join(", ")}` : `rollback: nothing to move in ${options.stateDir}`)
  await restartService(options)
  const plugin = await pluginStatus(options)
  if (plugin.active === true) {
    throw new LiveRunError(
      `plugin ${PLUGIN_NAME} is still active after rollback (${options.stateDir} files moved: ${moved.join(", ") || "none"})`,
    )
  }
  say(options, `rollback: plugin ${PLUGIN_NAME} inert (${String(plugin.reason ?? plugin.error ?? "unavailable")})`)
  try {
    assertGateEnv(options)
    say(options, `rollback: warning: ${GATE_ENV.join("/")} are still in the resolved ${options.service} env; unset them so the next restart cannot re-enable the plugin`)
  } catch {
    say(options, `rollback: ${GATE_ENV.join("/")} absent from the resolved ${options.service} env`)
  }
  report(options, { step: "rollback", plugin, moved })
}

async function status(options: Options): Promise<void> {
  const plugin = await pluginStatus(options)
  say(options, `status: ${JSON.stringify(plugin)}`)
  report(options, { step: "status", plugin })
}

async function main(argv: string[]): Promise<void> {
  const { step, options } = parseOptions(argv)
  switch (step) {
    case "join": return joinHost(options)
    case "seat": return seat(options)
    case "restart": return restart(options)
    case "capture": return capture(options)
    case "rollback": return rollback(options)
    case "status": return status(options)
    case "all": {
      if (existsSync(hostPath(options)) && !options.joinCode) {
        say(options, `all: host record exists at ${hostPath(options)}; skipping join (pass --join-code to re-join)`)
      } else {
        await joinHost(options)
      }
      await seat(options)
      await restart(options)
      await capture(options)
      return
    }
    default:
      throw new LiveRunError(`unknown step ${step} (join|seat|restart|capture|rollback|status|all)`)
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`ahp-live-run: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
