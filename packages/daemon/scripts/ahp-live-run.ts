#!/usr/bin/env bun
/**
 * Live-run driver for #44360/#44392: put the ahp-host plugin into the running wire,
 * prove one Hightea turn reaches a seat, and roll it back.
 *
 * The seams are the daemon's own (#44360, @dev/30):
 *   - join is `tribe ahp join <code> --origin <url> --team <slug>`; it mints the host
 *     secret and writes host-secret + host-join.json under teams/<workspaceId>.
 *   - use --team with a workspace id or a slug and --origin to distinguish
 *     staging and production. Rollback leaves only that workspace.
 *
 * Steps are separate because a live run is observed between them:
 *   join | seat | restart | capture | rollback | status | all
 *
 * Every expected resource that is missing fails loudly and names what was looked
 * at (path, command, filter). A "no lines" answer is never silent: it prints the
 * exact log path and the exact filter that matched nothing.
 *
 * Usage:
 *   bun packages/daemon/scripts/ahp-live-run.ts <step> [flags]
 *   Flags: --origin, --team, --code, --state-dir, --artifacts-dir, --service
 *          (default wire), --seats-file, --seat, --member-id, --log,
 *          --timeout-ms, --json
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { leaveTeam, readJoinRecord, scanTeams } from "tribe-wire/lib/ahp-host-join"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const PLUGIN_NAME = "ahp-host"
export const LOG_NAMESPACE = "tribe:ahp-host"
export const NOT_JOINED = "AHP_HOST_NOT_JOINED"

export interface JoinRecord {
  origin: string
  workspaceId: string
  hostId: string
  state: "pending" | "registered"
  agentMemberId?: string
}

export class LiveRunError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LiveRunError"
  }
}

/** Tribe's data folder for this host, the same rule as wire's ahp-host-secret.ts. */
export function ahpStateDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const dataHome = env.XDG_DATA_HOME?.trim() || resolve(env.HOME?.trim() || homedir(), ".local/share")
  return resolve(dataHome, "tribe", "ahp-host")
}

export interface AhpFiles {
  dir: string
  secret: string
  join: string
}

export function ahpFiles(dir: string): AhpFiles {
  return { dir, secret: join(dir, "host-secret"), join: join(dir, "host-join.json") }
}

/** `tribe ahp join --json` prints this with ok:true; the secret is never in it. */
export function parseJoinReceipt(value: unknown): JoinRecord {
  if (!value || typeof value !== "object") throw new LiveRunError("join printed no JSON object; nothing was read")
  const doc = value as Record<string, unknown>
  if (doc.ok !== true) {
    throw new LiveRunError(
      `join refused: ${String(doc.code ?? "no code")} ${String(doc.error ?? doc.detail ?? "no detail")}`,
    )
  }
  const origin = doc.origin
  const workspaceId = doc.workspaceId
  const hostId = doc.hostId
  const state = doc.state
  if (typeof origin !== "string" || typeof workspaceId !== "string" || typeof hostId !== "string") {
    throw new LiveRunError(
      `join receipt lacks origin/workspaceId/hostId; keys received: [${Object.keys(doc).join(", ")}]`,
    )
  }
  if (state !== "pending" && state !== "registered") {
    throw new LiveRunError(`join receipt has state ${JSON.stringify(state)}; expected pending or registered`)
  }
  return {
    origin,
    workspaceId,
    hostId,
    state,
    ...(typeof doc.agentMemberId === "string" ? { agentMemberId: doc.agentMemberId } : {}),
  }
}

/** The file gate itself: both files present and the join record readable as Tribe's own shape. */
export function assertHostJoined(files: AhpFiles): JoinRecord {
  const missing = [files.secret, files.join].filter((path) => !existsSync(path))
  if (missing.length > 0) {
    throw new LiveRunError(
      `this Tribe is not joined: missing ${missing.join(", ")}; run the join step first (tribe ahp join)`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(files.join, "utf8"))
  } catch {
    throw new LiveRunError(`${files.join} is not JSON; remove the folder and join again`)
  }
  return parseJoinReceipt({ ...(parsed as Record<string, unknown>), ok: true })
}

/** The host secret as the proof's needle; never printed. */
export function readSecret(files: AhpFiles): string {
  const secret = readFileSync(files.secret, "utf8").trim()
  if (secret.length === 0) throw new LiveRunError(`${files.secret} is empty; refusing to call the proof token-absent`)
  return secret
}

/**
 * The token-absent proof's mechanical half: no captured line may contain the host secret.
 * The failure names the log path, never the secret.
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
  if (!lines.some((line) => /turn|relay|wake/i.test(line))) {
    throw new LiveRunError(
      `${lines.length} line(s) matched ${JSON.stringify(filter)} in ${logPath}, but none names a turn, relay or wake; ` +
        `the first turn may not have happened yet`,
    )
  }
}

/**
 * Lane 2's seat file (@dev/28, #44360): teams/<workspaceId>/ahp-seats.json, re-read on a poll.
 * A missing or invalid file refuses by name and every createSession is AGENT_NOT_MAPPED.
 */
export interface SeatFile {
  v: 1
  workspaceId: string
  seats: Array<{ seat: string; memberId: string }>
}

export function parseSeatFile(value: unknown): SeatFile {
  if (!value || typeof value !== "object") throw new LiveRunError("seat file is not a JSON object")
  const doc = value as Record<string, unknown>
  if (doc.v !== 1) throw new LiveRunError("seat file is not version 1; this script writes v 1")
  if (typeof doc.workspaceId !== "string" || doc.workspaceId.trim() === "") {
    throw new LiveRunError("seat file has no workspaceId")
  }
  if (!Array.isArray(doc.seats)) throw new LiveRunError("seat file has no seats array")
  const seats = doc.seats.map((row: unknown) => {
    const r = row as Record<string, unknown> | null
    if (!r || typeof r.seat !== "string" || typeof r.memberId !== "string") {
      throw new LiveRunError("seat file row is not {seat, memberId}")
    }
    if (r.memberId.length > 128) throw new LiveRunError("a seat memberId exceeds 128 characters")
    return { seat: r.seat, memberId: r.memberId }
  })
  return { v: 1, workspaceId: doc.workspaceId, seats }
}

/** Upsert one seat; a different workspace or member for the same seat is refused, never overwritten. */
export function upsertSeat(row: { seat: string; memberId: string }, workspaceId: string, file?: SeatFile): SeatFile {
  if (row.seat !== row.seat.trim()) throw new LiveRunError("the seat name has surrounding space")
  if (!row.seat.startsWith("@")) throw new LiveRunError("the seat name is not a @name")
  if (row.memberId.trim() === "") throw new LiveRunError("memberId is empty; nothing to write")
  if (file && file.workspaceId !== workspaceId) {
    throw new LiveRunError("the seat file belongs to another workspace; refusing to mix two teams")
  }
  const seats = file?.seats ?? []
  const at = seats.findIndex((s) => s.seat === row.seat)
  if (at !== -1 && seats[at]?.memberId !== row.memberId) {
    throw new LiveRunError("that seat already maps to another memberId; refusing to overwrite it")
  }
  if (seats.some((s) => s.memberId === row.memberId && s.seat !== row.seat)) {
    throw new LiveRunError("that memberId is already another seat; lane 2 refuses a duplicate member")
  }
  const next = at === -1 ? [...seats, row] : seats.map((s) => (s.seat === row.seat ? row : s))
  return { v: 1, workspaceId, seats: next }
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
  seatsFile?: string
  log?: string
  timeoutMs: number
  origin?: string
  team?: string
  code?: string
  json: boolean
}

export function defaultLogPath(): string {
  return process.env.LOG_FILE ?? join(process.env.HOME ?? homedir(), ".local/share/tribe/daemon.log")
}

function parseOptions(argv: string[]): { step: string; options: Options } {
  const [step, ...rest] = argv
  if (!step) throw new LiveRunError("missing step (join|seat|restart|capture|rollback|status|all)")
  const stateDir = ahpStateDir()
  const options: Options = {
    stateDir,
    artifactsDir: join(stateDir, "artifacts"),
    service: "wire",
    seat: "@dev/4",
    timeoutMs: 300_000,
    json: false,
  }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    const value = () => {
      const v = rest[++i]
      if (v === undefined) throw new LiveRunError(`${flag} needs a value`)
      return v
    }
    switch (flag) {
      case "--state-dir":
        options.stateDir = resolve(value())
        break
      case "--artifacts-dir":
        options.artifactsDir = resolve(value())
        break
      case "--service":
        options.service = value()
        break
      case "--seat":
        options.seat = value()
        break
      case "--member-id":
        options.memberId = value()
        break
      case "--seats-file":
        options.seatsFile = resolve(value())
        break
      case "--log":
        options.log = resolve(value())
        break
      case "--timeout-ms":
        options.timeoutMs = Number(value())
        break
      case "--origin":
        options.origin = value()
        break
      case "--team":
        options.team = value()
        break
      case "--code":
        options.code = value()
        break
      case "--json":
        options.json = true
        break
      default:
        throw new LiveRunError(`unknown flag ${flag}`)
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

function filesOf(options: Options): AhpFiles {
  const origin = options.origin && new URL(options.origin).origin
  const matches = scanTeams(options.stateDir).teams.filter(({ paths, workspaceId }) => {
    const record = readJoinRecord(paths)
    if (record.workspaceId !== workspaceId) throw new LiveRunError(`workspace mismatch in ${paths.join}`)
    return (
      (!origin || record.origin === origin) &&
      (!options.team || options.team === workspaceId || options.team === record.slug)
    )
  })
  if (!matches[0] || matches.length !== 1) {
    const why = matches.length ? "ambiguous team" : "no joined team"
    throw new LiveRunError(
      `${why} in ${options.stateDir}/teams for ${options.team ?? "*"} at ${origin ?? "*"}; select --team <workspaceId>`,
    )
  }
  return matches[0].paths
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
      say(options, "restart: wire healthy (health --json answered)")
      return
    }
    await Bun.sleep(1000)
  }
  throw new LiveRunError(`wire did not become healthy within 90 s of restarting ${options.service}; last: ${last}`)
}

function pluginStatus(): Record<string, unknown> {
  const status = Bun.spawnSync(["bun", "packages/wire/src/cli.ts", "status"], { stdout: "pipe", stderr: "pipe" })
  if (status.exitCode !== 0) {
    throw new LiveRunError(`tribe status exited ${status.exitCode}: ${status.stderr.toString().trim()}`)
  }
  return parsePluginStatus(status.stdout.toString())
}

function joinStep(options: Options): void {
  const { origin, team, code } = options
  if (!origin || !team || !code) {
    throw new LiveRunError(
      "join needs --code, --origin and --team (tribe ahp join <code> --origin <url> --team <slug>)",
    )
  }
  say(options, `join: tribe ahp join <code> --origin ${origin} --team ${team}`)
  const run = Bun.spawnSync(
    ["bun", "packages/wire/src/cli.ts", "ahp", "join", code, "--origin", origin, "--team", team, "--json"],
    { stdout: "pipe", stderr: "pipe" },
  )
  const out = run.stdout.toString().trim()
  if (out === "") {
    throw new LiveRunError(`tribe ahp join printed nothing on stdout; stderr: ${run.stderr.toString().trim()}`)
  }
  let receipt: unknown
  try {
    receipt = JSON.parse(out)
  } catch {
    throw new LiveRunError(`tribe ahp join printed non-JSON: ${JSON.stringify(out.slice(0, 200))}`)
  }
  const record = parseJoinReceipt(receipt)
  if (run.exitCode !== 0) throw new LiveRunError(`tribe ahp join exited ${run.exitCode} after printing a receipt`)
  const files = filesOf({ ...options, team: record.workspaceId, origin: record.origin })
  if (assertHostJoined(files).hostId !== record.hostId) {
    throw new LiveRunError(`host in ${files.join} does not match the join receipt`)
  }
  say(
    options,
    `join: host ${record.hostId} (workspace ${record.workspaceId}, ${record.state}) in ${files.dir}` +
      (record.agentMemberId === undefined ? "" : `; agentMemberId ${record.agentMemberId}`),
  )
  report(options, { step: "join", ...record, stateDir: files.dir })
}

function seatStep(options: Options): void {
  if (!options.memberId) throw new LiveRunError("seat needs --member-id (the Hightea member id for this seat)")
  const files = filesOf(options)
  const joined = assertHostJoined(files)
  const path = options.seatsFile ?? join(files.dir, "ahp-seats.json")
  const current = existsSync(path) ? parseSeatFile(JSON.parse(readFileSync(path, "utf8"))) : undefined
  const next = upsertSeat({ seat: options.seat, memberId: options.memberId }, joined.workspaceId, current)
  writeFileSync(path, JSON.stringify(next, null, 2), { mode: 0o600 })
  say(options, `seat: wrote ${path} with ${next.seats.length} seat(s) for workspace ${joined.workspaceId}`)
  report(options, { step: "seat", path, seats: next.seats.map((s) => s.seat) })
}

async function restart(options: Options): Promise<void> {
  assertHostJoined(filesOf(options))
  await restartService(options)
  const plugin = pluginStatus()
  if (plugin.active !== true) {
    throw new LiveRunError(
      `plugin ${PLUGIN_NAME} is not active after restart: ${JSON.stringify(plugin)} ` +
        `(host-secret and host-join.json are present in ${options.stateDir})`,
    )
  }
  say(options, `restart: plugin ${PLUGIN_NAME} active`)
  report(options, { step: "restart", plugin })
}

async function capture(options: Options): Promise<void> {
  const files = filesOf(options)
  const tag = `[team ${assertHostJoined(files).workspaceId}]`
  const logPath = options.log ?? defaultLogPath()
  if (!existsSync(logPath)) {
    throw new LiveRunError(`daemon log ${logPath} does not exist; nothing was captured (set --log or LOG_FILE)`)
  }
  const startOffset = statSync(logPath).size
  say(
    options,
    `capture: from ${logPath} at byte ${startOffset}, filter ${LOG_NAMESPACE} ${tag}, ${options.timeoutMs} ms`,
  )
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
        if (line.includes(LOG_NAMESPACE) && line.includes(tag)) lines.push(line)
      }
    }
    if (lines.some((line) => /turn|relay|wake/i.test(line))) break
    await Bun.sleep(2000)
  }
  const secret = readSecret(files)
  assertTurnSeen(lines, `${LOG_NAMESPACE} ${tag}`, logPath, options.timeoutMs)
  assertNoTokenMaterial(lines, secret, logPath)
  mkdirSync(options.artifactsDir, { recursive: true, mode: 0o700 })
  const artifact = join(options.artifactsDir, `ahp-turn-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`)
  writeFileSync(artifact, lines.join("\n") + "\n", { mode: 0o600 })
  say(options, `capture: ${lines.length} line(s) matched; no host secret in them; wrote ${artifact}`)
  report(options, { step: "capture", lines: lines.length, artifact, tokenAbsent: true })
}

function rollback(options: Options): void {
  const { workspaceId } = assertHostJoined(filesOf(options))
  const moved = leaveTeam(options.stateDir, workspaceId)
  say(options, `rollback: moved ${moved.from} to ${moved.to}`)
  report(options, { step: "rollback", moved })
}

function status(options: Options): void {
  const plugin = pluginStatus()
  say(options, `status: ${JSON.stringify(plugin)}`)
  report(options, { step: "status", plugin })
}

async function main(argv: string[]): Promise<void> {
  const { step, options } = parseOptions(argv)
  switch (step) {
    case "join":
      return joinStep(options)
    case "seat":
      return seatStep(options)
    case "restart":
      return restart(options)
    case "capture":
      return capture(options)
    case "rollback":
      return rollback(options)
    case "status":
      return status(options)
    case "all": {
      if (!options.code) {
        say(options, `all: already joined (${filesOf(options).join}); pass --code to re-join`)
      } else {
        joinStep(options)
      }
      seatStep(options)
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
