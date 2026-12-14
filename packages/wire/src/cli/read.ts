/** Read and inspect verbs for the canonical `tribe-wire` CLI. */

import { readFileSync, writeSync } from "node:fs"
import { constants as osConstants } from "node:os"
import { parseMembersObservation, type MemberObservation } from "../lib/member-observation.ts"
import { inspect } from "node:util"
import { Command, int } from "@silvery/commander"
import { cliOption, visibleCliProjectionForMcp } from "../command-descriptors.ts"
import {
  DEFAULT_INBOX_WAIT_TIMEOUT_MS,
  DEFAULT_INBOX_WAIT_READINESS_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  deriveInboxWaitCallTimeoutMs,
  parseInboxWaitResult,
  type InboxWaitResult,
} from "../lib/inbox-wait-options.ts"
import { InboxWaitGapController } from "../lib/inbox-wait-gap.ts"
import {
  INBOX_WAIT_READINESS_TIMEOUT,
  inboxWaitErrorKind,
  isRetryableInboxWaitError,
} from "../lib/inbox-wait-errors.ts"

// The retryable transport-error classifier has ONE owner now
// (../lib/inbox-wait-errors.ts, also exported as tribe-wire/lib/inbox-wait-errors
// for the seat-side consumer). Re-export it so this module's CLI surface is
// unchanged and no caller migrates (27397).
export { inboxWaitErrorKind, isRetryableInboxWaitError } from "../lib/inbox-wait-errors.ts"
import {
  connectToDaemon,
  resolveSocketPath,
  isSupportedProtocolVersion,
  TRIBE_PROTOCOL_VERSION,
  TRIBE_SUPPORTED_PROTOCOL_VERSIONS,
  type ConnectToDaemonOpts,
  type DaemonClient,
} from "../lib/socket.ts"
import { watchActivity } from "../lib/activity-watch.ts"
import { describeDaemonStderrLog } from "../lib/daemon-stderr-log.ts"
import { clearReaperExempt, listReaperExempt, setReaperExempt } from "../reaper-exempt.ts"
import { withCliDaemonClient } from "./daemon-client.ts"
import { JSON_TO_FILE_RECOVERY, jsonDestinationProblem, writeJsonStdout, writeJsonToFile } from "./json-output.ts"
import { TRIBE_FETCH_DEFAULT_LIMIT, TRIBE_FETCH_MAX_LIMIT, fetchLimitOutOfRangeMessage } from "../lib/fetch-limits.ts"
import { mcpJsonContent } from "./mcp-json-content.ts"
import { warnIfSelfTransportDown } from "./self-transport-warning.ts"
import {
  resolveCheckoutCodeIdentity,
  resolvePinDirection,
  type CheckoutCodeIdentity,
  type GitProbe,
  type PinDirection,
} from "../lib/code-identity.ts"
import { describeSettlementConflict, type BallSettlementReason } from "../lib/ball-outcome.ts"
import { HAB_ID_TOKEN_ENV, readIdentityTokenFromEnvironment } from "../lib/identity-token.ts"
import { HAB_SERVICE_NAME_ENV } from "../lib/hab-session-env.ts"
import { deliveryLedgerDir } from "../lib/delivery-ledger.ts"
import { buildFleetDeliveryReport, readDeliveryLedgers } from "../lib/delivery-report.ts"
import { HOSTED_WEBHOOK_CAUSE_PREFIX } from "../lib/hosted-webhook-wake.ts"
import { launchSender, registerLaunchSender } from "../service-send.ts"
import { readLaunchInboxTargetFromEnvironment } from "../launch-seat.ts"

const PENDING_CLI = visibleCliProjectionForMcp("pending")
const MEMBERS_CLI = visibleCliProjectionForMcp("members")
const FETCH_CLI = visibleCliProjectionForMcp("fetch")
const INBOX_WAIT_CLI = visibleCliProjectionForMcp("inbox.wait")
const REPAIR_CLI = visibleCliProjectionForMcp("repair")

const STALE_MANAGED_INBOX_DAEMON_ERROR =
  "Running Tribe daemon is stale and cannot resolve this managed inbox; update the module root before restarting the daemon. Use --session only for an explicit operator target."
const STALE_MANAGED_PENDING_DAEMON_ERROR =
  "Running Tribe daemon is stale and cannot resolve this managed pending owner; update the module root before restarting the daemon. Use --owner only for an explicit recovery or audit target."
const INBOX_WAIT_PROTOCOL_MISMATCH = "TRIBE_INBOX_WAIT_PROTOCOL_MISMATCH"

function pendingReadRecoveryCommand(expired: boolean, owed: boolean, staleMs: number | undefined): string {
  return [
    "tribe pending --owner <seat>",
    expired ? "--expired" : "",
    owed ? "--owed" : "",
    staleMs === undefined ? "" : `--stale ${staleMs / 1000}s`,
    "--json",
  ]
    .filter((part) => part.length > 0)
    .join(" ")
}

function pendingReadCliError(method: string, error: unknown, recoveryCommand: string): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown }).code
  const recoverableIdentityFailure =
    code === -32004 || code === -32003 || message === STALE_MANAGED_PENDING_DAEMON_ERROR
  if (method !== "cli_session_pending_read_v1" || !recoverableIdentityFailure) return message
  const punctuation = message.endsWith(".") ? "" : "."
  return (
    `${message}${punctuation} No pending query ran. ` +
    `For an explicit recovery or audit read, run '${recoveryCommand}'.`
  )
}

function invalidAuthenticatedPendingSnapshot(
  method: string,
  payload: { owner?: string; count?: number; pending?: PendingCliRow[] },
): boolean {
  if (method !== "cli_session_pending_read_v1") return false
  if (
    typeof payload.owner !== "string" ||
    payload.owner.length === 0 ||
    typeof payload.count !== "number" ||
    !Number.isSafeInteger(payload.count) ||
    payload.count < 0 ||
    !Array.isArray(payload.pending)
  ) {
    return true
  }
  return payload.count !== payload.pending.length
}

// ---------------------------------------------------------------------------
// Daemon connection
// ---------------------------------------------------------------------------

async function callDaemon(
  method: string,
  params?: Record<string, unknown>,
  missingDaemon: "exit" | "throw" = "exit",
  connectOpts?: ConnectToDaemonOpts,
): Promise<unknown> {
  return withCliDaemonClient(
    async (client) => {
      try {
        return await client.call(method, params)
      } catch (error) {
        const code = (error as { code?: string | number }).code
        if (code === -32601 && method.endsWith("_by_launch_v1")) {
          throw new Error(STALE_MANAGED_INBOX_DAEMON_ERROR)
        }
        if (code === -32601 && method === "cli_session_pending_read_v1") {
          throw new Error(STALE_MANAGED_PENDING_DAEMON_ERROR)
        }
        throw error
      }
    },
    missingDaemon,
    connectOpts,
  )
}

function cliInboxTargetParams(verb: string, session: string | undefined): Record<string, unknown> {
  if (session !== undefined) return { session }
  const target = readLaunchInboxTargetFromEnvironment(process.env)
  if (!target.ok) {
    // 25074 3d-1: the launch is the identity token's sid. A process without HAB_ID_TOKEN is not a hab launch, whatever
    // TRIBE_LAUNCH_ID or TRIBE_NAME it inherited, so it is refused rather than resolved to that seat's inbox.
    return refuseManagedInbox(verb, target.reason)
  }
  return {
    launch_id: target.launchId,
    id_token: target.idToken,
    ...(target.persona === undefined ? {} : { persona: target.persona }),
  }
}

/** A managed inbox request this process cannot make: one line before any daemon call, exit 1 as the uncaught error was. */
function refuseManagedInbox(verb: string, reason: string): never {
  console.error(`tribe ${verb}: ${reason}`)
  process.exit(1)
}

function cliInboxMethod(base: "status" | "wait" | "drain", session: string | undefined): string {
  return session === undefined ? `cli_inbox_${base}_by_launch_v1` : `cli_inbox_${base}`
}

interface RestartResult {
  error?: string
  restarting?: boolean
  reason?: string
  pid?: number
}

export function formatRestartResult(result: RestartResult): string {
  const pid = typeof result.pid === "number" ? ` (pid ${result.pid})` : ""
  const reason = result.reason ?? "manual restart"
  return `Restarting tribe daemon${pid}: ${reason}.`
}

interface StopResult {
  error?: string
  stopping?: boolean
  reason?: string
  pid?: number
}

export function formatStopResult(result: StopResult): string {
  const pid = typeof result.pid === "number" ? ` (pid ${result.pid})` : ""
  const reason = result.reason ?? "manual stop"
  return `Stopping tribe daemon${pid}: ${reason}. Clean exit 0 — no successor will be spawned.`
}

/** The hab supervisor context — hab stamps HAB_SERVICE_NAME into every
 * service environment, so its own lifecycle tooling may stop the daemon
 * without the --force ceremony. */
export function isHabSupervisorContext(env: { [HAB_SERVICE_NAME_ENV]?: string }): boolean {
  return typeof env[HAB_SERVICE_NAME_ENV] === "string" && env[HAB_SERVICE_NAME_ENV].trim() !== ""
}

export const STOP_REFUSAL_MESSAGE =
  "tribe stop: refusing to stop the shared coordination daemon — every registered session loses its rail. " +
  "Pass --force if you mean it. (Runs without --force only from the hab supervisor context, " +
  "i.e. HAB_SERVICE_NAME set.)"

// ---------------------------------------------------------------------------
// Formatting helpers (shared with the legacy CLI; same byte-for-byte output)
// ---------------------------------------------------------------------------

function fmtDur(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
}

function pad(s: string, n: number): string {
  return s.padEnd(n)
}

/**
 * Compact a cwd path for table display — strips the user's home prefix and
 * truncates to a reasonable width. `~/Code/pim/km-wt7` is more scannable
 * than `/Users/beorn/Code/pim/km-wt7`.
 */
function fmtCwd(cwd: string | undefined, maxWidth: number = 30): string {
  if (!cwd) return "—"
  const home = process.env.HOME ?? ""
  let display = home && cwd.startsWith(home) ? "~" + cwd.slice(home.length) : cwd
  if (display.length > maxWidth) {
    display = "…" + display.slice(display.length - (maxWidth - 1))
  }
  return display
}

// ---------------------------------------------------------------------------
// Types (subset of the daemon's reply shapes used by the read verbs)
// ---------------------------------------------------------------------------

/** Mirrors the daemon's TribePluginHandle — `error` present iff the load failed; `reason` present for actionable unavailability. */
interface PluginStatus {
  name: string
  active: boolean
  error?: string
  reason?: string
}

interface SessionInfo {
  id: string
  name: string
  role: string
  domains: string[]
  pid: number
  projectName?: string
  claudeSessionId: string | null
  connectedAt: number
  uptimeMs: number
  /**
   * Wall-clock ms since this session's last inbound request. Drives the
   * `IDLE` column in `tribe sessions` / `tribe health`. Spec:
   * `@km/tribe/15588-tribe-list-sessions`.
   */
  idleMs?: number
  /**
   * Working directory the session registered from. Same value as the
   * daemon's internal `project` field, surfaced under the `cwd`
   * alias to match the bead's vocabulary.
   */
  cwd?: string
  source: "daemon" | "db"
  conn?: string
}

interface Msg {
  id: string
  type: string
  sender: string
  recipient: string
  content: string
  bead_id: string | null
  ref: string | null
  request: string | null
  reply: string | null
  ts: number
}

export type { InboxWaitResult } from "../lib/inbox-wait-options.ts"

type InboxDrainResult = {
  session: string
  unread_count: number
  oldest_unread_age_min: number
  oldest_unread_ts: number
  drained_count: number
  events: Array<{
    type: string
    from: string
    content: string
  }>
}

type InboxWaitCall = (args: {
  session?: string
  timeoutMs: number
  wakeOnCorrelatedReply: boolean
  afterSeq?: number
  readiness?: { controller: InboxWaitGapController; rememberBaseline: (sequence: number) => void; lastError: unknown }
}) => Promise<InboxWaitChunkResult>

type InboxWaitChunkResult = InboxWaitResult & {
  /** Private daemon reconnect cursor; never exposed by the CLI. */
  baseline_seq?: number
}

/** @internal test seam (#44112): inbox-wait's clock. A reconnect scenario drives `sleep` on virtual time, so the
 *  one-connect-window proof never waits out a real 6-25s outage. */
export type WireCliClock = Readonly<{
  now: () => number
  sleep: (ms: number) => Promise<void>
}>

const INBOX_WAIT_CHUNK_MS = 30_000
const INBOX_WAIT_RETRY_DELAY_MS = 250
const INBOX_WAIT_MAX_RETRY_DELAY_MS = 5_000
const INBOX_WAIT_UNAVAILABLE_GRACE_MS = 2_000

// ---------------------------------------------------------------------------
// Command implementations
// ---------------------------------------------------------------------------

/**
 * Every plugin the daemon considered, with its state, printed on every status
 * read — including when the session list is empty. A plugin that is off must be
 * visible without reading Wire's log (#43728: Wire's GitHub plugin was off for
 * six days and no status surface named it; an unavailable plugin with no reason
 * printed nothing here at all).
 */
function printPlugins(plugins: PluginStatus[] | undefined): void {
  const rows = plugins ?? []
  if (!rows.length) return
  console.log(`\n  Plugins:`)
  for (const plugin of rows) {
    if (plugin.active) {
      console.log(`    ${plugin.name}: active`)
    } else if (plugin.error !== undefined) {
      console.log(`    ${plugin.name}: DOWN — ${plugin.error.split("\n")[0] ?? "(no cause recorded)"}`)
    } else {
      console.log(`    ${plugin.name}: inactive — ${plugin.reason ?? "no reason recorded"}`)
    }
  }
  const down = rows.filter((plugin) => !plugin.active).length
  if (down > 0) {
    console.log(
      `  Coordination is unaffected; ${down === 1 ? "this plugin's signals are" : "these plugins' signals are"} NOT being observed.`,
    )
  }
}

async function cmdStatus(): Promise<void> {
  const result = (await callDaemon("cli_status")) as {
    sessions: SessionInfo[]
    daemon: {
      pid: number
      uptime: number
      clients: number
      dbPath: string
      socketPath: string
      plugins?: PluginStatus[]
    }
  }
  const { sessions, daemon } = result

  if (!sessions.length) {
    console.log("No active tribe sessions.")
    printPlugins(daemon?.plugins)
    return
  }

  console.log(`TRIBE STATUS — ${sessions.length} session${sessions.length !== 1 ? "s" : ""} active\n`)
  const nW = Math.max(4, ...sessions.map((r) => r.name.length))
  const rW = Math.max(4, ...sessions.map((r) => r.role.length))
  const dW = Math.max(
    7,
    ...sessions.map((r) => {
      const d = r.domains ?? []
      return (d.length ? d.join(", ") : "—").length
    }),
  )
  console.log(`  ${pad("NAME", nW)}  ${pad("ROLE", rW)}  ${pad("DOMAINS", dW)}  ${pad("UPTIME", 10)}  SOURCE`)
  for (const r of sessions) {
    const d = r.domains ?? []
    console.log(
      `  ${pad(r.name, nW)}  ${pad(r.role, rW)}  ${pad(d.length ? d.join(", ") : "—", dW)}  ${pad(fmtDur(r.uptimeMs), 10)}  ${r.source}`,
    )
  }
  console.log(`\n  Daemon: pid=${daemon.pid}, uptime=${fmtDur(daemon.uptime * 1000)}, clients=${daemon.clients}`)
  printPlugins(daemon.plugins)
}

async function cmdSessions(showAll: boolean): Promise<void> {
  const result = (await callDaemon("cli_status")) as {
    sessions: SessionInfo[]
    daemon: { pid: number; uptime: number; clients: number }
  }
  let sessions = result.sessions

  if (!showAll) {
    sessions = sessions.filter((s) => s.source === "daemon")
  }

  if (!sessions.length) {
    console.log(showAll ? "No tribe sessions." : "No active tribe sessions.")
    return
  }

  console.log(`TRIBE SESSIONS — ${sessions.length} ${showAll ? "all" : "active"}\n`)
  const nW = Math.max(4, ...sessions.map((r) => r.name.length))
  const rW = Math.max(4, ...sessions.map((r) => r.role.length))
  const cwds = sessions.map((r) => fmtCwd(r.cwd))
  const cW = Math.max(3, ...cwds.map((c) => c.length))
  console.log(
    `  ${pad("NAME", nW)}  ${pad("ROLE", rW)}  ${pad("PID", 7)}  ${pad("UPTIME", 10)}  ${pad("IDLE", 8)}  ${pad("CWD", cW)}  SOURCE`,
  )
  for (const r of sessions) {
    const idle = typeof r.idleMs === "number" ? fmtDur(r.idleMs) : "—"
    console.log(
      `  ${pad(r.name, nW)}  ${pad(r.role, rW)}  ${pad(String(r.pid), 7)}  ${pad(fmtDur(r.uptimeMs), 10)}  ${pad(idle, 8)}  ${pad(fmtCwd(r.cwd), cW)}  ${r.source}`,
    )
  }
}

/**
 * `tribe-wire members` — machine-readable member sessions via the daemon's
 * `tribe.members` handler (the same reply the MCP tool returns), printed as
 * one JSON object: `{"sessions":[...]}`. Unlike the human `sessions` verb
 * (cli_status text table), every row carries `launch_id` — the 21049
 * claim-derived launch identity the session's adapter advertised at
 * registration — plus daemon-authoritative transport and
 * owner verdicts, so a supervisor can match a
 * spawn's epoch against the JOIN EVIDENCE ITSELF instead of inferring from
 * name/row counts (tent bootstrap-epoch, @ag/super/21075 blocker 3).
 */
async function cmdMembers(showAll: boolean): Promise<void> {
  const result = mcpJsonContent(await callDaemon("tribe.members", showAll ? { all: true } : {}))
  if (result === null || typeof result !== "object" || !Array.isArray((result as { sessions?: unknown }).sessions)) {
    console.error(`tribe members: daemon returned an unexpected reply shape: ${JSON.stringify(result)}`)
    process.exit(1)
  }
  await writeJsonStdout(result)
}

/** Split a comma-separated CLI option into a trimmed, non-empty list; undefined when the option is absent. */
function parseCommaList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

/**
 * 28909 — one shared definition for the file-output flag on the one-shot reads
 * (fetch, pending, inbox), whose stdout the harness truncates at 69,632 bytes.
 */
const JSON_TO_FILE_FLAG = "--json-to-file <path>"
const JSON_TO_FILE_DESCRIPTION =
  "Write the full JSON result to PATH and print only a one-line summary (row count, cursor, path) instead of the payload"

/** The rows a `tribe fetch` result carries (28909): its chronological event window. */
function fetchRowCount(payload: object): number {
  return (payload as { events?: unknown[] }).events?.length ?? 0
}

/** The rows a `tribe pending` payload reports (28909): the authoritative count, else the rows it carries. */
function pendingRowCount(payload: { count?: number; pending?: unknown[]; owners?: Array<{ count?: number }> }): number {
  if (typeof payload.count === "number") return payload.count
  if (payload.owners !== undefined) return payload.owners.reduce((n, owner) => n + (owner.count ?? 0), 0)
  return payload.pending?.length ?? 0
}

/**
 * 28909 — the scope line for one BOUNDED `tribe fetch` read. A read that
 * returned its whole bound must SAY SO, because the rows past the bound are
 * invisible otherwise — the same hazard `tribeLogScope` names for `tribe log`
 * (27537). It goes to stderr so a script's stdout stays parseable JSON.
 *
 * Ordered history uses the daemon's eligible-row lookahead. A missing field
 * from an older daemon is unknown, even below the limit: exclusions may have
 * happened after its result budget. IDs retain their existing bound warning.
 */
export type FetchScopeBound = { rowid: number; ts: string | null }

export function tribeFetchScope(
  returned: number,
  limit: number,
  opts: {
    orderedHistory?: boolean
    hasMore?: boolean
    next?: { before: number } | { since: number } | null
    direction?: "older" | "newer"
    boundary?: FetchScopeBound | null
  } = {},
): string | null {
  if (opts.hasMore === false || (opts.orderedHistory === false && returned < limit)) return null
  // 29947 — at the maximum, "raise --limit" was advice that could not work, and
  // a caller had no way to name the rows it could not see. The line now names
  // the verb that does work and the exact boundary row, so the next read is a
  // command rather than a guess; `max` is still stated where a raise is still
  // possible.
  const direction = opts.next ? ("before" in opts.next ? "older" : "newer") : (opts.direction ?? "older")
  const boundary = opts.next
    ? { rowid: "before" in opts.next ? opts.next.before : opts.next.since, ts: opts.boundary?.ts ?? null }
    : (opts.boundary ?? null)
  const end = direction === "older" ? "oldest" : "newest"
  const stamp = boundary !== null && boundary.ts !== null ? `; ${end} returned ${boundary.ts}` : ""
  const advice =
    direction === "older"
      ? boundary === null
        ? "older rows: --before <rowid>"
        : `older rows: --before ${boundary.rowid}`
      : boundary === null
        ? "newer rows: --since <rowid>"
        : `newer rows: --since ${boundary.rowid}`
  const room = limit < TRIBE_FETCH_MAX_LIMIT ? ` (or raise --limit, max ${TRIBE_FETCH_MAX_LIMIT})` : ""
  const fact =
    opts.hasMore === true
      ? "more matching rows"
      : opts.orderedHistory === false
        ? `at the --limit ${limit} bound`
        : `continuation unknown (daemon omitted paging metadata)${returned >= limit ? `; at the --limit ${limit} bound` : ""}`
  const retain = opts.orderedHistory === false ? "" : " Retain original filters and the opposite bound."
  return `tribe fetch: ${returned} row(s) — ${fact}${stamp}; ${advice}${room}.${retain}`
}

/**
 * `tribe-wire fetch` — the MCP fetch handler's SNAPSHOT lookups over a
 * one-shot CLI, for scripts (27519, @cto ruling 1c688dbc).
 *
 * The live default read already exists as `tribe inbox` (and the MCP fetch
 * tool); a CLI `fetch` that ran the default drain would be a SECOND verb that
 * acknowledges the mailbox, marking rows read that no model saw (the 21757
 * hazard). So this verb is snapshot-only: at least one of --ids/--topics/
 * --since/--with/--from/--to is required, it never advances the cursor, and it
 * exposes no advance/receipt knob. `log` remains the daemon-log view.
 *
 * A one-shot CLI socket starts under a pending-* placeholder, so the caller's
 * session — needed to name the `with`/`from`/`to` peer — comes from the launch
 * identity token, exactly as `tribe pending` and `tribe inbox` do. The daemon
 * runs the canonical `handleFetch` unchanged, so the JSON printed here is the
 * same result the MCP fetch tool returns for the same snapshot arguments.
 */
/**
 * The daemon's canonical fetch payload for one snapshot lookup. The one home of
 * the identity-token plumbing and the two refusal shapes, shared by `tribe
 * fetch` and `tribe log --id` so a single-message read cannot drift from the
 * verb that owns snapshot lookups. Answers null (already reported on stderr,
 * exitCode 2) when the daemon refuses or returns no payload.
 */
async function fetchSnapshotPayload(params: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const idToken = readIdentityTokenFromEnvironment(process.env)
  if (idToken !== null) params.idToken = idToken

  let raw: unknown
  try {
    const sender = idToken === null ? null : launchSender("tribe.fetch", process.env)
    raw =
      sender?.kind === "service"
        ? await withCliDaemonClient(async (client) => {
            // A scheduled service can read before its first send has registered its launch (#37231).
            await registerLaunchSender(client, sender, { producer: "tribe.fetch", socketPath: resolveSocketPath() })
            return client.call("cli_session_fetch_read_v1", params)
          })
        : await callDaemon("cli_session_fetch_read_v1", params)
  } catch (error) {
    console.error(`tribe fetch: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
    return null
  }
  const payload = mcpJsonContent(raw)
  if (payload === null || typeof payload !== "object") {
    console.error(
      "tribe fetch: daemon returned no fetch result. Run 'tribe doctor' to compare the running daemon with this checkout before retrying.",
    )
    process.exitCode = 2
    return null
  }
  // A daemon refusal (including the tokenless one) is a SUCCESSFUL response
  // carrying `error`, not a thrown RPC fault; without this it would print as a
  // well-formed empty read.
  if (typeof (payload as { error?: unknown }).error === "string") {
    console.error(`tribe fetch: ${(payload as { error: string }).error}`)
    process.exitCode = 2
    return null
  }
  return payload as Record<string, unknown>
}

async function cmdFetch(opts: {
  ids?: string
  topics?: string
  since?: string
  before?: string
  with?: string
  from?: string
  to?: string
  limit?: number
  json?: boolean
  jsonToFile?: string
}): Promise<void> {
  const params: Record<string, unknown> = {}
  const ids = parseCommaList(opts.ids)
  if (ids !== undefined) params.ids = ids
  const topics = parseCommaList(opts.topics)
  if (topics !== undefined) params.topics = topics
  if (opts.since !== undefined) {
    const since = Number(opts.since)
    if (!Number.isSafeInteger(since) || since < 0) {
      console.error(`tribe fetch: bad --since '${opts.since}' (expected a non-negative integer row id)`)
      process.exit(2)
    }
    params.since = since
  }
  // 29947 — the older bound. Without it a bounded read only ever reaches the
  // NEWEST N rows, so an older floor was unreachable except by bisecting a
  // bespoke script for a rowid.
  if (opts.before !== undefined) {
    const before = Number(opts.before)
    if (!Number.isSafeInteger(before) || before <= 1) {
      console.error(`tribe fetch: bad --before '${opts.before}' (expected an integer row id above 1)`)
      process.exit(2)
    }
    params.before = before
  }
  if (opts.with !== undefined) params.with = opts.with
  if (opts.from !== undefined) params.from = opts.from
  if (opts.to !== undefined) params.to = opts.to
  // At least one EFFECTIVE snapshot selector; `--limit` only bounds a window,
  // so it does not count, and neither does an explicitly empty value: `--topics
  // ""` parses to `[]`, and `--with ""` stays `""`, both of which select
  // nothing. Reading one of those as a selector let the daemon fall through to
  // the acknowledging default drain, marking rows read that no model saw (the
  // 21757 hazard, 28402). A selector-less or empty-only call is refused HERE and
  // again by the daemon RPC's own contract, and the refusal names the verb that
  // owns the live read.
  const hasSelector =
    (ids?.length ?? 0) > 0 ||
    (topics?.length ?? 0) > 0 ||
    opts.since !== undefined ||
    opts.before !== undefined ||
    (opts.with?.length ?? 0) > 0 ||
    (opts.from?.length ?? 0) > 0 ||
    (opts.to?.length ?? 0) > 0
  if (!hasSelector) {
    console.error(
      "tribe fetch: snapshot lookups require at least one selector (--ids, --topics, --since, --before, --with, --from, --to). " +
        "The live read is `tribe inbox`; `tribe log` is the daemon log.",
    )
    process.exit(2)
  }
  if (opts.limit !== undefined) params.limit = opts.limit
  // 28909 — the daemon SILENTLY clamped a limit above its max to the default 50
  // (measured: `--limit 1000` returned exactly the 50 rows of `--limit 50`), so
  // a caller read a truncated window as a complete one. The bound now has ONE
  // definition (lib/fetch-limits.ts, shared with handleFetch) and both surfaces
  // refuse an out-of-range value by name; the CLI refuses before any socket opens.
  const limitRefusal = fetchLimitOutOfRangeMessage(opts.limit)
  if (limitRefusal !== undefined) {
    console.error(`tribe fetch: ${limitRefusal}`)
    process.exit(2)
  }
  const payload = await fetchSnapshotPayload(params)
  if (payload === null) return
  // 28909 — the bound line is a property of the READ, not of where the payload
  // goes: print it in file mode too, so a file write at the limit still says the
  // rows past it exist (stdout stays the single summary line).
  const rows = fetchRowCount(payload)
  const page = payload as { has_more?: boolean; next?: { before: number } | { since: number } | null }
  // 29947 — the boundary row the scope line names. A --since read walks
  // FORWARD, so the rows it cannot see are ABOVE its newest row; every other
  // snapshot read returns the newest N, so its blind rows are BELOW the oldest.
  const events = (payload as { events?: Array<{ rowid?: unknown; ts?: unknown }> }).events
  const boundaryOf = (row: { rowid?: unknown; ts?: unknown } | undefined): FetchScopeBound | null =>
    row !== undefined && typeof row.rowid === "number"
      ? { rowid: row.rowid, ts: typeof row.ts === "string" ? row.ts : null }
      : null
  const forward = opts.since !== undefined
  const boundary = forward ? boundaryOf(events?.at(-1)) : boundaryOf(events?.[0])
  if (opts.jsonToFile !== undefined) {
    const cursor = (payload as { cursor?: unknown }).cursor
    const written = await writeJsonToFile(payload, opts.jsonToFile, {
      verb: "fetch",
      rows,
      cursor: typeof cursor === "number" ? cursor : null,
    })
    if (!written) return
  } else {
    await writeJsonStdout(payload)
  }
  const scope = tribeFetchScope(rows, opts.limit ?? TRIBE_FETCH_DEFAULT_LIMIT, {
    orderedHistory: (ids?.length ?? 0) === 0,
    hasMore: page.has_more,
    next: page.next,
    direction: forward ? "newer" : "older",
    boundary,
  })
  if (scope !== null) console.error(scope)
}

function fmtMsg(m: Msg): void {
  const to = m.recipient === "*" ? "all" : m.recipient
  const txt = m.content.length > 120 ? m.content.slice(0, 117) + "..." : m.content
  const bead = m.bead_id ? ` bead=${m.bead_id}` : ""
  console.log(`  ${fmtTime(m.ts)}  ${pad(`${m.sender} → ${to}`, 28)}  [${m.type}]${bead} "${txt}"`)
}

/**
 * The scope line for one `tribe log` read, never its window as the world (27537). A saturated bounded read must say
 * older messages exist: on 2026-08-01 a `--limit 30` read hid a delivered verdict, and a default 20-message window
 * hid eight open balls, because "last N messages" read as "all messages". Saturation is inferred client-side
 * (`count >= limit`), so no protocol or daemon change is needed; when the window is not full the read IS exhaustive
 * and says so.
 */
export function tribeLogScope(count: number, limit: number, all: boolean): string {
  if (count === 0) {
    return all
      ? "No messages in tribe log."
      : `No messages in the last ${limit}. Older messages may exist — use --limit N or --ref-prefix <id>.`
  }
  const saturated = !all && count >= limit
  if (saturated) return `last ${count} — WINDOW FULL, older messages exist (use --limit N or --ref-prefix <id>)`
  return `${count} message${count !== 1 ? "s" : ""}${all ? "" : " (all that exist)"}`
}

/**
 * `tribe log --id` — one message by id, human-readable. A single message is a
 * snapshot lookup, so this reuses the fetch handler (the verb that owns ids)
 * instead of adding a second id path to `cli_log`. It sends NO receipt key:
 * inspecting a message is not the act of acknowledging a mailbox, and the
 * authenticated snapshot boundary refuses `receipt` (false included) by name
 * because a snapshot read never moves the cursor or marks a row read (#44694).
 */
async function cmdLogById(
  rawIds: string,
  opts: { follow: boolean; all: boolean; json: boolean; refPrefix?: string; replyPrefix?: string },
): Promise<void> {
  if (opts.follow || opts.all || opts.refPrefix !== undefined || opts.replyPrefix !== undefined) {
    console.error(
      "tribe log: --id is its own snapshot read; drop --follow, --all, --ref-prefix and --reply-prefix, or use those without --id",
    )
    process.exit(2)
  }
  const ids = parseCommaList(rawIds) ?? []
  if (ids.length === 0) {
    console.error("tribe log: --id needs at least one message id")
    process.exit(2)
  }
  const payload = await fetchSnapshotPayload({ ids })
  if (payload === null) return
  const events = Array.isArray(payload.events) ? (payload.events as Array<Record<string, unknown>>) : []
  const unknown = Array.isArray(payload.settlement_unknown_ids)
    ? payload.settlement_unknown_ids.filter((id): id is string => typeof id === "string")
    : []
  if (opts.json) {
    await writeJsonStdout({ events, ...(unknown.length > 0 ? { unknown_ids: unknown } : {}) })
    if (unknown.length > 0) {
      console.error(`tribe log: no message and no tracked request with ${quoteIds(unknown)}`)
      process.exitCode = 2
    }
    return
  }
  if (events.length === 0) {
    console.error(
      `tribe log: no message and no tracked request with ${quoteIds(unknown.length > 0 ? unknown : ids)} — pass a full id or a unique 8+ character prefix`,
    )
    process.exitCode = 2
    return
  }
  console.log(
    `TRIBE MESSAGE — ${events.length} row${events.length !== 1 ? "s" : ""}${unknown.length > 0 ? `; no message for ${quoteIds(unknown)}` : ""}\n`,
  )
  for (const event of events) fmtMessageDetail(event)
  if (unknown.length > 0) {
    console.error(`tribe log: no message and no tracked request with ${quoteIds(unknown)}`)
    process.exitCode = 2
  }
}

function quoteIds(ids: readonly string[]): string {
  return ids.map((id) => `'${id}'`).join(", ")
}

/** The FULL body, unlike fmtMsg's 120-character recent-log line: an explicit id read asks for the message. */
function fmtMessageDetail(event: Record<string, unknown>): void {
  const from = String(event.from ?? "?")
  const to = String(event.to ?? "?")
  const bead = typeof event.bead === "string" && event.bead.length > 0 ? ` bead=${event.bead}` : ""
  const ref = typeof event.ref === "string" && event.ref.length > 0 ? ` ref=${event.ref}` : ""
  const reply = typeof event.reply === "string" && event.reply.length > 0 ? ` reply=${event.reply}` : ""
  const ts = typeof event.ts === "string" ? event.ts : new Date(Number(event.ts ?? 0)).toISOString()
  console.log(`  ${ts}  ${from} → ${to}  [${String(event.type ?? "?")}]${bead}${ref}${reply}`)
  console.log(`  id=${String(event.id ?? "?")}${event.body_archived === true ? " (body archived)" : ""}`)
  if (typeof event.summary === "string" && event.summary.length > 0) console.log(`  summary: ${event.summary}`)
  if (typeof event.content === "string" && event.content.length > 0) {
    for (const line of event.content.split("\n")) console.log(`  ${line}`)
  }
  console.log("")
}

async function cmdLog(
  limit: number,
  all: boolean,
  follow: boolean,
  json: boolean,
  refPrefix?: string,
  replyPrefix?: string,
  ids?: string,
): Promise<void> {
  if (ids !== undefined) {
    await cmdLogById(ids, { follow, all, json, refPrefix, replyPrefix })
    return
  }
  if (follow && json) {
    console.error("tribe log: --follow and --json are mutually exclusive; omit --follow for one JSON snapshot")
    process.exit(2)
  }
  if (follow && all) {
    console.error("tribe log: --follow and --all are mutually exclusive; omit --all for a bounded follow snapshot")
    process.exit(2)
  }
  if (all && !refPrefix && !replyPrefix) {
    console.error(
      "tribe log: --all needs a correlation scope; pass --ref-prefix <id> or --reply-prefix <id>, or use --limit N. An unbounded read stalls every caller (33937)",
    )
    process.exit(2)
  }
  const params: Record<string, unknown> = all ? { all: true } : { limit }
  if (refPrefix) params.ref_prefix = refPrefix
  if (replyPrefix) params.reply_prefix = replyPrefix
  const result = (await callDaemon("cli_log", params)) as {
    messages: Msg[]
    query?: { all: boolean; ref_prefix: string | null; reply_prefix: string | null }
  }
  const rows = result.messages

  if (json) {
    await writeJsonStdout({ messages: rows, query: result.query })
    return
  }

  if (!follow) {
    if (!rows.length) {
      console.log(tribeLogScope(0, limit, all))
      return
    }
    console.log(`TRIBE LOG — ${tribeLogScope(rows.length, limit, all)}\n`)
    for (const m of rows) {
      fmtMsg(m)
    }
    return
  }

  // Follow mode: print recent, then subscribe to daemon notifications
  console.log(`TRIBE LOG — follow mode (Ctrl+C to quit)\n`)
  for (const m of rows) fmtMsg(m)

  // For follow mode, keep the daemon connection open and listen for notifications
  const socketPath = resolveSocketPath()
  const client = await connectToDaemon(socketPath)
  client.onNotification((method, params) => {
    if (method === "channel") {
      const ts = Date.now()
      const from = String(params?.from ?? "unknown")
      const type = String(params?.type ?? "notify")
      const content = String(params?.content ?? "")
      const to = "all"
      console.log(
        `  ${fmtTime(ts)}  ${pad(`${from} → ${to}`, 28)}  [${type}] "${content.length > 120 ? content.slice(0, 117) + "..." : content}"`,
      )
    } else if (method === "session.joined" || method === "session.left") {
      const name = String(params?.name ?? "unknown")
      const action = method === "session.joined" ? "joined" : "left"
      console.log(`  ${fmtTime(Date.now())}  [system] ${name} ${action} the tribe`)
    }
  })
  // Subscribe to push notifications
  await client.call("subscribe")
  // Also poll for new DB messages periodically
  let lastTs = rows.length ? Math.max(...rows.map((m) => m.ts)) : Date.now()
  const pollLog = async () => {
    try {
      const pollParams: Record<string, unknown> = { limit: 50 }
      if (refPrefix) pollParams.ref_prefix = refPrefix
      if (replyPrefix) pollParams.reply_prefix = replyPrefix
      const newResult = (await client.call("cli_log", pollParams)) as { messages: Msg[] }
      const newMsgs = newResult.messages.filter((m) => m.ts > lastTs)
      for (const m of newMsgs) {
        fmtMsg(m)
        lastTs = m.ts
      }
    } catch {
      // Connection lost
    }
  }
  setInterval(() => {
    void pollLog()
  }, 2000)
}

/**
 * Parse a `tribe pending --stale <duration>` argument (NNs|NNm|NNh) into
 * milliseconds. Returns undefined on unparseable input — the caller exits
 * with an error so the bad arg is loud.
 */
function parseStaleMs(spec: string): number | undefined {
  const match = spec.match(/^(\d+)([smh])$/)
  if (!match) return undefined
  const n = Number(match[1])
  if (!Number.isFinite(n) || n < 0) return undefined
  switch (match[2]) {
    case "s":
      return n * 1000
    case "m":
      return n * 60_000
    case "h":
      return n * 3_600_000
    default:
      return undefined
  }
}

function parseDurationMs(spec: string, millisecondsOnly = false): number | undefined {
  const value = /^\d+$/.test(spec) ? Number(spec) : millisecondsOnly ? undefined : parseStaleMs(spec)
  return value !== undefined && Number.isFinite(value) ? value : undefined
}

/**
 * Ball-tracker query — list open requests where `owner` is responsible for
 * replying. Wraps the `tribe.pending` MCP tool added in
 * @km/tribe/message-ball-tracker Phase 2a. Used by §C1 chief loop step 0.5
 * (call with `--owner @chief --stale 15m` to surface dropped balls).
 */
type PendingCliConflictEntry = { settlement: BallSettlementReason; settled_at: string; settled_by: string }

type PendingCliRow = {
  /** Every settlement fact when they disagree (25654); `settlement` is the latest. */
  settlement_conflict?: PendingCliConflictEntry[]
  request_id: string
  recipient: string
  sender: string
  opened_at: string
  expires_at?: string | null
  age_ms: number
  message_id: string
  fanout: string
  summary: string | null
  status?: "active" | "expired" | "unanswered"
  settlement?: BallSettlementReason | null
  settled_at?: string | null
  owner_transport_registered?: boolean | null
  owner_transport_state?: "connected" | "disconnected" | "unknown"
  owner_state?: "live" | "dead" | "unknown"
  owner_answer_capability?: "observed" | "not-observed"
  owner_transport_reason?: string
  owner_last_mailbox_read_age_ms?: number | null
  owner_transport_observed_at?: string
  owner_transport_offline_since?: string | null
}

/**
 * One sentence per owner answer reason (24664). DEGRADED and "no connected,
 * PID-live transport" belong to transport-down alone: a pull seat that nothing
 * is consuming reads at its next tick, so it renders its read age instead.
 */
function pendingOwnerTransportWarning(row: PendingCliRow): string {
  if (row.owner_answer_capability !== "not-observed") return ""
  const observedAt = row.owner_transport_observed_at ?? "unknown observation time"
  const unresolved = "; obligation remains open; no automatic close/reroute"
  switch (row.owner_transport_reason) {
    case "connected-no-consumer":
      return `  pull; ${mailboxReadAge(row.owner_last_mailbox_read_age_ms)}`
    case "mailbox-read-unavailable":
      return (
        `  MAILBOX UNREADABLE — current owner is connected but cannot read its own mailbox as of ${observedAt}` +
        unresolved
      )
    // A row without a reason keeps the pre-24664 reading: not-observed meant transport-down.
    case undefined:
    case "owner-unknown-no-transport":
    case "registered-transport-pids-dead":
    case "registered-owner-pid-dead":
    case "no-session-record":
      return `  DEGRADED — current owner has no connected, PID-live transport; offline since ${row.owner_transport_offline_since ?? "unknown (no current departure fact)"}; observed as of ${observedAt}${unresolved}`
    default:
      return (
        `  NOT OBSERVED — current owner is not observed able to answer (${row.owner_transport_reason}) ` +
        `as of ${observedAt}${unresolved}`
      )
  }
}

/**
 * `  [OVERDUE  ]opened <iso>  due <iso|none>` for one pending row (29002).
 * A late ball must not read as normal: the mark fires when the daemon
 * reports the ball expired, or when its due time has already passed at
 * render time. Timestamps print verbatim in the daemon's strict ISO form;
 * a watcher incident carries no deadline and reads `due none`.
 */
function pendingDeadlineSegment(row: PendingCliRow): string {
  const dueMs = row.expires_at ? Date.parse(row.expires_at) : Number.NaN
  const overdue = row.status === "expired" || (Number.isFinite(dueMs) && dueMs <= Date.now())
  return `${overdue ? "  OVERDUE" : ""}  opened ${row.opened_at}  due ${row.expires_at ?? "none"}`
}

function mailboxReadAge(ageMs: number | null | undefined): string {
  if (ageMs === null) return "never read"
  if (ageMs === undefined) return "last read age not reported"
  const sec = Math.floor(ageMs / 1000)
  return `last read ${sec >= 60 ? `${Math.floor(sec / 60)}m` : `${sec}s`} ago`
}

async function cmdPending(
  owner: string | undefined,
  all: boolean,
  expired: boolean,
  owed: boolean,
  json: boolean,
  staleMs: number | undefined,
  close: string | undefined,
  evidence?: string,
  jsonToFile?: string,
  claim?: string,
  unclaim?: string,
): Promise<void> {
  const args: Record<string, unknown> = {}
  if (all) args.all = true
  if (expired) args.expired = true
  if (owed) args.owed = true
  if (owner) args.owner = owner
  if (staleMs !== undefined) args.stale_ms = staleMs
  if (close) args.close = close
  if (evidence !== undefined) args.close_evidence = evidence
  if (claim) args.claim = claim
  if (unclaim) args.unclaim = unclaim
  const explicitRecoveryCommand = pendingReadRecoveryCommand(expired, owed, staleMs)
  let method = "tribe.pending"
  let rawResult: unknown
  try {
    if (claim || unclaim) {
      method = "cli_session_pending_claim_v1"
      const idToken = readIdentityTokenFromEnvironment(process.env)
      if (idToken !== null) args.idToken = idToken
    } else if (close) {
      method = "cli_session_pending_close_v1"
      // No token is deliberate: the daemon records the refused capability
      // attempt and returns a typed -32004 without ever reaching pending-row
      // mutation.
      const idToken = readIdentityTokenFromEnvironment(process.env)
      if (idToken !== null) args.idToken = idToken
    } else if (!all && owner === undefined) {
      // A one-shot CLI socket starts life under a pending-* placeholder. An
      // implicit owner must therefore come from the launch's identity token,
      // never from that transport context (or name hints). No token is
      // deliberate: the daemon returns a typed, named refusal instead of
      // answering count:0 for nobody.
      method = "cli_session_pending_read_v1"
      const idToken = readIdentityTokenFromEnvironment(process.env)
      if (idToken !== null) args.idToken = idToken
    }
    rawResult = await callDaemon(method, args)
  } catch (error) {
    console.error(`tribe pending: ${pendingReadCliError(method, error, explicitRecoveryCommand)}`)
    process.exitCode = 2
    return
  }
  const result = rawResult as {
    content?: Array<{ type?: string; text?: string }>
    structuredContent?: {
      error?: string
      all?: boolean
      owner?: string
      request_id?: string
      closed?: number
      warning?: string
      pending?: PendingCliRow[]
      owners?: Array<{
        owner: string
        count: number
        oldest_age_ms: number
        pending: PendingCliRow[]
      }>
      owner_count?: number
      oldest_age_ms?: number
      count?: number
      /** A close aimed at a conflicted ball (25654) carries every fact. */
      settlement_conflict?: PendingCliConflictEntry[]
    }
  }
  const payload = result.structuredContent ?? (mcpJsonContent(result) as NonNullable<typeof result.structuredContent>)
  if (!payload) {
    console.error(
      "tribe pending: daemon returned no structured pending result. Run 'tribe doctor' to compare the running daemon with this checkout before retrying.",
    )
    process.exitCode = 2
    return
  }
  // A daemon refusal arrives as a SUCCESSFUL response carrying `error`, not as a
  // thrown RPC fault, so callDaemon passes it straight through. Without this the
  // refusal falls to `count ?? 0` below and prints "No pending requests" — a
  // confident, well-formed wrong answer to a query the daemon actually rejected.
  if (typeof payload.error === "string") {
    console.error(`tribe pending: ${payload.error}`)
    process.exitCode = 2
    return
  }
  if (invalidAuthenticatedPendingSnapshot(method, payload)) {
    console.error(
      "tribe pending: daemon returned an invalid authenticated pending snapshot; expected non-empty owner, a pending array, and non-negative integer count matching its length. Run 'tribe doctor' to compare the running daemon with this checkout before retrying.",
    )
    process.exitCode = 2
    return
  }
  if (jsonToFile !== undefined) {
    await writeJsonToFile(payload, jsonToFile, { verb: "pending", rows: pendingRowCount(payload), cursor: null })
    return
  }
  if (json) {
    await writeJsonStdout(payload, 2)
    return
  }
  if (claim || unclaim) {
    const view = payload as typeof payload & {
      claimed?: boolean
      claimed_by?: string
      unclaimed?: boolean
      returned_to?: string
      reason?: string
    }
    if (view.claimed) console.log(`Claimed ${claim}: you now own the directed ball.`)
    else if (view.unclaimed) console.log(`Released ${unclaim}: returned to ${view.returned_to ?? "open"}.`)
    else {
      console.log(
        `Not ${claim ? "claimed" : "released"}: ${view.reason ?? `held by ${view.claimed_by ?? "another seat"}`}`,
      )
    }
    return
  }
  if (close) {
    console.log(
      `Closed ${payload.closed ?? 0} pending request(s) for ${payload.owner ?? owner ?? "(caller)"}: ${payload.request_id ?? close}`,
    )
    if (payload.warning) console.warn(`Warning: ${payload.warning}`)
    // The ball asked about carries contradicting facts: that, and only that,
    // is a non-zero exit (25654) — a list view naming it in `warning` is not.
    if (payload.settlement_conflict) process.exitCode = 2
    return
  }
  const count = payload.count ?? 0
  if (all) {
    if (count === 0) {
      console.log(`No ${expired ? "expired" : "pending"} requests across all owners.`)
      return
    }
    const groups = payload.owners ?? []
    console.log(
      `${count} ${expired ? "expired" : "pending"} request(s) across ${payload.owner_count ?? groups.length} owner(s):`,
    )
    for (const group of groups) {
      const oldestSec = Math.floor(group.oldest_age_ms / 1000)
      const oldest = oldestSec >= 60 ? `${Math.floor(oldestSec / 60)}m` : `${oldestSec}s`
      const ownerWarning = group.pending[0] ? pendingOwnerTransportWarning(group.pending[0]) : ""
      console.log(`  ${group.owner}: ${group.count} (oldest ${oldest} ago)${ownerWarning}`)
      for (const p of group.pending) {
        const summary = p.summary?.trim() || "(no summary)"
        const outcome = expired ? `  settlement=${p.settlement ?? "unsettled"}` : ""
        console.log(
          `    ${p.request_id}  from ${p.sender}  to ${p.recipient}  ${summary}${outcome}${pendingDeadlineSegment(p)}  (msg ${p.message_id})` +
            pendingSettlementConflictLine(p),
        )
      }
    }
    if (payload.warning) console.warn(`Warning: ${payload.warning}`)
    return
  }
  const displayOwner = payload.owner ?? owner ?? "(caller)"
  if (count === 0) {
    console.log(`No ${expired ? "expired" : "pending"} requests for ${displayOwner}.`)
    return
  }
  console.log(`${count} ${expired ? "expired" : "pending"} request(s) for ${displayOwner}:`)
  for (const p of payload.pending ?? []) {
    const ageSec = Math.floor(p.age_ms / 1000)
    const age = ageSec >= 60 ? `${Math.floor(ageSec / 60)}m` : `${ageSec}s`
    const outcome = expired ? `  settlement=${p.settlement ?? "unsettled"}` : ""
    console.log(
      `  ${p.request_id}  from ${p.sender}  ${age} ago${pendingDeadlineSegment(p)}  fanout=${p.fanout}${outcome}  ` +
        `(msg ${p.message_id})${pendingOwnerTransportWarning(p)}${pendingSettlementConflictLine(p)}`,
    )
  }
  if (payload.warning) console.warn(`Warning: ${payload.warning}`)
}

/** `  CONFLICT: manual-close by @dev/6 at …; answered by @dev/6 at …` (25654). */
function pendingSettlementConflictLine(row: PendingCliRow): string {
  if (row.settlement_conflict === undefined) return ""
  return `  CONFLICT: ${describeSettlementConflict(row.settlement_conflict)}`
}

export type WireHealthDocument = {
  schema: "hab-service-health/2"
  service: "wire"
  state: "healthy" | "absent" | "unhealthy" | "unknown"
  verdict:
    | { kind: "running" }
    | { kind: "stopped" }
    | { kind: "unknown"; reason: "absent" | "unparsed" | "timeout"; observed: string | null }
  error?: {
    code: string
    cause: string
    resolution: string[]
  }
  facts?: Record<string, unknown>
}

/**
 * Wire's own two timeouts, named so a reader can tell "we did not measure" from "the service is down".
 *
 * Until this existed the health document had an `unknown` arm in its type and produced it nowhere: a
 * bounded wait that expired came back as `unhealthy + verdict running`, a claim about a daemon the probe
 * never reached (bead 27871). `DaemonCallTimeoutError` always carried its code; the connect deadline did
 * not, so it could not be classified at all — `client.ts` now names that one too.
 */
const WIRE_HEALTH_TIMEOUT_CODES = new Set(["TRIBE_DAEMON_CALL_TIMEOUT", "TRIBE_DAEMON_CONNECT_TIMEOUT"])

/** Bound on the text an unknown document quotes back, matching the reader's own hab-core MAX_OBSERVED_TEXT. */
const MAX_HEALTH_OBSERVED_TEXT = 2_000

/**
 * The document for a probe that measured nothing because its own bound expired. The exit code is the /2
 * contract's `unknown` code (3), never `unhealthy`'s 2: nobody established that the service is unhealthy.
 */
function healthTimeoutDocument(error: unknown, socketPath: string): WireHealthDocument {
  const message = error instanceof Error ? error.message : String(error)
  return {
    schema: "hab-service-health/2",
    service: "wire",
    state: "unknown",
    verdict: {
      kind: "unknown",
      reason: "timeout",
      observed: `tribe health --json did not answer within its bound: ${message} (socket ${socketPath})`.slice(
        0,
        MAX_HEALTH_OBSERVED_TEXT,
      ),
    },
  }
}

export function evaluateWireHealthDocument(
  result: {
    daemon?: { pid: number; uptime: number; clients: number }
    sessions?: unknown[]
    authority_issues?: unknown
    /** 33946: registrations the daemon refused and no live transport has since taken over. */
    registration_issues?: unknown
    registration_notes?: unknown
  } | null,
  error?: unknown,
  socketPath = resolveSocketPath(),
): { exitCode: 0 | 1 | 2 | 3; document: WireHealthDocument } {
  if (error !== undefined) {
    const code = (error as { code?: string | number }).code
    if (code === "ECONNREFUSED" || code === "ENOENT") {
      return {
        exitCode: 1,
        document: {
          schema: "hab-service-health/2",
          service: "wire",
          state: "absent",
          verdict: { kind: "stopped" },
        },
      }
    }
    // A refused connect IS a measurement — the daemon is not there, and `absent + stopped` says so. An
    // expired bound is not: it is the one case that must never be dressed up as a verdict about the
    // service, so it keeps the /2 unknown arm and the reader's own timeout reason.
    if (typeof code === "string" && WIRE_HEALTH_TIMEOUT_CODES.has(code)) {
      return { exitCode: 3, document: healthTimeoutDocument(error, socketPath) }
    }
    return {
      exitCode: 2,
      document: {
        schema: "hab-service-health/2",
        service: "wire",
        state: "unhealthy",
        verdict: { kind: "running" },
        error: {
          code: "wire-health-failed",
          cause: error instanceof Error ? error.message : String(error),
          resolution: [`Check socket ${socketPath} and daemon status.`],
        },
      },
    }
  }

  const authorityIssues = result?.authority_issues
  if (
    !Array.isArray(authorityIssues) ||
    !authorityIssues.every((issue): issue is string => typeof issue === "string" && issue.trim().length > 0)
  ) {
    return {
      exitCode: 3,
      document: {
        schema: "hab-service-health/2",
        service: "wire",
        state: "unknown",
        verdict: {
          kind: "unknown",
          reason: "unparsed",
          observed:
            "cli_status did not supply a valid authority_issues string array; inspect the running daemon version",
        },
      },
    }
  }
  const registrationNotes = result?.registration_notes
  if (
    registrationNotes !== undefined &&
    (!Array.isArray(registrationNotes) ||
      !registrationNotes.every((note): note is string => typeof note === "string" && note.trim().length > 0))
  ) {
    return {
      exitCode: 3,
      document: {
        schema: "hab-service-health/2",
        service: "wire",
        state: "unknown",
        verdict: {
          kind: "unknown",
          reason: "unparsed",
          observed: "cli_status supplied malformed registration notes; inspect the running daemon version",
        },
      },
    }
  }
  const facts = {
    pid: result?.daemon?.pid,
    uptime: result?.daemon?.uptime,
    clients: result?.daemon?.clients,
    sessions: Array.isArray(result?.sessions) ? result.sessions.length : 0,
    ...(registrationNotes?.length ? { registrationNotes } : {}),
  }
  // 33946: "a managed seat cannot register" is an unavailable rail, and it leaves no live session for the
  // mailbox-authority arm to read. Absent (an older daemon) is not a measurement; present-but-malformed is.
  const registrationIssues = result?.registration_issues
  if (registrationIssues !== undefined) {
    if (
      !Array.isArray(registrationIssues) ||
      !registrationIssues.every((issue): issue is string => typeof issue === "string" && issue.trim().length > 0)
    ) {
      return {
        exitCode: 3,
        document: {
          schema: "hab-service-health/2",
          service: "wire",
          state: "unknown",
          verdict: {
            kind: "unknown",
            reason: "unparsed",
            observed: "cli_status supplied a malformed registration_issues value; inspect the running daemon version",
          },
        },
      }
    }
    if (registrationIssues.length > 0) {
      return {
        exitCode: 2,
        document: {
          schema: "hab-service-health/2",
          service: "wire",
          state: "unhealthy",
          verdict: { kind: "running" },
          facts,
          error: {
            code: "wire-registration-refused",
            cause: registrationIssues.join("; "),
            resolution: [
              "Inspect the named seat's transport and the holder with: tribe members",
              "Clear the holder (hh-hab up <seat> --relaunch) or wait for the refusal window to expire.",
            ],
          },
        },
      }
    }
  }
  if (authorityIssues.length > 0) {
    return {
      exitCode: 2,
      document: {
        schema: "hab-service-health/2",
        service: "wire",
        state: "unhealthy",
        verdict: { kind: "running" },
        facts,
        error: {
          code: "wire-authority-unavailable",
          cause: authorityIssues.join("; "),
          resolution: [
            "Inspect the named session in tribe members and the configured verifier in tribe health --full.",
            "Repair the reported authority at its owner; a responding socket alone does not prove mailbox access.",
          ],
        },
      },
    }
  }
  return {
    exitCode: 0,
    document: {
      schema: "hab-service-health/2",
      service: "wire",
      state: "healthy",
      verdict: { kind: "running" },
      facts,
    },
  }
}

/**
 * Write one health document and keep the exit code honest.
 *
 * The code is set FIRST: `writeJsonStdout` reports its own failed write by setting `process.exitCode = 1`,
 * and setting ours after the await overwrote that with 0 — so a document nobody could read came back as a
 * healthy probe exit, which is the page that says the probe answered and established nothing (bead 27871).
 */
export async function writeHealthDocument(document: WireHealthDocument, exitCode: 0 | 1 | 2 | 3): Promise<void> {
  process.exitCode = exitCode
  await writeJsonStdout(document, 2)
}

/**
 * #37430 (@cto 7d6af1c0) - a failed hosted wake is recorded in the per-pane
 * ledger, but a record no command reads is still silent. This is the reader:
 * `tribe health` names every seat whose ledger holds a failed wake, with the
 * newest row id, its cause and when it happened. Two states are named rather
 * than rendered as "none failed": no kpi root at all (25231 - the failure has
 * nowhere durable to land) and no ledger directory yet, each showing its path.
 */
/**
 * #41281 - a webhook wake retries on a short backoff, so a failure younger than
 * this is a retry in progress; older, it is a seat that cannot be woken.
 */
export const WEBHOOK_WAKE_FAILING_AFTER_MS = 2 * 60_000

export function formatDeliveryWakeHealth(env: NodeJS.ProcessEnv, now: number): string[] {
  const dir = deliveryLedgerDir(env)
  if (dir === null) {
    return [
      "  Wake failures: not durable - no habitat kpi root, so a failed hosted wake has nowhere to be recorded (25231)",
    ]
  }
  const read = readDeliveryLedgers(dir)
  if (!read.dirExists) return [`  Wake failures: no ledger directory at ${dir} yet - nothing recorded`]
  const fleet = buildFleetDeliveryReport({ states: read.states, gaps: read.gaps, now, source: dir })
  const lines: string[] = []
  const failed: string[] = []
  const queued: string[] = []
  const webhookFailing: string[] = []
  for (const seat of fleet.seats) {
    // #41281 - a webhook wake failure stays in the ledger until a later POST lands and cures it, so the
    // OLDEST one present is when this seat stopped being wakeable.
    const webhookFailures = seat.wakeFailures.filter((failure) => failure.cause.startsWith(HOSTED_WEBHOOK_CAUSE_PREFIX))
    const [newestWebhook] = webhookFailures
    const oldestWebhook = webhookFailures.at(-1)
    // @cto 7897d42a - the cap evicts older records; say how many ("+N earlier"), never a silent cut. The
    // count is ALL evicted failures, argv and webhook alike, on both lines. The outage start below is the
    // webhook clock only (@dev/13 b49431e1): an evicted argv failure must never move when webhook began failing.
    const earlier = seat.wakeFailuresDropped > 0 ? ` (+${seat.wakeFailuresDropped} earlier)` : ""
    const failingSinceMs =
      oldestWebhook === undefined
        ? undefined
        : Math.min(oldestWebhook.atMs, seat.webhookWakeFailingSinceDroppedMs ?? Number.POSITIVE_INFINITY)
    if (
      newestWebhook !== undefined &&
      failingSinceMs !== undefined &&
      now - failingSinceMs >= WEBHOOK_WAKE_FAILING_AFTER_MS
    ) {
      webhookFailing.push(
        `    ${seat.pane}: webhook wake failing since ${new Date(failingSinceMs).toISOString()}: ${newestWebhook.cause}${earlier}`,
      )
    }
    const newest = seat.wakeFailures[0]
    if (newest !== undefined) {
      failed.push(
        `    ${seat.pane}: ${seat.wakeFailures.length} failed hosted wake(s)${earlier}; newest ${newest.rowId} at ${new Date(newest.atMs).toISOString()}: ${newest.cause}`,
      )
    }
    const newestQueued = seat.wakeQueued[0]
    if (newestQueued !== undefined) {
      // #39832 - the host holds a queued wake and starts it when the turn ends:
      // this is a busy seat, never a failed delivery, so it is never counted in
      // the "failed" line above.
      queued.push(
        `    ${seat.pane}: ${seat.wakeQueued.length} queued hosted wake(s); newest ${newestQueued.rowId} at ${new Date(newestQueued.atMs).toISOString()}: ${newestQueued.cause}`,
      )
    }
  }
  if (failed.length > 0) lines.push("  Failed hosted wakes (a pushed row never started a turn):", ...failed)
  if (webhookFailing.length > 0) {
    lines.push("  Failing webhook wakes (retrying; no POST has landed since):", ...webhookFailing)
  }
  if (queued.length > 0) {
    lines.push("  Queued hosted wakes (held by the host until the running turn ends; not failures):", ...queued)
  }
  return lines
}

async function cmdHealth(opts?: { json?: boolean; full?: boolean; fresh?: boolean }): Promise<void> {
  if (opts?.json && !opts.full) {
    const socketPath = resolveSocketPath()
    let client: DaemonClient
    try {
      // 28674: the restart-retry window bridges a CLIENT call across a wire restart. The health probe is the
      // opposite: it MEASURES the socket, and its whole answer — `absent + stopped` on ENOENT/ECONNREFUSED — must
      // describe the socket NOW, not after a 6 s wait. Without this, an absent socket answered in ~50 ms before the
      // retry existed took ~5.8 s after it, and a probe that outran its reader's patience stopped being a
      // measurement at all. 0 disables the restart wait for a caller that owns the timing (client.ts
      // connectRetryWindowMs).
      client = await connectToDaemon(socketPath, { connectRetryWindowMs: 0 })
    } catch (error) {
      const { exitCode, document } = evaluateWireHealthDocument(null, error, socketPath)
      await writeHealthDocument(document, exitCode)
      return
    }

    let result: {
      content: Array<{ type: string; text: string }>
      sessions?: Array<{ name: string; role: string; pid: number; cwd?: string; uptimeMs: number; idleMs: number }>
      daemon: { pid: number; uptime: number; clients: number }
      authority_issues?: unknown
      registration_issues?: unknown
      registration_notes?: unknown
    }
    try {
      try {
        // Hab probes control-path liveness: an in-memory status RPC answers
        // within the client bound without reading the diagnostic journal.
        result = (await client.call("cli_status")) as typeof result
      } finally {
        client.close()
      }
    } catch (error) {
      const { exitCode, document } = evaluateWireHealthDocument(null, error, socketPath)
      await writeHealthDocument(document, exitCode)
      return
    }

    const { exitCode, document } = evaluateWireHealthDocument(result, undefined, socketPath)
    await writeHealthDocument(document, exitCode)
    return
  }

  let result: {
    content: Array<{ type: string; text: string }>
    sessions?: Array<{ name: string; role: string; pid: number; cwd?: string; uptimeMs: number; idleMs: number }>
    daemon: { pid: number; uptime: number; clients: number }
  }
  try {
    // A diagnostic capture shares the human path's restart-retry window. Only the
    // lightweight socket measurement above opts out of it.
    result = (await callDaemon(
      "cli_health",
      opts?.fresh === true ? { fresh: true } : undefined,
      opts?.json ? "throw" : "exit",
    )) as typeof result
    if (opts?.json) {
      const body = mcpJsonContent(result)
      // The shared unwrap preserves the raw wrapper when its text is not JSON.
      if (typeof result?.content?.[0]?.text === "string" && body === result) {
        throw new Error("cli_health content is not a JSON object")
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("cli_health body must be an object")
      }
      // ../command-descriptors.ts's health descriptor declares cadence.inbox_lag. Validate that
      // existing output contract; an absent projection is not an observed [].
      const cadence = (body as Record<string, unknown>).cadence
      if (cadence === null || typeof cadence !== "object" || Array.isArray(cadence)) {
        throw new Error("cli_health body lacks cadence (object)")
      }
      if (!Array.isArray((cadence as Record<string, unknown>).inbox_lag)) {
        throw new Error("cli_health body lacks cadence.inbox_lag (array)")
      }
      process.exitCode = 0
      await writeJsonStdout(body, 2)
      return
    }
  } catch (error) {
    if (!opts?.json) throw error
    const socketPath = resolveSocketPath()
    console.error(
      `cli_health full capture (socket ${socketPath}): ${error instanceof Error ? error.message : String(error)}`,
    )
    // withCliDaemonClient wraps a missing socket for diagnostic callers. Preserve
    // that measured absent state through the existing health exit/state table.
    const cause = error instanceof Error ? error.cause : undefined
    const causeCode = (cause as { code?: unknown } | undefined)?.code
    const healthError = causeCode === "ENOENT" || causeCode === "ECONNREFUSED" ? cause : error
    const { exitCode, document } = evaluateWireHealthDocument(null, healthError, socketPath)
    await writeHealthDocument(document, exitCode)
    return
  }

  console.log("TRIBE HEALTH DIAGNOSTICS\n")
  // The health response comes from tribe_health handler, which returns MCP-formatted content
  try {
    const data = mcpJsonContent(result) as Record<string, unknown>
    for (const [key, value] of Object.entries(data)) {
      if (key === "issues" && Array.isArray(value)) {
        if ((value as unknown[]).length) {
          console.log("\n  Issues:")
          for (const i of value as string[]) console.log(`    ${i}`)
        } else {
          console.log("  No issues detected.")
        }
      }
      if (key === "stale_transport_rows" && value !== null && typeof value === "object") {
        // 21669 — litter is not an issue, but it must never be invisible: the
        // final rule for wedges, litter and grace is the repair pass's own
        // classifier, so "would be reaped" is what the next sweep does.
        const stale = value as { count?: unknown; names?: unknown }
        if (typeof stale.count === "number" && stale.count > 0) {
          const named = Array.isArray(stale.names) && stale.names.length > 0 ? ` (${stale.names.join(", ")})` : ""
          console.log(`\n  Stale registrations: ${stale.count} disconnected row(s) the next reap sweep removes${named}`)
        }
      }
      if (key === "reconnect_grace_rows" && value !== null && typeof value === "object") {
        // Neither a wedge nor litter: the launch ended, but the grace window
        // still holds the row, so the next sweep will not touch it either.
        const grace = value as { count?: unknown; names?: unknown }
        if (typeof grace.count === "number" && grace.count > 0) {
          const named = Array.isArray(grace.names) && grace.names.length > 0 ? ` (${grace.names.join(", ")})` : ""
          console.log(`  Reconnect grace: ${grace.count} disconnected row(s) the sweep keeps until grace ends${named}`)
        }
      }
    }
    // 15588 — show the live roster section so chief can answer "who is
    // connected / who is idle >15min" with one command. Roster comes from
    // the dispatcher's cli_health response (live `clients` map, not the
    // DB), so it reflects active connections.
    if (Array.isArray(result.sessions) && result.sessions.length > 0) {
      console.log(`\n  Sessions: ${result.sessions.length} active`)
      const nW = Math.max(4, ...result.sessions.map((r) => r.name.length))
      const rW = Math.max(4, ...result.sessions.map((r) => r.role.length))
      console.log(
        `    ${pad("NAME", nW)}  ${pad("ROLE", rW)}  ${pad("PID", 7)}  ${pad("UPTIME", 10)}  ${pad("IDLE", 8)}  CWD`,
      )
      for (const r of result.sessions) {
        console.log(
          `    ${pad(r.name, nW)}  ${pad(r.role, rW)}  ${pad(String(r.pid), 7)}  ${pad(fmtDur(r.uptimeMs), 10)}  ${pad(fmtDur(r.idleMs), 8)}  ${fmtCwd(r.cwd)}`,
        )
      }
    }
    if (result.daemon) {
      console.log(
        `\n  Daemon: pid=${result.daemon.pid}, uptime=${fmtDur(result.daemon.uptime * 1000)}, clients=${result.daemon.clients}`,
      )
    }
  } catch {
    // Fallback: just print the raw result
    await writeJsonStdout(result, 2)
  }
  // #37430 - the wake-failure record has a reader: this is it. Outside the
  // section try/catch so a ledger problem can never suppress the health view.
  const wakeLines = formatDeliveryWakeHealth(process.env, Date.now())
  if (wakeLines.length > 0) {
    console.log("\n  Delivery:")
    for (const line of wakeLines) console.log(line)
  }
}

// ---------------------------------------------------------------------------
// Doctor — daemon code-staleness check (@km/tribe/20033 prevention)
// ---------------------------------------------------------------------------

export type DoctorCheckVerdict = "OK" | "WARNING" | "CRITICAL" | "UNKNOWN"
export type DoctorFinalVerdict = "OK" | "WARNING" | "FAIL" | "UNKNOWN"

export interface DoctorOutcome {
  verdict: DoctorFinalVerdict
  exitCode: 0 | 1 | 2 | 3
}

/**
 * Reduce every doctor check through one verdict algebra. UNKNOWN is worst:
 * an unanswerable check can never be collapsed into an evidence-free green.
 */
export function deriveDoctorOutcome(checks: readonly DoctorCheckVerdict[]): DoctorOutcome {
  if (checks.includes("UNKNOWN")) return { verdict: "UNKNOWN", exitCode: 2 }
  if (checks.includes("CRITICAL")) return { verdict: "FAIL", exitCode: 1 }
  if (checks.includes("WARNING")) return { verdict: "WARNING", exitCode: 3 }
  return { verdict: "OK", exitCode: 0 }
}

interface DoctorHealthShape {
  code_pin?: {
    stale: boolean | null
    reason: string | null
    running: string | null
    on_disk: string | null
    superproject_pin: string | null
    /**
     * Ancestry direction of an on_disk-vs-pin mismatch (additive field; older
     * daemons omit it). The shape is declared so it isn't silently dropped by
     * callers that log or forward the full payload.
     */
    pin_direction?: PinDirection | null
  }
}

export type DoctorRailCheck =
  | { severity: "OK"; evidence: { messageId: string; waitedMs: number } }
  | { severity: "CRITICAL"; diagnosis: string; remedy: string }

export interface DoctorDiagnosticCheck {
  severity: DoctorCheckVerdict
  diagnosis: string
  remedy?: string
  values?: { running: string; on_disk: string; pin: string }
}

function probeFailure(probe: Exclude<GitProbe, { ok: true }>): string {
  const { path, operation, errno, message } = probe.failure
  return `${operation} failed path=${path} errno=${errno}: ${message}`
}

/**
 * @km/tribe/20033 prevention — the daemon code-staleness probe. It lives here,
 * outside the daemon, because the in-daemon `code_pin` detector (handleHealth)
 * can only report staleness when the running daemon is new enough to CONTAIN
 * it: a daemon that predates the detector serves old handlers AND cannot
 * self-report. This probe needs no self-verdict — it takes the daemon's startup
 * cert and probes on-disk and pin itself at the daemon's root.
 *
 * `pinDirection` is an INPUT, not derived here: resolving ancestry needs
 * `git merge-base --is-ancestor` (IO), and this check is tested with
 * fabricated GitProbe values, no live git — mirrors the same pure/impure
 * split as code-pin.ts's evaluateCodePin. Callers (cmdDoctor) resolve
 * direction via resolvePinDirection and pass the fact in; pass null when
 * on_disk/pin don't differ (direction moot) or wasn't computed.
 */
export function evaluateDoctorIdentity(
  reported: { cert: string | null; root: string } | undefined,
  resolved: CheckoutCodeIdentity | undefined,
  pinDirection: PinDirection | null,
): DoctorDiagnosticCheck {
  if (reported === undefined) {
    return {
      severity: "UNKNOWN",
      diagnosis: "daemon status did not report code identity path=? errno=UNSUPPORTED_CODE_IDENTITY",
      remedy: "materialize current Tribe code, reload the daemon, then re-run `tribe doctor`",
    }
  }
  if (!reported.root || reported.cert === null) {
    return {
      severity: "UNKNOWN",
      diagnosis: `daemon code identity is unresolved path=${reported.root || "?"} errno=UNREPORTED_CERT`,
      remedy: "reload the daemon from a Git-backed Tribe checkout, then re-run `tribe doctor`",
    }
  }
  if (resolved === undefined) {
    return { severity: "UNKNOWN", diagnosis: `checkout identity was not resolved path=${reported.root} errno=NO_PROBE` }
  }
  if (!resolved.onDisk.ok) {
    return { severity: "UNKNOWN", diagnosis: probeFailure(resolved.onDisk) }
  }
  if (!resolved.superprojectPin.ok) {
    // `git rev-parse --show-superproject-working-tree` exits 0 with empty
    // output when this checkout has no superproject — e.g. CI's own
    // standalone checkout of tribe, or any bare `git clone`. That is a fact
    // about the checkout shape, not a probe failure: `probeGitValue` folds
    // it into EMPTY_RESULT specifically so callers can tell it apart from a
    // genuine error (git missing, corrupt repo, permission denied — all of
    // which keep their own distinct errno and still fall through to
    // UNKNOWN below). With no pin to compare against, identity reduces to
    // running-vs-on-disk only.
    if (resolved.superprojectPin.failure.errno !== "EMPTY_RESULT") {
      return { severity: "UNKNOWN", diagnosis: probeFailure(resolved.superprojectPin) }
    }
    if (reported.cert !== resolved.onDisk.value) {
      return {
        severity: "CRITICAL",
        diagnosis:
          `daemon code integrity mismatch running=${reported.cert} on_disk=${resolved.onDisk.value} ` +
          "pin=none (standalone checkout, no superproject)",
        remedy: `compare the selected Tribe source root with the daemon-reported root ${reported.root}; reload the daemon from the intended source, then re-run \`tribe doctor\``,
      }
    }
    return {
      severity: "OK",
      diagnosis: `running=${reported.cert} on_disk=${resolved.onDisk.value} pin=none (standalone checkout, no superproject)`,
    }
  }
  const values = {
    running: reported.cert,
    on_disk: resolved.onDisk.value,
    pin: resolved.superprojectPin.value,
  }
  if (values.running !== values.on_disk) {
    return {
      severity: "CRITICAL",
      values,
      diagnosis: `daemon code integrity mismatch running=${values.running} on_disk=${values.on_disk} pin=${values.pin}`,
      remedy: `compare the selected Tribe source root with the daemon-reported root ${reported.root}; reload the daemon from the intended source, then re-run \`tribe doctor\``,
    }
  }
  if (values.on_disk !== values.pin) {
    if (pinDirection === "checkout-ahead") {
      return {
        severity: "WARNING",
        values,
        diagnosis:
          `Tribe checkout is ahead of its host pin running=${values.running} on_disk=${values.on_disk} pin=${values.pin} ` +
          "(the pin lags the checkout; convergence pending elsewhere)",
        remedy:
          "no daemon action needed; do NOT materialize the submodule from this pin, it would roll the checkout " +
          "backward. If the pin itself needs to move, that is a superproject change made upstream, not a `tribe doctor` remedy.",
      }
    }
    if (pinDirection === "divergent") {
      return {
        severity: "WARNING",
        values,
        diagnosis:
          `Tribe checkout and its host pin have diverged running=${values.running} on_disk=${values.on_disk} pin=${values.pin} ` +
          "(neither is an ancestor of the other)",
        remedy: "investigate before acting; no mechanical remedy applies here",
      }
    }
    if (pinDirection === "checkout-behind") {
      return {
        severity: "WARNING",
        values,
        diagnosis: `Tribe checkout is behind its host pin running=${values.running} on_disk=${values.on_disk} pin=${values.pin}`,
        remedy:
          `resolve the superproject with \`git -C ${JSON.stringify(reported.root)} rev-parse --show-superproject-working-tree\`, ` +
          "materialize its pinned Tribe submodule, then re-run `tribe doctor`",
      }
    }
    return {
      severity: "UNKNOWN",
      values,
      diagnosis:
        `Tribe checkout differs from its host pin running=${values.running} on_disk=${values.on_disk} pin=${values.pin}, ` +
        "but ancestry between them could not be resolved (unknown-direction)",
      remedy: "do not guess; inspect both commits (e.g. fetch missing objects) before acting",
    }
  }
  return {
    severity: "OK",
    values,
    diagnosis: `running=${values.running} on_disk=${values.on_disk} pin=${values.pin}`,
  }
}

type DoctorVersionRow = {
  name: string
  protocol_versions?: number[]
  version_state?: "current" | "version-degraded" | "version-unknown" | string
}

export function evaluateDoctorVersions(
  daemonProtocol: number | undefined,
  sessions: readonly DoctorVersionRow[],
): DoctorDiagnosticCheck {
  if (daemonProtocol === undefined) {
    return { severity: "UNKNOWN", diagnosis: "daemon protocol version is unresolved" }
  }
  const degraded = sessions
    .filter((session) => session.version_state === "version-degraded")
    .map(
      (session) =>
        `${session.name}=version-degraded(${(session.protocol_versions ?? []).map((v) => `v${v}`).join(",") || "unknown"})`,
    )
  if (daemonProtocol < TRIBE_PROTOCOL_VERSION) degraded.unshift(`daemon=version-degraded(v${daemonProtocol})`)
  if (degraded.length > 0) {
    return {
      severity: "WARNING",
      diagnosis: degraded.join(" "),
      remedy: "finish the rolling Tribe restart so every daemon and seat negotiates the current wire version",
    }
  }
  const unknown = sessions
    .filter(
      (session) =>
        session.version_state === undefined ||
        session.version_state === "version-unknown" ||
        !Array.isArray(session.protocol_versions),
    )
    .map((session) => session.name)
  if (unknown.length > 0) {
    return { severity: "UNKNOWN", diagnosis: `wire version unresolved for ${unknown.join(", ")}` }
  }
  const seats = sessions.map(
    (session) =>
      `${session.name}:${(session.protocol_versions ?? []).map((version) => `v${version}`).join(",") || "none"}`,
  )
  return {
    severity: "OK",
    diagnosis: `daemon=v${daemonProtocol} seats=${seats.join(" ") || "none"}`,
  }
}

type DoctorMembershipDiscrepancy = { status?: string; missing?: Array<{ name: string; state: string }> }

export function evaluateDoctorMembership(
  sessions: readonly MemberObservation[],
  discrepancy: DoctorMembershipDiscrepancy | undefined,
): DoctorDiagnosticCheck {
  const rows = sessions.map((session) => {
    const progress = session.mailbox_progress
    const read =
      progress.state === "observed"
        ? progress.last_attention_read_at_ms +
          " age=" +
          progress.last_attention_read_age_ms +
          "ms scope=mailbox-name observed_at=" +
          progress.observed_at_ms
        : "unobserved (tribe.members mailbox-name receipt absent; observed_at=" + progress.observed_at_ms + ")"
    return (
      session.name +
      " transport=" +
      session.transport_state +
      " connector_owner=" +
      session.owner_state +
      " mailbox authority=" +
      session.mailbox_read_capability.state +
      " (" +
      session.mailbox_read_capability.reason +
      ") canonical mailbox READ=" +
      read +
      " agent process=unobserved"
    )
  })
  const known = new Set(sessions.map((session) => session.name))
  const missing = (discrepancy?.missing ?? []).filter((row) => !known.has(row.name))
  for (const row of missing) {
    rows.push(
      row.name +
        " transport=" +
        row.state +
        " registration=unobserved mailbox authority=unobserved canonical mailbox READ=unobserved (tribe.members membership_discrepancy) agent process=unobserved",
    )
  }
  const diagnosis =
    "tribe.members: " +
    (rows.join("; ") || "seats=none in default registration view (finished history excluded); agent process=unobserved")
  if (sessions.some((session) => session.mailbox_read_capability.state === "unavailable")) {
    return {
      severity: "WARNING",
      diagnosis,
      remedy:
        "restore the affected launch's inherited mailbox authority, then read its own inbox and re-run tribe doctor",
    }
  }
  if (missing.length > 0 || sessions.some((session) => session.mailbox_progress.state === "unobserved")) {
    return {
      severity: "UNKNOWN",
      diagnosis,
      remedy:
        "verify each affected seat's own canonical mailbox read and registration acknowledgement; inspect provider MCP calls only when that rail actually fails",
    }
  }
  return { severity: "OK", diagnosis }
}

/** The daemon's bridge-lost paging arming (25662), as cli_health reports it. */
export function evaluateDoctorBridgeLost(arming: unknown): DoctorDiagnosticCheck {
  const shape = arming as
    | { armed?: unknown; reason?: unknown; config?: { owners?: unknown; graceMs?: unknown } }
    | null
    | undefined
  if (shape?.armed === true && Array.isArray(shape.config?.owners) && typeof shape.config?.graceMs === "number") {
    return {
      severity: "OK",
      diagnosis: `bridge-lost paging armed: owners=${shape.config.owners.join(",")} grace=${shape.config.graceMs / 1000}s`,
    }
  }
  if (shape?.armed === false && typeof shape.reason === "string") {
    return {
      severity: "WARNING",
      diagnosis: `bridge-lost paging disarmed: ${shape.reason}`,
      remedy:
        "set TRIBE_BRIDGE_LOST_OWNERS to two or more seats (comma-separated) in the daemon's environment, then restart the daemon",
    }
  }
  return {
    severity: "UNKNOWN",
    diagnosis: "bridge-lost paging state unreported: the running daemon predates 25662 or its health monitor is off",
  }
}

/**
 * The health sample's cadence (24248), as cli_health reports it. A tick skipped because the last sample is still
 * running is a sample nobody took: while one is being skipped now, the host monitor is behind, and doctor warns.
 */
export function evaluateDoctorHealthSample(stats: unknown): DoctorDiagnosticCheck {
  const shape = stats as
    | { skipped?: unknown; consecutiveSkips?: unknown; maxObservedRunMs?: unknown; started?: unknown }
    | null
    | undefined
  if (
    typeof shape?.skipped !== "number" ||
    typeof shape.consecutiveSkips !== "number" ||
    typeof shape.maxObservedRunMs !== "number" ||
    typeof shape.started !== "number"
  ) {
    return {
      severity: "UNKNOWN",
      diagnosis:
        "health sample cadence unreported: the running daemon predates 24248's rail count or its health monitor is off",
    }
  }
  const longest = `longest sample ${(shape.maxObservedRunMs / 1000).toFixed(1)}s`
  if (shape.consecutiveSkips > 0) {
    return {
      severity: "WARNING",
      diagnosis:
        `health sample behind: ${shape.consecutiveSkips} tick(s) skipped in a row now, ${shape.skipped} since start ` +
        `(${shape.started} samples, ${longest})`,
      remedy:
        "read the daemon log's `health-sample: skipped tick` lines for how long the running sample has taken; a census " +
        "that outruns the tick is the host's load or a pathological journal walk",
    }
  }
  return {
    severity: "OK",
    diagnosis: `health sample on cadence: ${shape.skipped} skipped tick(s) since start (${shape.started} samples, ${longest})`,
  }
}

type DoctorConnect = typeof connectToDaemon

/**
 * Exercise the coordination rail through its ordinary write + long-poll
 * paths. The pending sender and ephemeral receiver are isolated from every
 * live seat identity; the receiver consumes the canary before disconnecting.
 */
export async function probeDoctorRail(
  socketPath = resolveSocketPath(),
  connect: DoctorConnect = connectToDaemon,
): Promise<DoctorRailCheck> {
  let receiver: DaemonClient | undefined
  let sender: DaemonClient | undefined
  try {
    receiver = await connect(socketPath, { callTimeoutMs: 3_000 })
    sender = await connect(socketPath, { callTimeoutMs: 3_000 })
    const registered = mcpJsonContent(
      await receiver.call("register", {
        name: "tribe-doctor-canary",
        role: "member",
        domains: ["diagnostics"],
        delivery: "pull",
        project: process.cwd(),
        projectName: process.cwd().split("/").filter(Boolean).at(-1) ?? "unknown",
        pid: process.pid,
        protocolVersion: TRIBE_PROTOCOL_VERSION - 1,
        supportedProtocolVersions: [...TRIBE_SUPPORTED_PROTOCOL_VERSIONS],
      }),
    ) as { name?: unknown }
    if (typeof registered.name !== "string" || registered.name.length === 0) {
      throw new Error("daemon registration returned no canary mailbox name")
    }
    const mailbox = registered.name
    // Both requests share one sender socket. JSON-RPC request ordering makes
    // the wait arm before the send is dispatched, while the daemon's
    // concurrent request callbacks let the send wake that pending wait.
    const waitPromise = sender.call(
      "cli_inbox_wait",
      { session: mailbox, timeout_ms: 2_000 },
      { timeoutMs: 2_500 },
    ) as Promise<{ status?: unknown; timed_out?: unknown; waited_ms?: unknown }>
    const sendPromise = sender.call("tribe.send", {
      to: mailbox,
      message: "tribe doctor coordination-rail canary",
      type: "verdict",
      delivery: "pull",
      summary: "doctor rail canary",
    })
    const [waited, sentRaw] = await Promise.all([waitPromise, sendPromise])
    const sent = mcpJsonContent(sentRaw) as { sent?: unknown; id?: unknown; error?: unknown }
    if (sent.error !== undefined) throw new Error(String(sent.error))
    if (sent.sent !== true || typeof sent.id !== "string") {
      throw new Error("daemon send did not acknowledge the canary message")
    }
    // The wait and the send share one sender socket, so the daemon can deliver the
    // canary before the wait arms; that wait then times out on a message already in
    // the mailbox. A timeout is a rail failure only when the canary never arrived:
    // read the mailbox (no receipt, #21757) and let its presence prove delivery.
    let waitedMs = typeof waited.waited_ms === "number" ? waited.waited_ms : 0
    if (waited.status !== "woken" || waited.timed_out !== false) {
      const fetched = mcpJsonContent(await receiver.call("tribe.fetch", { receipt: false })) as {
        attention?: { actionable_unread?: readonly { id?: unknown }[] }
      }
      const arrived = (fetched.attention?.actionable_unread ?? []).some((row) => row.id === sent.id)
      if (!arrived) {
        throw new Error(`long-poll returned status=${String(waited.status)} timed_out=${String(waited.timed_out)}`)
      }
      waitedMs = typeof waited.waited_ms === "number" ? waited.waited_ms : 2_000
    } else {
      // 21757 — no model is behind the doctor's canary read; do not let a
      // health probe acknowledge a mailbox or stamp an attention read.
      await receiver.call("tribe.fetch", { receipt: false })
    }
    return {
      severity: "OK",
      evidence: {
        messageId: sent.id,
        waitedMs,
      },
    }
  } catch (error) {
    const code = (error as { code?: unknown }).code
    const detail = error instanceof Error ? error.message : String(error)
    return {
      severity: "CRITICAL",
      diagnosis: `rail canary failed${code === undefined ? "" : ` (${String(code)})`}: ${detail}`,
      remedy: 'run `tribe restart --reason "doctor rail canary failed"`, then re-run `tribe doctor`',
    }
  } finally {
    sender?.close()
    receiver?.close()
  }
}

/** Extract the health payload from a callDaemon result (MCP-wrapped or raw). */
function parseDoctorHealth(raw: unknown): DoctorHealthShape {
  return (mcpJsonContent(raw) ?? {}) as DoctorHealthShape
}

function inboxWaitProtocolMismatchError(daemonProtocolVersion: number | null, health: DoctorHealthShape): Error {
  const pins = health.code_pin
  return Object.assign(
    new Error(
      "Inbox-wait protocol version mismatch: " +
        `client=${TRIBE_PROTOCOL_VERSION} daemon=${daemonProtocolVersion ?? "unsupported"}; ` +
        `running=${pins?.running ?? "?"} on_disk=${pins?.on_disk ?? "?"} pin=${pins?.superproject_pin ?? "?"}. ` +
        "Materialize the pinned Tribe checkout and restart the daemon before retrying.",
    ),
    { code: INBOX_WAIT_PROTOCOL_MISMATCH },
  )
}

async function assertInboxWaitProtocol(client: DaemonClient, timeoutMs: number): Promise<void> {
  let daemonProtocolVersion: number | null = null
  try {
    const result = (await client.call("cli_protocol", undefined, { timeoutMs })) as {
      protocol_version?: unknown
    }
    if (typeof result.protocol_version === "number") {
      daemonProtocolVersion = result.protocol_version
    }
  } catch (err) {
    if ((err as { code?: unknown }).code !== -32601) throw err
  }

  if (daemonProtocolVersion !== null && isSupportedProtocolVersion(daemonProtocolVersion)) return

  let health: DoctorHealthShape = {}
  try {
    health = parseDoctorHealth(await client.call("tribe.health", undefined, { timeoutMs }))
  } catch {
    // The protocol verdict is already authoritative. Health is best-effort
    // diagnostic enrichment for daemons too old to expose code-pin details.
  }
  throw inboxWaitProtocolMismatchError(daemonProtocolVersion, health)
}

export type DoctorSection = Readonly<{
  name: string
  checks: Readonly<Record<string, DoctorDiagnosticCheck>>
}>

function printDoctorCheck(check: DoctorDiagnosticCheck, okPrefix = "", problemPrefix = ""): void {
  const prefix = check.severity === "OK" ? okPrefix : problemPrefix
  const line = `  ${check.severity} — ${prefix}${check.diagnosis}`
  if (check.severity === "OK") console.log(line)
  else {
    console.error(line)
    if (check.remedy) console.error(`  REMEDY — ${check.remedy}`)
  }
}

/** 28770 — the text a daemon-backed doctor row carries when the ONE connection never opened. */
function unavailableDoctorRow(name: string): DoctorDiagnosticCheck {
  return { severity: "UNKNOWN", diagnosis: `${name} query failed: no daemon connection` }
}

/**
 * 28770 — when doctor's single connection already failed as ABSENT or REFUSED, the rail canary must
 * report that same error instead of opening a fresh connection and paying the 28674 restart-retry
 * window a second time for a socket already known gone (probeDoctorRail's `connect` seam).
 */
function doctorRailConnect(failure: unknown): DoctorConnect | undefined {
  if (failure === undefined) return undefined
  const direct = (failure as { code?: unknown }).code
  const cause = (failure as { cause?: unknown }).cause
  const code = direct ?? (cause as { code?: unknown } | undefined)?.code
  if (code !== "ENOENT" && code !== "ECONNREFUSED") return undefined
  const stored = Object.assign(new Error(failure instanceof Error ? failure.message : String(failure)), { code })
  return () => Promise.reject(stored)
}

async function cmdDoctor(
  opts: { fix?: boolean; json?: boolean },
  doctorSections?: () => Promise<readonly DoctorSection[]>,
): Promise<void> {
  let sections: readonly DoctorSection[] | undefined
  if (doctorSections !== undefined) {
    try {
      sections = await doctorSections()
    } catch (error) {
      sections = [
        {
          name: "extensions",
          checks: {
            collection: {
              severity: "UNKNOWN",
              diagnosis: `doctor section collection failed: ${inspect(error, { depth: 3 })}`,
            },
          },
        },
      ]
    }
  }
  let status: {
    sessions?: DoctorVersionRow[]
    daemon?: {
      protocol_version?: number
      code_identity?: { cert: string | null; root: string }
    }
  } = {}
  let daemonProtocol: number | undefined
  let membership: DoctorDiagnosticCheck = unavailableDoctorRow("membership")
  let bridgeLost: DoctorDiagnosticCheck = unavailableDoctorRow("bridge-lost paging")
  let healthSample: DoctorDiagnosticCheck = unavailableDoctorRow("health sample")
  const socketPath = resolveSocketPath()
  // 28770 — doctor is ONE read, not four. A single connection serves every row below, so an absent
  // socket pays the 28674 restart-retry window once instead of once per call: four connections made
  // that window 4 × 6 s (~24 s) against the 10 s a caller — or its test row — is willing to wait.
  let connectFailure: unknown
  try {
    await withCliDaemonClient(async (client) => {
      try {
        status = (await client.call("cli_status")) as typeof status
      } catch {
        // silent-fallback-allow: older daemons omit cli_status; doctor marks UNKNOWN
      }
      daemonProtocol = status.daemon?.protocol_version
      if (daemonProtocol === undefined) {
        try {
          const protocol = (await client.call("cli_protocol")) as { protocol_version?: unknown }
          if (typeof protocol.protocol_version === "number") daemonProtocol = protocol.protocol_version
        } catch {
          // silent-fallback-allow: cli_protocol unresolved → doctor UNKNOWN, not a fake version
        }
      }
      try {
        const members = parseMembersObservation(mcpJsonContent(await client.call("tribe.members")))
        membership = evaluateDoctorMembership(
          members.sessions,
          members["membership_discrepancy"] as DoctorMembershipDiscrepancy | undefined,
        )
      } catch (error) {
        membership = {
          severity: "UNKNOWN",
          diagnosis: `membership query failed: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      try {
        const health = (await client.call("cli_health")) as {
          bridge_lost?: unknown
          health_sample?: unknown
        }
        bridgeLost = evaluateDoctorBridgeLost(health.bridge_lost)
        healthSample = evaluateDoctorHealthSample(health.health_sample)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        bridgeLost = { severity: "UNKNOWN", diagnosis: `bridge-lost paging query failed: ${reason}` }
        healthSample = { severity: "UNKNOWN", diagnosis: `health sample query failed: ${reason}` }
      }
    }, "throw")
  } catch (error) {
    // silent-fallback-allow: the connection never opened, so every daemon-backed row takes this one
    // error (loud: the reason is on all three rows) with the text the four separate connections printed.
    connectFailure = error
    const reason = error instanceof Error ? error.message : String(error)
    membership = { severity: "UNKNOWN", diagnosis: `membership query failed: ${reason}` }
    bridgeLost = { severity: "UNKNOWN", diagnosis: `bridge-lost paging query failed: ${reason}` }
    healthSample = { severity: "UNKNOWN", diagnosis: `health sample query failed: ${reason}` }
  }
  const rawReportedIdentity = status.daemon?.code_identity
  const reportedIdentity =
    rawReportedIdentity &&
    typeof rawReportedIdentity.root === "string" &&
    (typeof rawReportedIdentity.cert === "string" || rawReportedIdentity.cert === null)
      ? rawReportedIdentity
      : undefined
  const resolvedIdentity =
    reportedIdentity?.root && typeof reportedIdentity.root === "string"
      ? resolveCheckoutCodeIdentity(reportedIdentity.root)
      : undefined
  // Same precondition as gatherCodePin: only worth resolving ancestry when
  // on_disk and pin actually differ (and both resolved in the first place).
  const identityPinDirection =
    reportedIdentity?.root &&
    resolvedIdentity?.onDisk.ok &&
    resolvedIdentity.superprojectPin.ok &&
    resolvedIdentity.onDisk.value !== resolvedIdentity.superprojectPin.value
      ? resolvePinDirection(
          reportedIdentity.root,
          resolvedIdentity.onDisk.value,
          resolvedIdentity.superprojectPin.value,
        )
      : null
  const identity = evaluateDoctorIdentity(reportedIdentity, resolvedIdentity, identityPinDirection)
  const versions = evaluateDoctorVersions(daemonProtocol, status.sessions ?? [])
  const rail = await probeDoctorRail(socketPath, doctorRailConnect(connectFailure))
  // @ag/tribe/24159 — informational only, never folded into `outcome`: a
  // missing tee file just means no daemon has logged since the file was
  // last rotated/pruned, not a doctor failure.
  const daemonStderrLog = describeDaemonStderrLog()
  const outcome = deriveDoctorOutcome([
    identity.severity,
    versions.severity,
    membership.severity,
    bridgeLost.severity,
    healthSample.severity,
    rail.severity,
    ...(sections ?? []).flatMap((section) => Object.values(section.checks).map((check) => check.severity)),
  ])

  if (opts.json) {
    await writeJsonStdout(
      {
        verdict: outcome.verdict,
        identity,
        versions,
        membership,
        bridge_lost: bridgeLost,
        health_sample: healthSample,
        rail,
        daemon_stderr_log: daemonStderrLog,
        ...(sections === undefined ? {} : { sections }),
      },
      2,
    )
    process.exitCode = outcome.exitCode
    return
  }

  console.log("TRIBE DOCTOR — coordination rail + daemon code identity\n")
  printDoctorCheck(identity, "code identity ", "code identity: ")
  printDoctorCheck(versions, "wire versions ", "wire versions: ")
  printDoctorCheck(membership, "membership ")
  printDoctorCheck(bridgeLost)
  printDoctorCheck(healthSample)

  if (rail.severity === "OK") {
    console.log(`  OK — rail canary message=${rail.evidence.messageId} waited_ms=${rail.evidence.waitedMs}`)
  } else {
    console.error(`  CRITICAL — ${rail.diagnosis}`)
    console.error(`  REMEDY — ${rail.remedy}`)
  }

  console.log(
    `  daemon stderr log — ${daemonStderrLog.path} (${
      daemonStderrLog.exists ? `${daemonStderrLog.sizeBytes} bytes` : "not yet created"
    })`,
  )

  for (const section of sections ?? []) {
    console.log(`\n  ${section.name}`)
    for (const [name, check] of Object.entries(section.checks)) {
      printDoctorCheck(check, `${name}: `, `${name}: `)
    }
  }

  if (outcome.verdict === "OK") {
    return
  }

  console.error(`\n  FINAL ${outcome.verdict} — derived from the worst doctor check.`)
  if (opts.fix) console.error("  --fix is read-only; execute the diagnosis-specific REMEDY line(s) above.")
  process.exitCode = outcome.exitCode
}

/**
 * Inbox status — count + age of unanswered actionable attention: unread
 * attention messages plus open balls without an owner TAKING receipt. JSON
 * when `--json` is set; otherwise a human-readable summary. Used by
 * `tools/agent-rig/hooks/chief-drain-check.sh` and its installed
 * `.agents/hooks` twin.
 * Delivery-attention lineage: @ag/tribe/21626-per-seat-inbox-staleness-alarm.
 */
interface InboxStatusSummary {
  session: string
  unread_count: number
  /** The ids `unread_count` counts. Absent from a daemon older than the Stop
   * hook that consumes it: a caller must read absence as UNKNOWN, never as an
   * empty set — collapsing the two would stop a seat with an unread inbox. */
  unread_ids?: string[]
  oldest_unread_age_min: number
  /** Balls `session` owes (requests, queries, assigns, and alarms/incidents)
   * from the complete set in `readAttentionProjection`: untaken, past the end its
   * TAKING receipt named, or with no due at all (31092, @cto 618f9d5a). */
  owed_count?: number
  /** Total alarm (incident) balls owned by `session` from the complete owned set. */
  owed_alarm_count?: number
  /** Owned alarm (incident) balls whose quiet-until has not passed: open, not owed,
   *  and deliberately excluded from owed_count (#33312). Absent from daemons older
   *  than this field: read absence as UNKNOWN, never as zero. */
  acknowledged_incident_count?: number
  /** Oldest open ball owned by `session` from the complete owned set. */
  oldest_owed?: {
    id: string
    sender: string
    age_ms: number
    summary: string | null
    alarm: boolean
  } | null
  /** Oldest-first preview (at most 10 rows) of open balls owned by `session`;
   * the full owned set belongs in `tribe pending`. */
  owed_balls?: Array<{
    id: string
    sender: string
    age_ms: number
    summary: string | null
    alarm: boolean
  }>
  /** Retained owner-to-requester status messages for open requests on either side.
   * Null is unavailable; optional for older daemons. Never an unread count. */
  open_request_status_count?: number | null
  /** Latest sequence in the current open-request set, not a cursor or read proof.
   * May decrease when a request settles. */
  latest_open_request_status_seq?: number | null
  /** Launch-scoped reads only, and only while this seat's own tribe transport
   * is not connected (G9 P0 row 7). */
  transport_state?: "disconnected"
  transport_reason?: string
  /** True while this seat has a live inbox-wait parked on the daemon (#44960, @cto fd7b9a03).
   * Absent on older daemons. */
  inbox_wait_active?: boolean
}

export function formatInboxStatus(result: InboxStatusSummary): string {
  const n = result.unread_count
  const attention =
    n === 0
      ? `${result.session}: no unanswered actionables.`
      : `${result.session}: ${n} unanswered actionable item${n === 1 ? "" : "s"}, oldest ${result.oldest_unread_age_min}min ago.`
  const count = result.open_request_status_count
  const seq = result.latest_open_request_status_seq
  const acknowledged = result.acknowledged_incident_count
  // Absence means the daemon predates the field: say nothing rather than "0".
  const incidents =
    acknowledged !== undefined && acknowledged > 0
      ? `\n${acknowledged} open incident${acknowledged === 1 ? "" : "s"} acknowledged (next check in the future).`
      : ""
  const statuses =
    count == null || seq === undefined
      ? "Open-request status evidence unavailable."
      : `${count} status message${count === 1 ? "" : "s"} associated with your open requests` +
        (seq === null ? "." : ` (latest sequence ${seq}).`)
  return `${attention}${incidents}\n${statuses}\nRecover a request's statuses: tribe log --ref-prefix <request-id> --json`
}

async function cmdInboxStatus(opts: { session?: string; json?: boolean }): Promise<void> {
  const result = (await callDaemon(cliInboxMethod("status", opts.session), {
    ...cliInboxTargetParams("inbox-status", opts.session),
    ...(opts.session === undefined ? { receipt: true } : {}),
  })) as InboxStatusSummary
  warnIfSelfTransportDown("inbox-status", result)
  if (opts.json) {
    await writeJsonStdout(result)
    return
  }
  console.log(formatInboxStatus(result))
}

/** The daemon's answer to `cli_turn_end_receipt_by_launch_v1`. */
interface TurnEndReceipt {
  recorded: true
  session: string
  launch_id: string
  launch_parent_pid: number
  received_at: number
}

/**
 * #38555 slice 2: record that this launch's turn ended. Identity is the hab token (HAB_ID_TOKEN); a process without
 * one is refused by name before any call (cliInboxTargetParams). A daemon refusal is one stderr line and exit 1.
 */
async function cmdTurnEnded(opts: { json?: boolean }): Promise<void> {
  // One failure output for every cause (no token, daemon refusal, no daemon): the help text promises it.
  const fail = async (cause: string): Promise<void> => {
    console.error(`tribe turn-ended: no receipt written: ${cause}`)
    if (opts.json) await writeJsonStdout({ recorded: false, error: cause })
    process.exitCode = 1
  }
  const target = readLaunchInboxTargetFromEnvironment(process.env)
  if (!target.ok) return fail(target.reason)
  const params = {
    launch_id: target.launchId,
    id_token: target.idToken,
    ...(target.persona === undefined ? {} : { persona: target.persona }),
  }
  let receipt: TurnEndReceipt
  try {
    receipt = (await callDaemon("cli_turn_end_receipt_by_launch_v1", params, "throw")) as TurnEndReceipt
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  if (opts.json) {
    await writeJsonStdout(receipt)
    return
  }
  console.log(
    `${receipt.session}: turn end recorded at ${new Date(receipt.received_at).toISOString()} (launch ${receipt.launch_id}).`,
  )
}

function readOperatorCapabilityFromInheritedFd(fdRaw: string | undefined): string | undefined {
  if (fdRaw === undefined) return undefined
  const fd = Number(fdRaw)
  if (!Number.isSafeInteger(fd) || fd < 3) {
    throw new Error(`TRIBE_OPERATOR_CAPABILITY_FD must name an inherited fd >= 3, received ${JSON.stringify(fdRaw)}`)
  }
  const capability = readFileSync(fd, "utf8").trim()
  if (!capability) throw new Error("TRIBE_OPERATOR_CAPABILITY_FD contained an empty operator capability")
  return capability
}

async function cmdInboxDrain(opts: {
  session?: string
  limit?: number
  json?: boolean
  peek?: boolean
}): Promise<void> {
  const result = (await callDaemon(cliInboxMethod("drain", opts.session), {
    ...cliInboxTargetParams("inbox-drain", opts.session),
    limit: opts.limit ?? 10,
    peek: opts.peek,
    // The fd number is public process metadata; the capability content never
    // enters env/argv, where another same-user process could inspect it.
    operator_capability: readOperatorCapabilityFromInheritedFd(process.env.TRIBE_OPERATOR_CAPABILITY_FD),
  })) as InboxDrainResult
  if (opts.json) {
    if (!opts.peek) {
      console.error(
        `tribe inbox-drain: read was destructive; messages consumed and cursor advanced. Use --peek to read without consuming.`,
      )
    }
    await writeJsonStdout(result)
    return
  }
  for (const event of result.events) {
    console.log(`${event.from} [${event.type}]`)
    console.log(event.content)
  }
  if (opts.peek) {
    console.log(
      `${result.session} (PEEK): viewed ${result.drained_count} actionable DM${result.drained_count === 1 ? "" : "s"}; ` +
        `${result.unread_count} remaining.`,
    )
  } else {
    console.log(
      `[CONSUMED] ${result.session}: drained ${result.drained_count} actionable DM${result.drained_count === 1 ? "" : "s"}; ` +
        `${result.unread_count} remaining.`,
    )
    console.log(
      `\n(Note: this drain consumed the messages and advanced the cursor. Use --peek to read without consuming; recover consumed rows with: ${JSON_TO_FILE_RECOVERY})`,
    )
  }
}

interface SelfInboxEvent {
  id?: string
  from?: string
  type?: string
  content?: string
}

interface InboxPendingBallSummary {
  total?: number
  owed_count?: number
  acknowledged_incident_count?: number
}

interface SelfInboxResult {
  attention?: {
    /** 21757 — retention archived unread actionables while this seat was dormant. */
    pruned?: { count?: number; before?: string; recorded_at?: string }
    actionable_unread?: SelfInboxEvent[]
    pending_balls?: Array<{
      request_id?: string
      sender?: string
      summary?: string
      request_kind?: "request" | "incident"
    }>
    pending_balls_summary?: InboxPendingBallSummary
    sent_offline_balls?: Array<{
      request_id: string
      recipient: string
      expires_at: string | null
      owner_transport_offline_since: string | null
      owner_transport_live?: boolean | null
    }>
    sent_offline_balls_summary?: { total: number; truncated: boolean }
  }
  events?: SelfInboxEvent[]
  cursor?: number
}

function printSelfInboxEvent(event: SelfInboxEvent): void {
  console.log(`${event.from ?? "unknown"} [${event.type ?? "message"}]`)
  console.log(event.content ?? "")
}

/** One attention pending-ball line. A watcher incident is labelled so a CLI
 *  seat can tell it apart from an ordinary peer request; ordinary requests
 *  keep the bare `pending from …` form. A row with no `request_kind` is a
 *  historical journal outcome and renders as an ordinary request. */
export function formatPendingBallLine(ball: {
  request_id?: string
  sender?: string
  request_kind?: "request" | "incident"
}): string {
  const kind = ball.request_kind === "incident" ? " incident" : ""
  return `pending${kind} from ${ball.sender ?? "unknown"} [${ball.request_id ?? "unidentified"}]`
}

/**
 * 33568: a consuming read acknowledges the ROWS in the mailbox; it does not settle an open ball, and the
 * same row legitimately stays in attention as a ball this seat still owes. The old notice stopped at
 * "messages consumed", which reads as finished, so the receipt now names the balls that remain owed in
 * the same line. The first sentence is unchanged for callers that match on it.
 *
 * 39205: open obligations include acknowledged incidents. The daemon reports their count and the
 * owed count before capping the preview. An older daemon's open total cannot answer either question.
 */
function inboxConsumeNotice(summary: InboxPendingBallSummary | undefined): string {
  const notice =
    "tribe inbox: read was destructive; messages consumed and cursor advanced. Use --peek to read without consuming."
  const owedBalls = summary?.owed_count
  if (typeof owedBalls !== "number" || !Number.isSafeInteger(owedBalls) || owedBalls < 0) {
    return `${notice} This read reported no owed count. Check with tribe pending.`
  }
  const owed =
    owedBalls === 0
      ? " You owe no open ball."
      : ` ${owedBalls} ball(s) you still owe remain in attention. Answer them with tribe pending.`
  const acknowledged = summary?.acknowledged_incident_count
  if (typeof acknowledged !== "number" || !Number.isSafeInteger(acknowledged) || acknowledged < 0) {
    return `${notice}${owed} This read reported no acknowledged incident count. Check with tribe pending.`
  }
  const incidents =
    acknowledged === 0
      ? ""
      : ` ${acknowledged} acknowledged incident${acknowledged === 1 ? " remains" : "s remain"} open.`
  return `${notice}${owed}${incidents}`
}

/**
 * 37516 — one intent decides the read. 30793's default stands: the plain verb
 * inspects, because an events-only read that consumed lost a real verdict
 * (@cto turn43 ruling, 2026-11-22). What 37516 adds is the missing half: a
 * receipt:false peek (21757) neither acknowledges the mailbox cursor nor stamps
 * the attention-read clock the fleet watcher measures a seat by, so the reader
 * must be told that the taking verb is the explicit `--consume`.
 */
export function inboxReadConsumes(opts: { peek?: boolean; consume?: boolean }): boolean {
  return !opts.peek && (opts.consume ?? false)
}

/**
 * 37516 — a peek is not a read. Say it where the rows are printed, so a seat
 * cannot take the inspecting verb for the read that retires its mailbox.
 */
export function inboxPeekNotice(actionableRows: number): string {
  return (
    `tribe inbox: PEEK — ${actionableRows} actionable row(s) NOT acknowledged; a peek never retires an inbox row ` +
    "and does not count as your read (a fleet watcher can page this seat as demand-unconsumed). " +
    "Take the mailbox with: tribe inbox --consume"
  )
}

function warnPeekNotAcknowledged(result: SelfInboxResult): void {
  const count = result.attention?.actionable_unread?.length ?? 0
  if (count > 0) console.error(inboxPeekNotice(count))
}

async function cmdInbox(opts: {
  limit?: number
  json?: boolean
  peek?: boolean
  consume?: boolean
  jsonToFile?: string
}): Promise<void> {
  // 30793: inspection is safe by default; owning reads opt into consumption.
  // Peek always wins; one intent controls the RPC and every output/file path.
  // 37516 keeps that default and makes the non-read say so (see the notice).
  const consume = inboxReadConsumes(opts)
  const idToken = readIdentityTokenFromEnvironment(process.env)
  if (idToken === null) {
    throw new Error(
      `${HAB_ID_TOKEN_ENV} is missing; tribe inbox reads a managed launch's own mailbox. From a hand session, read ` +
        "with --session <name> (tribe inbox-status --session <name>) or send with --anonymous",
    )
  }
  // 30270 — the daemon consumes the mailbox before this process can write a
  // byte, so a missing directory used to destroy the very rows the file was
  // meant to keep. Refuse first: nothing is consumed and the cursor never moves.
  if (opts.jsonToFile !== undefined && consume) {
    const problem = await jsonDestinationProblem(opts.jsonToFile)
    if (problem !== null) {
      throw new Error(
        `tribe inbox: refusing to consume the mailbox: cannot write JSON to ${opts.jsonToFile}: ${problem}.\n` +
          "  Nothing was consumed and the cursor is unchanged.\n" +
          "  Re-run with a writable path, or read without consuming with: tribe inbox --peek\n" +
          `  Rows already consumed by an earlier read can be recovered from the journal with: ${JSON_TO_FILE_RECOVERY}`,
      )
    }
  }
  const raw = await callDaemon("cli_self_inbox_v1", { idToken, limit: opts.limit ?? 50, peek: !consume })
  const result = mcpJsonContent(raw) as SelfInboxResult
  const consumeNotice = consume ? inboxConsumeNotice(result.attention?.pending_balls_summary) : undefined
  if (opts.jsonToFile !== undefined) {
    // 28909 — the rows a mailbox read produced: the actionable directs plus the
    // chronological events window (the same rows the human view prints).
    const rows = (result.attention?.actionable_unread?.length ?? 0) + (result.events?.length ?? 0)
    const written = await writeJsonToFile(result, opts.jsonToFile, {
      verb: "inbox",
      rows,
      cursor: result.cursor ?? null,
      ...(!consume
        ? {}
        : { recovery: `the mailbox read was consumed; recover those rows with: ${JSON_TO_FILE_RECOVERY}` }),
    })
    // Explicit consumption carries the same warning in file and stdout modes
    // (on stderr; file mode keeps stdout to the single summary line).
    if (written && consumeNotice !== undefined) {
      console.error(consumeNotice)
    } else if (written) {
      warnPeekNotAcknowledged(result)
    }
    return
  }
  if (opts.json) {
    if (consumeNotice !== undefined) {
      console.error(consumeNotice)
    } else {
      warnPeekNotAcknowledged(result)
    }
    await writeJsonStdout(result)
    return
  }
  const actionable = result.attention?.actionable_unread ?? []
  const actionableIds = new Set(actionable.map((event) => event.id).filter((id): id is string => id !== undefined))
  const pruned = result.attention?.pruned
  if (pruned !== undefined) {
    // 21757 — loud by design: this seat was dormant past the retention live
    // window and lost attention rows to archival. They are not gone: the
    // archive is fetchable by id or history.
    console.log(
      `PRUNED: ${pruned.count ?? "?"} unread actionable row(s) addressed to you were archived before ${pruned.before ?? "?"} while this seat was dormant (recorded ${pruned.recorded_at ?? "?"}). ` +
        `They no longer appear in attention. Recover with: tribe log --json (history) or the MCP fetch with:<peer>. ${consume ? "This notice was acknowledged by the consuming read." : "Inspection leaves this notice unacknowledged."}`,
    )
  }
  for (const event of actionable) printSelfInboxEvent(event)
  for (const event of result.events ?? []) {
    if (event.id !== undefined && actionableIds.has(event.id)) continue
    printSelfInboxEvent(event)
  }
  const pending = result.attention?.pending_balls ?? []
  for (const ball of pending) {
    console.log(formatPendingBallLine(ball))
    console.log(ball.summary ?? "")
  }
  const pendingTotal = result.attention?.pending_balls_summary?.total ?? pending.length
  for (const ball of result.attention?.sent_offline_balls ?? []) {
    const custody =
      ball.owner_transport_live === null
        ? "liveness not measured (no transport source wired)"
        : `offline since ${ball.owner_transport_offline_since ?? "unknown (no current departure fact)"}`
    console.log(
      `sent request ${ball.request_id} to ${ball.recipient}: ${custody}; deadline ${ball.expires_at ?? "none"}; original obligation remains open.`,
    )
  }
  const sentSummary = result.attention?.sent_offline_balls_summary
  if (sentSummary?.truncated) {
    console.log(
      `${sentSummary.total} sent offline obligations total; preview truncated. Run tribe pending --all --json and filter sender to inspect the complete custody set.`,
    )
  }

  if (consumeNotice === undefined) {
    console.log(
      `inbox (PEEK): ${actionable.length} actionable unread; ${pendingTotal} pending ball(s); cursor ${result.cursor ?? 0}.`,
    )
    warnPeekNotAcknowledged(result)
  } else {
    console.log(
      `[CONSUMED] inbox: ${actionable.length} actionable unread; ${pendingTotal} pending ball(s); cursor ${result.cursor ?? 0}.`,
    )
    if (actionable.length > 0) {
      console.log(
        `Acknowledged actionables: ${actionable.map((event) => `${event.id ?? "(id unavailable)"} ${event.type ?? "(type unavailable)"} from ${event.from ?? "(sender unavailable)"}`).join("; ")}.`,
      )
    }
    console.log(`\n${consumeNotice}`)
  }
}

interface InboxDrainFailureProjection {
  code: number | string | null
  kind: string
  message: string
  reason: string
  stallSample?: unknown
}

function projectInboxDrainFailure(error: unknown): InboxDrainFailureProjection {
  const failure =
    error instanceof Error ? (error as Error & { code?: unknown; data?: unknown; stallSample?: unknown }) : undefined
  const data =
    typeof failure?.data === "object" && failure.data !== null ? (failure.data as Record<string, unknown>) : undefined
  const timedOut = failure?.name === "DaemonCallTimeoutError" || failure?.code === "TRIBE_DAEMON_CALL_TIMEOUT"
  return {
    code: typeof failure?.code === "number" || typeof failure?.code === "string" ? failure.code : null,
    // An older daemon can return -32003 without saying whether it evaluated a
    // credential. That evidence is indeterminate, never proof of rejection.
    kind: timedOut ? "timeout" : typeof data?.kind === "string" ? data.kind : "could-not-evaluate",
    message: failure?.message ?? String(error),
    reason: timedOut
      ? "daemon-call-timeout"
      : typeof data?.reason === "string"
        ? data.reason
        : "unclassified-authority-failure",
    ...(timedOut && failure?.stallSample !== undefined ? { stallSample: failure.stallSample } : {}),
  }
}

export function renderInboxDrainFailure(error: unknown, json: boolean): void {
  const failure = projectInboxDrainFailure(error)
  if (json) {
    console.error(JSON.stringify({ error: failure }))
    return
  }
  console.error(
    `tribe inbox-drain: ${failure.kind} — ${failure.message} (reason=${failure.reason}); recover already-consumed rows with: ${JSON_TO_FILE_RECOVERY}`,
  )
}

/** Machine-readable failure for `tribe inbox --json`. Stdout must not be empty: an empty document reads as an empty inbox (#27089). */
async function writeInboxJsonFailure(error: unknown): Promise<void> {
  await writeJsonStdout({ error: projectInboxDrainFailure(error) })
}

function totalWaited(
  result: InboxWaitChunkResult,
  startedAt: number,
  now: () => number,
  effectiveTimeoutMs: number,
): InboxWaitResult {
  const publicResult = { ...result }
  delete publicResult.baseline_seq
  return {
    ...publicResult,
    waited_ms: Math.max(result.waited_ms, Math.max(0, now() - startedAt)),
    effective_timeout_ms: effectiveTimeoutMs,
  }
}

function logicalTimeoutInboxWaitResult(
  latest: InboxWaitResult | undefined,
  lastRetryableError: unknown,
  startedAt: number,
  now: () => number,
  effectiveTimeoutMs: number,
): InboxWaitResult {
  // A successful earlier chunk is stale while a later transport gap is unresolved.
  if (lastRetryableError !== undefined) throw lastRetryableError
  if (latest === undefined) {
    throw new Error("Inbox wait ended without an authoritative daemon result")
  }
  if (latest.aborted) {
    return totalWaited(latest, startedAt, now, effectiveTimeoutMs)
  }
  return totalWaited(
    {
      ...latest,
      status: "timeout",
      timed_out: true,
    },
    startedAt,
    now,
    effectiveTimeoutMs,
  )
}

/** 30526: the CLI's whole wait honours the requested time. Each daemon call stays bounded (`maxChunkMs`,
 *  and the daemon's own per-call cap, MAX_INBOX_WAIT_TIMEOUT_MS), so capping the deadline here only cut
 *  the caller's wait silently. A non-finite or negative request is a caller bug: refuse it, never wait
 *  a default or nothing instead. */
function requireWholeWaitMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(
      `inbox wait timeout must be a finite, non-negative number of milliseconds (got ${String(timeoutMs)})`,
    )
  }
  return timeoutMs
}

export async function waitForInboxWithReconnect(opts: {
  session?: string
  timeoutMs: number
  call: InboxWaitCall
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  maxChunkMs?: number
  retryDelayMs?: number
  unavailableGraceMs?: number
  readinessBudgetMs?: number
  wakeOnCorrelatedReply?: boolean
}): Promise<InboxWaitResult> {
  // The deadline is measured on ONE monotonic clock, the same one the boundary
  // controller uses; never Date.now (27397 / #27416 addition 2).
  const now = opts.now ?? (() => performance.now())
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }))
  const maxChunkMs = opts.maxChunkMs ?? INBOX_WAIT_CHUNK_MS
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? INBOX_WAIT_RETRY_DELAY_MS)
  const unavailableGraceMs = opts.unavailableGraceMs ?? INBOX_WAIT_UNAVAILABLE_GRACE_MS
  const controls = {
    timeoutMs: requireWholeWaitMs(opts.timeoutMs),
    wakeOnCorrelatedReply: opts.wakeOnCorrelatedReply === true,
  }
  const startedAt = now()
  const deadline = startedAt + controls.timeoutMs
  const gap = new InboxWaitGapController({
    deadlineMs: deadline,
    monotonicNow: now,
    backoff: { kind: "exponential", initialMs: retryDelayMs, capMs: INBOX_WAIT_MAX_RETRY_DELAY_MS },
    unavailableGraceMs,
    readinessBudgetMs: opts.readinessBudgetMs,
  })
  let latestResult: InboxWaitResult | undefined
  let lastRetryableError: unknown
  let afterSeq: number | undefined

  while (true) {
    const gate = gap.beforeCall()
    if (!gate.proceed) {
      if (opts.readinessBudgetMs !== undefined && lastRetryableError !== undefined) {
        throw formatInboxWaitReadinessFailure(
          inboxWaitErrorKind(lastRetryableError) === "daemon-unavailable" ? "connect" : "cli_inbox_wait",
          gap.readiness,
          resolveSocketPath(),
          lastRetryableError,
        )
      }
      return logicalTimeoutInboxWaitResult(latestResult, lastRetryableError, startedAt, now, controls.timeoutMs)
    }

    try {
      const result = await opts.call({
        session: opts.session,
        timeoutMs: Math.min(maxChunkMs, gate.remainingMs),
        wakeOnCorrelatedReply: controls.wakeOnCorrelatedReply,
        ...(afterSeq === undefined ? {} : { afterSeq }),
        ...(opts.readinessBudgetMs === undefined
          ? {}
          : {
              readiness: {
                controller: gap,
                lastError: lastRetryableError,
                rememberBaseline: (sequence: number) => {
                  afterSeq = sequence
                },
              },
            }),
      })
      if (Number.isSafeInteger(result.baseline_seq) && Number(result.baseline_seq) >= 0) {
        afterSeq = Number(result.baseline_seq)
      }
      if (result.reconnect === true && opts.readinessBudgetMs !== undefined) {
        throw new Error("connection closed: daemon requested inbox-wait reconnect")
      }
      gap.afterSuccess()
      latestResult = result
      lastRetryableError = undefined
      if (result.reconnect === true) continue
      if (result.aborted) {
        return totalWaited(result, startedAt, now, controls.timeoutMs)
      }
      if (!result.timed_out) {
        return totalWaited(result, startedAt, now, controls.timeoutMs)
      }
      if (now() >= deadline) {
        return logicalTimeoutInboxWaitResult(result, lastRetryableError, startedAt, now, controls.timeoutMs)
      }
      continue
    } catch (err) {
      // The readiness allowance is the lesser of its own budget and the logical wait. When the budget
      // still has room and the daemon already answered, the allowance ran out because the logical
      // deadline passed between the gate and a transport phase: that is this wait's timeout, not a
      // readiness failure. A spent readiness budget, or no answer yet, still fails loud below.
      const span = gap.readiness
      if (
        (err as { code?: unknown }).code === INBOX_WAIT_READINESS_TIMEOUT &&
        latestResult !== undefined &&
        lastRetryableError === undefined &&
        now() >= deadline &&
        span !== null &&
        span.elapsedMs < span.budgetMs
      ) {
        return logicalTimeoutInboxWaitResult(latestResult, lastRetryableError, startedAt, now, controls.timeoutMs)
      }
      // The boundary controller classifies once and throws a non-retryable
      // error unchanged; it owns the backoff, the absence grace and the bounds.
      const action = gap.afterError(err)
      lastRetryableError = err
      if (action.action === "terminal") {
        // The CLI fails loud on the absent-daemon grace and readiness exhaustion, and otherwise
        // collapses the deadline into a logical timeout only when no transport gap remains.
        if (action.reason === "unavailable-grace") throw err
        if (
          opts.readinessBudgetMs !== undefined &&
          (action.reason === "readiness-budget" || action.reason === "deadline")
        ) {
          throw formatInboxWaitReadinessFailure(
            action.kind === "daemon-unavailable" ? "connect" : "cli_inbox_wait",
            gap.readiness,
            resolveSocketPath(),
            err,
          )
        }
        return logicalTimeoutInboxWaitResult(latestResult, lastRetryableError, startedAt, now, controls.timeoutMs)
      }
      if (action.ms > 0) await sleep(action.ms)
    }
  }
}

function formatInboxWaitReadinessFailure(
  phase: string,
  span: { elapsedMs: number; budgetMs: number } | null | undefined,
  socketPath: string,
  cause: unknown,
): Error {
  const detail = (cause instanceof Error ? cause.message : String(cause)).replace(/\s+/g, " ")
  return Object.assign(
    new Error(
      `inbox wait readiness failed: phase=${phase}, elapsed=${Math.round(span?.elapsedMs ?? 0)}ms, ` +
        `socket=${socketPath}, cause=${detail}, budget=${span?.budgetMs ?? 0}ms (Wire did not come back)`,
      { cause },
    ),
    { code: INBOX_WAIT_READINESS_TIMEOUT },
  )
}

async function callInboxWaitChunk(
  method: string,
  target: Record<string, unknown>,
  timeoutMs: number,
  wakeOnCorrelatedReply: boolean,
  afterSeq?: number,
  readiness?: Parameters<InboxWaitCall>[0]["readiness"],
  clock?: WireCliClock,
): Promise<InboxWaitChunkResult> {
  const socketPath = resolveSocketPath()
  const callTimeoutMs = deriveInboxWaitCallTimeoutMs(timeoutMs)
  const gap = readiness?.controller
  gap?.beginReadiness()
  let phase = "connect"
  let client: DaemonClient | undefined
  const readinessFailure = (cause: unknown): Error =>
    formatInboxWaitReadinessFailure(phase, gap?.readiness, socketPath, cause)
  const remainingReadinessMs = (): number => {
    const span = gap?.readiness
    if (span === null || span === undefined) return callTimeoutMs
    if (span.remainingMs <= 0) {
      throw readinessFailure(
        readiness?.lastError ?? new Error("remaining readiness or logical wait allowance exhausted"),
      )
    }
    return Math.ceil(span.remainingMs)
  }
  try {
    const connectBudgetMs = remainingReadinessMs()
    const connectedClient = await connectToDaemon(socketPath, {
      callTimeoutMs: connectBudgetMs,
      ...(gap === undefined ? {} : { connectRetryWindowMs: connectBudgetMs }),
      ...(clock === undefined ? {} : { connectNowMs: clock.now, connectSleepMs: clock.sleep }),
    })
    client = connectedClient
    phase = "cli_protocol"
    await assertInboxWaitProtocol(
      connectedClient,
      gap === undefined ? deriveInboxWaitCallTimeoutMs(0) : remainingReadinessMs(),
    )
    const waitChunk = async (
      waitMs: number,
      baseline: number | undefined,
      rpcTimeoutMs: number,
    ): Promise<InboxWaitChunkResult> => {
      const raw = await connectedClient.call(
        method,
        {
          ...target,
          timeout_ms: waitMs,
          ...(wakeOnCorrelatedReply ? { wake_on_correlated_reply: true } : {}),
          ...(baseline === undefined ? {} : { after_seq: baseline }),
        },
        { timeoutMs: rpcTimeoutMs },
      )
      const parsed = parseInboxWaitResult(raw)
      const baselineSeq = (raw as { baseline_seq?: unknown }).baseline_seq
      if (!Number.isSafeInteger(baselineSeq) || Number(baselineSeq) < 0) {
        throw new Error("Inbox-wait daemon omitted the private reconnect baseline")
      }
      readiness?.rememberBaseline(Number(baselineSeq))
      return { ...parsed, baseline_seq: Number(baselineSeq) }
    }
    if (gap !== undefined) {
      phase = `${method} readiness probe`
      const probe = await waitChunk(0, afterSeq, remainingReadinessMs())
      // A shutdown reply is not readiness. The existing retry owner handles it without renewing the span.
      if (probe.reconnect || probe.aborted || !probe.timed_out) return probe
      gap.afterSuccess()
      afterSeq = probe.baseline_seq
      const gate = gap.beforeCall()
      if (!gate.proceed) return probe
      timeoutMs = Math.min(timeoutMs, gate.remainingMs)
    }
    phase = method
    return await waitChunk(timeoutMs, afterSeq, deriveInboxWaitCallTimeoutMs(timeoutMs))
  } catch (err) {
    if ((err as { code?: unknown }).code === -32601 && method.endsWith("_by_launch_v1")) {
      throw new Error(STALE_MANAGED_INBOX_DAEMON_ERROR)
    }
    if (gap?.readiness?.remainingMs === 0 && isRetryableInboxWaitError(err)) throw readinessFailure(err)
    throw err
  } finally {
    client?.close()
  }
}

/** The human line a terminal timeout prints.
 *
 *  29535 (@cto ruling): the terminal status and exit code stay exactly as they
 *  were — no wake fired, and scripts switch on both, with `timed_out` beside
 *  `unread_count` in the JSON. What must change is this line, which said "no
 *  unanswered actionables" while the payload beside it carried unread rows
 *  that simply do not wake this wait. Attention is wider than waking by design
 *  (27735), so a timeout with rows in hand has to name them. */
export function formatInboxWaitTimeoutLine(result: InboxWaitResult, timeoutMs: number): string {
  if (result.unread_count > 0) {
    const n = result.unread_count
    return (
      `${result.session}: timed out after ${Math.round(result.waited_ms / 1000)}s (exit 64: wait window expired normally); ${n} unread attention ` +
      `item${n === 1 ? "" : "s"} that do${n === 1 ? "es" : ""} not wake this wait ` +
      `(oldest ${result.oldest_unread_age_min}min) — read ${n === 1 ? "it" : "them"} with \`tribe inbox\`.`
    )
  }
  return `${result.session}: no unanswered actionables within ${Math.round(timeoutMs / 1000)}s (exit 64: wait window expired normally).`
}

const INBOX_WAIT_STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const
type InboxWaitStopSignal = (typeof INBOX_WAIT_STOP_SIGNALS)[number]

/** One-line diagnostic emitted synchronously when a signal interrupts `tribe inbox-wait` (#44058). */
export function formatInboxWaitSignalLine(opts: {
  verb: string
  signal: InboxWaitStopSignal
  waitedMs: number
  exitCode: number
  session?: string
}): string {
  const who = opts.session ?? `tribe ${opts.verb}`
  const waited = Math.max(0, Math.round(opts.waitedMs))
  return `${who}: interrupted by ${opts.signal} after ${(waited / 1000).toFixed(1)}s (${waited}ms) (exit ${opts.exitCode}).`
}

async function cmdInboxWait(opts: {
  session?: string
  timeoutMs?: number
  wakeOnCorrelatedReply?: boolean
  json?: boolean
  verb?: string
  clock?: WireCliClock
}): Promise<void> {
  const verb = opts.verb ?? "inbox-wait"
  const startedAt = performance.now()
  let signalHandled = false
  const signalListeners = new Map<InboxWaitStopSignal, () => void>()
  const cleanupSignals = (): void => {
    for (const [sig, listener] of signalListeners) {
      process.off(sig, listener)
    }
    signalListeners.clear()
  }
  for (const sig of INBOX_WAIT_STOP_SIGNALS) {
    const listener = (): void => {
      if (signalHandled) return
      signalHandled = true
      cleanupSignals()
      const exitCode = 128 + osConstants.signals[sig]
      const line = formatInboxWaitSignalLine({
        verb,
        signal: sig,
        waitedMs: performance.now() - startedAt,
        exitCode,
        session: opts.session,
      })
      try {
        writeSync(2, `${line}\n`)
      } catch {
        // silent-fallback-allow: stderr fd may already be closed (EPIPE/EBADF) when re-raising the fatal signal
      }
      process.kill(process.pid, sig)
    }
    signalListeners.set(sig, listener)
    process.once(sig, listener)
  }

  // The whole requested time, not the per-call cap (30526); waitForInboxWithReconnect refuses a bad value.
  const controls = {
    timeoutMs: opts.timeoutMs ?? DEFAULT_INBOX_WAIT_TIMEOUT_MS,
    wakeOnCorrelatedReply: opts.wakeOnCorrelatedReply === true,
  }
  try {
    const target = cliInboxTargetParams(verb, opts.session)
    let result: InboxWaitResult
    try {
      result = await waitForInboxWithReconnect({
        session: opts.session,
        timeoutMs: controls.timeoutMs,
        wakeOnCorrelatedReply: controls.wakeOnCorrelatedReply,
        readinessBudgetMs: DEFAULT_INBOX_WAIT_READINESS_MS,
        ...(opts.clock === undefined ? {} : { now: opts.clock.now, sleep: opts.clock.sleep }),
        call: ({ timeoutMs: chunkTimeoutMs, wakeOnCorrelatedReply, afterSeq, readiness }) =>
          callInboxWaitChunk(
            cliInboxMethod("wait", opts.session),
            target,
            chunkTimeoutMs,
            wakeOnCorrelatedReply,
            afterSeq,
            readiness,
            opts.clock,
          ),
      })
    } catch (err) {
      if ((err as { code?: unknown }).code === INBOX_WAIT_READINESS_TIMEOUT) {
        console.error((err as Error).message)
        process.exitCode = 1
        return
      }
      if ((err as { code?: unknown }).code !== INBOX_WAIT_PROTOCOL_MISMATCH) throw err
      console.error(`tribe ${verb}: ${(err as Error).message}`)
      process.exitCode = 1
      return
    }
    if (opts.json) {
      await writeJsonStdout(result)
      return
    }
    if (result.aborted) {
      console.log(`${result.session}: inbox wait aborted.`)
      return
    }
    if (result.timed_out) {
      console.log(formatInboxWaitTimeoutLine(result, controls.timeoutMs))
      process.exitCode = 64
      return
    }
    if (result.unread_count === 0) {
      console.log(`${result.session}: actionable inbox attention is available.`)
      return
    }
    const n = result.unread_count
    console.log(
      `${result.session}: ${n} unanswered actionable item${n === 1 ? "" : "s"}, ` +
        `oldest ${result.oldest_unread_age_min}min ago (waited ${Math.round(result.waited_ms / 1000)}s).`,
    )
  } finally {
    cleanupSignals()
  }
}

export type RepairCliOptions = {
  session?: string
  inboxCursor?: string
  reapStaleTransports?: boolean
  dryRun?: boolean
  json?: boolean
}

export function resolveRepairOptions(
  opts: RepairCliOptions,
):
  | { params: { session: string; inbox_cursor: string; reap_stale_transports?: never } }
  | { params: { reap_stale_transports: true; dry_run?: boolean; session?: never; inbox_cursor?: never } }
  | { error: string } {
  if (opts.inboxCursor !== undefined && opts.reapStaleTransports === true) {
    return { error: "--inbox-cursor and --reap-stale-transports are mutually exclusive" }
  }
  if (opts.dryRun === true && opts.reapStaleTransports !== true) {
    return { error: "--dry-run previews --reap-stale-transports and does nothing on its own" }
  }
  if (opts.reapStaleTransports === true) {
    return opts.dryRun === true
      ? { params: { reap_stale_transports: true, dry_run: true } }
      : { params: { reap_stale_transports: true } }
  }

  const inboxCursor = opts.inboxCursor ?? "tail"
  const allowedInboxCursors = cliOption(REPAIR_CLI, "inbox-cursor").enum ?? []
  if (!allowedInboxCursors.includes(inboxCursor)) {
    return { error: `bad --inbox-cursor '${inboxCursor}' (expected ${allowedInboxCursors.join("|")})` }
  }
  return { params: { session: opts.session ?? "@chief", inbox_cursor: inboxCursor } }
}

async function cmdRepair(opts: RepairCliOptions): Promise<void> {
  const resolved = resolveRepairOptions(opts)
  if ("error" in resolved) {
    console.error(`tribe repair: ${resolved.error}`)
    process.exit(2)
  }

  const result = mcpJsonContent(await callDaemon("tribe.repair", resolved.params)) as {
    error?: string
    repaired?: boolean
    session?: string
    repair?: string
    cursor_before?: number
    cursor_after?: number
    tail?: number
    mailbox_cursor_before?: number
    mailbox_cursor_after?: number
    mailbox_reconcile_reason?: string
    examined?: number
    reaped?: number
    reason_counts?: Record<string, number>
    dry_run?: boolean
    would_reap_sessions?: Array<{ member_id: string; name: string }>
  }

  if (opts.json) {
    await writeJsonStdout(result)
    return
  }
  if (result.error) {
    console.error(`tribe repair: ${result.error}`)
    process.exit(1)
  }

  if (result.repair === "reap_stale_transports") {
    const reasons = Object.entries(result.reason_counts ?? {})
      .map(([reason, count]) => `${reason}=${count}`)
      .join(" ")
    if (result.dry_run === true) {
      const names = (result.would_reap_sessions ?? []).map((row) => row.name)
      console.log(
        `DRY RUN — nothing deleted. Would reap ${names.length}/${result.examined ?? 0} stale transport rows` +
          `${reasons ? ` (${reasons})` : ""}: ${names.length === 0 ? "(none)" : names.join(", ")}.`,
      )
      return
    }
    console.log(
      `Reaped ${result.reaped ?? 0}/${result.examined ?? 0} stale transport rows${reasons ? ` (${reasons})` : ""}.`,
    )
    return
  }

  const verb = result.repaired === true ? "Repaired" : "Checked"
  console.log(
    `${verb} ${result.session ?? opts.session ?? "@chief"}: inbox cursor ` +
      `${result.cursor_before ?? "?"} -> ${result.cursor_after ?? "?"} (tail ${result.tail ?? "?"}); ` +
      `mailbox cursor ${result.mailbox_cursor_before ?? "?"} -> ${result.mailbox_cursor_after ?? "?"}` +
      `${result.mailbox_reconcile_reason ? ` — ${result.mailbox_reconcile_reason}` : ""}.`,
  )
}

async function cmdRestart(opts: { reason?: string; json?: boolean }): Promise<void> {
  const params: Record<string, unknown> = opts.reason ? { reason: opts.reason } : {}
  const result = mcpJsonContent(await callDaemon("tribe.restart", params)) as RestartResult

  if (opts.json) {
    await writeJsonStdout(result)
    return
  }
  if (result.error) {
    console.error(`tribe restart: ${result.error}`)
    process.exit(1)
  }

  console.log(formatRestartResult(result))
}

/**
 * `tribe stop` — clean daemon shutdown via RPC `tribe.stop` (drain, close
 * socket, exit 0; no SIGHUP/lifecycle-owner successor). Guarded twice, same
 * rule: this CLI refuses locally without --force outside the hab supervisor
 * context, and the daemon independently refuses the RPC without `force: true`
 * so a raw socket caller cannot stop the rail casually either.
 *
 * The connect does NOT take the 28674 restart-retry window (connectRetryWindowMs 0, the same PROBE classification as
 * cmdHealth, for a different reason): stop's answer on an absent socket is a PRESENCE decision — "nothing to stop",
 * exit 1 — and hab's supervisor calls it, so waiting ~6 s to describe a socket that was never there is not a bridge
 * across a restart but a delay on the one verb whose whole job is to report presence.
 */
async function cmdStop(opts: { force?: boolean; reason?: string; json?: boolean }): Promise<void> {
  if (!opts.force && !isHabSupervisorContext({ [HAB_SERVICE_NAME_ENV]: process.env[HAB_SERVICE_NAME_ENV] })) {
    console.error(STOP_REFUSAL_MESSAGE)
    process.exit(2)
  }
  const params: Record<string, unknown> = { force: true, ...(opts.reason ? { reason: opts.reason } : {}) }
  const result = mcpJsonContent(
    await callDaemon("tribe.stop", params, "exit", { connectRetryWindowMs: 0 }),
  ) as StopResult

  if (opts.json) {
    await writeJsonStdout(result)
    return
  }
  if (result.error) {
    console.error(`tribe stop: ${result.error}`)
    process.exit(1)
  }

  console.log(formatStopResult(result))
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Register the CLI's read and inspect verbs. */
export function registerReadCommands(
  program: Command,
  doctorSections?: () => Promise<readonly DoctorSection[]>,
  clock?: WireCliClock,
): void {
  program
    .command("status")
    .description("Show active sessions with uptime and last-seen")
    .action(() => void cmdStatus())

  program
    .command("sessions")
    .description("List sessions")
    .option("-a, --all", "Include historical (disconnected) sessions")
    .action((opts: { all?: boolean }) => void cmdSessions(!!opts.all))

  const membersAll = cliOption(MEMBERS_CLI, "all")
  const membersJson = cliOption(MEMBERS_CLI, "json")
  program
    .command(MEMBERS_CLI.name)
    .description(MEMBERS_CLI.description)
    .option(membersAll.flags, membersAll.description)
    .option(membersJson.flags, membersJson.description)
    .action((opts: { all?: boolean }) => cmdMembers(!!opts.all))

  const fetchIds = cliOption(FETCH_CLI, "ids")
  const fetchTopics = cliOption(FETCH_CLI, "topics")
  const fetchSince = cliOption(FETCH_CLI, "since")
  const fetchBefore = cliOption(FETCH_CLI, "before")
  const fetchWith = cliOption(FETCH_CLI, "with")
  const fetchFrom = cliOption(FETCH_CLI, "from")
  const fetchTo = cliOption(FETCH_CLI, "to")
  const fetchLimit = cliOption(FETCH_CLI, "limit")
  const fetchJson = cliOption(FETCH_CLI, "json")
  program
    .command(FETCH_CLI.name)
    .description(FETCH_CLI.description)
    .addHelpText(
      "after",
      "\nHistory pages:\n" +
        "  Start small: fetch --from @alice --limit 10 --json\n" +
        "  has_more reports another eligible row; next supplies --before or --since.\n" +
        "  Retain original selectors and the opposite bound. cursor is not a page key.\n" +
        "  Missing metadata from an older daemon means unknown, even below --limit.\n" +
        "  For large bodies: fetch --from @alice --limit 10 --json-to-file history.json\n" +
        "  Paging measures rows, not downstream output clipping; the file preserves the full payload.\n" +
        "  IDs mark returned direct and attention-broadcast rows read without moving your cursor;\n" +
        "  history queries (--from/--with/--since/--before/--topics) do not acknowledge your inbox. Before a new wait,\n" +
        "  read your mailbox with inbox --consume --json (or default MCP fetch, receipt on).\n",
    )
    .option(fetchIds.flags, fetchIds.description)
    .option(fetchTopics.flags, fetchTopics.description)
    .option(fetchSince.flags, fetchSince.description)
    .option(fetchBefore.flags, fetchBefore.description)
    .option(fetchWith.flags, fetchWith.description)
    .option(fetchFrom.flags, fetchFrom.description)
    .option(fetchTo.flags, fetchTo.description)
    .option(fetchLimit.flags, fetchLimit.description, int)
    .option(fetchJson.flags, fetchJson.description)
    .option(JSON_TO_FILE_FLAG, JSON_TO_FILE_DESCRIPTION)
    .action(
      async (opts: {
        ids?: string
        topics?: string
        since?: string
        before?: string
        with?: string
        from?: string
        to?: string
        limit?: number
        json?: boolean
        jsonToFile?: string
      }) => cmdFetch(opts),
    )

  const pendingOwner = cliOption(PENDING_CLI, "owner")
  const pendingAll = cliOption(PENDING_CLI, "all")
  const pendingJson = cliOption(PENDING_CLI, "json")
  const pendingExpired = cliOption(PENDING_CLI, "expired")
  const pendingOwed = cliOption(PENDING_CLI, "owed")
  const pendingStale = cliOption(PENDING_CLI, "stale")
  const pendingClose = cliOption(PENDING_CLI, "close")
  const pendingClaim = cliOption(PENDING_CLI, "claim")
  const pendingUnclaim = cliOption(PENDING_CLI, "unclaim")
  const pendingEvidence = cliOption(PENDING_CLI, "evidence")
  program
    .command(PENDING_CLI.name)
    .description(PENDING_CLI.description)
    // 27235: a documented exit-code contract. Every non-zero path above prints its cause first; this
    // footer is what a caller reads before deciding whether non-zero means "failure" or "finding".
    .addHelpText(
      "after",
      "\nExit codes:\n" +
        "  0  a typed snapshot was produced, including an empty one\n" +
        "  2  the daemon refused or returned an unusable snapshot; the reason is on stderr\n" +
        "  1  the JSON payload could not be written\n",
    )
    .option(pendingAll.flags, pendingAll.description)
    .option(pendingJson.flags, pendingJson.description)
    .option(pendingExpired.flags, pendingExpired.description)
    .option(pendingOwed.flags, pendingOwed.description)
    .option(pendingOwner.flags, pendingOwner.description)
    .option(pendingStale.flags, pendingStale.description)
    .option(pendingClose.flags, pendingClose.description)
    .option(pendingClaim.flags, pendingClaim.description)
    .option(pendingUnclaim.flags, pendingUnclaim.description)
    .option(pendingEvidence.flags, pendingEvidence.description)
    .option(JSON_TO_FILE_FLAG, JSON_TO_FILE_DESCRIPTION)
    .action(
      async (opts: {
        all?: boolean
        expired?: boolean
        owed?: boolean
        json?: boolean
        owner?: string
        stale?: string
        close?: string
        evidence?: string
        jsonToFile?: string
        claim?: string
        unclaim?: string
      }) => {
        if (
          opts.evidence !== undefined &&
          (!opts.close || opts.all || opts.expired || opts.owed || opts.stale !== undefined)
        ) {
          console.error(
            "tribe pending: --evidence requires one incident --close; read operations do not accept evidence",
          )
          process.exitCode = 2
          return
        }
        const stale = opts.stale ? parseStaleMs(opts.stale) : undefined
        if (opts.stale && stale === undefined) {
          console.error(`tribe pending: bad --stale '${opts.stale}' (expected NNs|NNm|NNh)`)
          process.exit(2)
        }
        if (opts.close && pendingClose.requires?.includes("owner") && !opts.owner) {
          console.error(
            "tribe pending: --close requires --owner because one-shot CLI callers are not a registered session",
          )
          process.exit(2)
        }
        if (opts.all && opts.owner) {
          console.error("tribe pending: --all and --owner are mutually exclusive")
          process.exit(2)
        }
        if (opts.all && opts.close) {
          console.error("tribe pending: --all is read-only; --close requires --owner")
          process.exit(2)
        }
        if (opts.expired && opts.close) {
          console.error("tribe pending: --expired is read-only; --close is not allowed")
          process.exit(2)
        }
        // `--owed` without `--expired` is deliberately NOT re-validated here: the
        // daemon already owns that rule and refuses loudly, and the refusal now
        // reaches the user (see cmdPending). Duplicating it would be a second
        // authority for one invariant, free to drift from the first.
        await cmdPending(
          opts.owner,
          !!opts.all,
          !!opts.expired,
          !!opts.owed,
          !!opts.json,
          stale,
          opts.close,
          opts.evidence,
          opts.jsonToFile,
          opts.claim,
          opts.unclaim,
        )
      },
    )

  program
    .command("log")
    .description("Show recent messages, or one message by id")
    .option("-n, --limit <n>", "Number of messages", int, 20)
    .option(
      "-a, --all",
      "Return every message in the selected correlation-prefix scope (needs --ref-prefix or --reply-prefix)",
    )
    .option("-f, --follow", "Follow live — stream new messages")
    .option("--json", "Print one machine-readable JSON snapshot")
    .option("--ref-prefix <prefix>", "Only messages whose durable ref starts with this literal prefix")
    .option("--reply-prefix <prefix>", "Also include messages whose tracked reply id starts with this literal prefix")
    .option(
      "--id <ids>",
      "Print message(s) by full id or unique 8+ character prefix, full body (same snapshot read as `tribe fetch --ids`; never moves the mailbox cursor)",
    )
    .action(
      async (opts: {
        limit?: number
        all?: boolean
        follow?: boolean
        json?: boolean
        refPrefix?: string
        replyPrefix?: string
        id?: string
      }) => cmdLog(opts.limit ?? 20, !!opts.all, !!opts.follow, !!opts.json, opts.refPrefix, opts.replyPrefix, opts.id),
    )

  program
    .command("health")
    .description("Run health diagnostics")
    .option("--json", "Emit the service probe JSON, or diagnostic body JSON with --full")
    .option("--full", "Capture full diagnostics (the default human view); combine with --json for machine output")
    .option(
      "--fresh",
      "Recompute cadence's journal-only half and the fleet-wide unread count instead of serving the in-process memo (at most 60 s old)",
    )
    .action((opts: { json?: boolean; full?: boolean; fresh?: boolean }) => cmdHealth(opts))

  program
    .command("doctor")
    .description("Check coordination integrity and contributed diagnostics")
    .option("--fix", "Print the operator-gated remedy for a stale daemon (does not auto-restart)")
    .option("--json", "Emit machine-readable JSON")
    .addHelpText("after", "\nExit codes: 0 OK; 3 WARNING only; 1 FAIL (critical); 2 UNKNOWN (takes precedence).\n")
    .action((opts: { fix?: boolean; json?: boolean }) => cmdDoctor(opts, doctorSections))

  program
    .command("inbox")
    .description("Inspect this managed session's canonical mailbox; take and acknowledge it with --consume")
    .option("--limit <n>", "Maximum events to return (max 500)", int, 50)
    .option("--json", "Emit the canonical machine-readable attention projection")
    .option("--peek", "Inspect without consuming: rows stay actionable and this read does not count as your read")
    .option("--consume", "Read and acknowledge the inbox; --peek takes precedence")
    .option(JSON_TO_FILE_FLAG, JSON_TO_FILE_DESCRIPTION)
    .action(
      async (opts: { limit?: number; json?: boolean; peek?: boolean; consume?: boolean; jsonToFile?: string }) => {
        try {
          await cmdInbox(opts)
        } catch (error) {
          if (opts.json) await writeInboxJsonFailure(error)
          console.error(error instanceof Error ? error.message : String(error))
          process.exitCode = 1
        }
      },
    )

  program
    .command("inbox-drain")
    .description("Drain a managed or explicit mailbox with the inherited operator capability")
    .option(
      "--session <name>",
      "Explicit role mailbox to drain with the inherited TRIBE_OPERATOR_CAPABILITY_FD capability",
    )
    .option("--limit <n>", "Maximum actionable DMs to return and acknowledge (max 100)", int, 10)
    .option("--json", "Emit machine-readable JSON")
    .option("--peek", "Read the inbox without consuming messages or advancing the cursor")
    .action(async (opts: { session?: string; limit?: number; json?: boolean; peek?: boolean }) => {
      try {
        await cmdInboxDrain(opts)
      } catch (error) {
        renderInboxDrainFailure(error, !!opts.json)
        process.exitCode = 1
      }
    })

  program
    .command("inbox-status")
    .description("Show unanswered actionable attention for the current managed launch or an explicit session")
    .option("--session <name>", "Explicit session to inspect")
    .option("--json", "Emit machine-readable JSON (for hooks)")
    .action((opts: { session?: string; json?: boolean }) => cmdInboxStatus(opts))

  program
    .command("turn-ended")
    .description(
      "Record that this launch's turn ended: writes one turn-end receipt (daemon time) for the caller's own launch",
    )
    .addHelpText(
      "after",
      "\nWrites: the launch's newest turn-end receipt in the daemon. A non-ball row this push seat was handed with\n" +
        "  its body before the receipt then reads as handled in inbox-status, fetch, inbox-wait and health.\n" +
        "  Balls, bodiless directives and pull seats are never retired by it. The Stop hook runs it.\n" +
        "Identity: the hab launch token (HAB_ID_TOKEN), verified by the daemon; no session, launch or time flag.\n" +
        "Failure: one line 'tribe turn-ended: <cause>' on stderr and exit 1 (missing or malformed HAB_ID_TOKEN,\n" +
        "  no daemon, or a daemon refusal); with --json, stdout also carries {recorded:false, error}.\n",
    )
    .option("--json", "Emit machine-readable JSON (for hooks)")
    .action((opts: { json?: boolean }) => cmdTurnEnded(opts))

  const inboxWaitSession = cliOption(INBOX_WAIT_CLI, "session")
  const inboxWaitTimeout = cliOption(INBOX_WAIT_CLI, "timeout")
  const inboxWaitTimeoutMs = cliOption(INBOX_WAIT_CLI, "timeout-ms")
  const inboxWaitWakeOnCorrelatedReply = cliOption(INBOX_WAIT_CLI, "wake-on-correlated-reply")
  const inboxWaitJson = cliOption(INBOX_WAIT_CLI, "json")
  program
    .command(INBOX_WAIT_CLI.name)
    .description(INBOX_WAIT_CLI.description)
    .option(inboxWaitSession.flags, inboxWaitSession.description, inboxWaitSession.default)
    .option(inboxWaitTimeout.flags, inboxWaitTimeout.description, inboxWaitTimeout.default)
    .option(inboxWaitTimeoutMs.flags, inboxWaitTimeoutMs.description)
    .option(inboxWaitWakeOnCorrelatedReply.flags, inboxWaitWakeOnCorrelatedReply.description)
    .option(inboxWaitJson.flags, inboxWaitJson.description)
    .action(
      async (opts: {
        session?: string
        timeout?: string
        timeoutMs?: string
        wakeOnCorrelatedReply?: boolean
        json?: boolean
      }) => {
        const selected = opts.timeoutMs ?? opts.timeout
        const timeoutMs = selected === undefined ? undefined : parseDurationMs(selected, opts.timeoutMs !== undefined)
        if (selected !== undefined && timeoutMs === undefined) {
          console.error(
            `tribe inbox-wait: bad ${opts.timeoutMs !== undefined ? "--timeout-ms" : "--timeout"} '${selected}' (expected integer milliseconds${opts.timeoutMs !== undefined ? "" : " or NNs|NNm|NNh"})`,
          )
          process.exit(2)
        }
        await cmdInboxWait({
          session: opts.session,
          timeoutMs,
          wakeOnCorrelatedReply: opts.wakeOnCorrelatedReply,
          json: opts.json,
          clock,
        })
      },
    )

  program
    .command("wait")
    .description(
      "Wait for actionable inbox activity (alias of inbox-wait with 5m default timeout, wakes on correlated reply, and JSON when stdout is not a terminal)",
    )
    .option(inboxWaitSession.flags, inboxWaitSession.description, inboxWaitSession.default)
    .option(inboxWaitTimeout.flags, inboxWaitTimeout.description, "5m")
    .option(inboxWaitTimeoutMs.flags, inboxWaitTimeoutMs.description)
    .option(inboxWaitWakeOnCorrelatedReply.flags, inboxWaitWakeOnCorrelatedReply.description)
    .option(
      "--no-wake-on-correlated-reply",
      "Do not wake on a direct non-incident response to this seat, a validated reply settlement to one of this seat's tracked requests, or a direct status whose ref names an open ball this seat requested",
    )
    .option(inboxWaitJson.flags, inboxWaitJson.description)
    .action(
      async (opts: {
        session?: string
        timeout?: string
        timeoutMs?: string
        wakeOnCorrelatedReply?: boolean
        json?: boolean
      }) => {
        const selected = opts.timeoutMs ?? opts.timeout
        const timeoutMs =
          selected === undefined ? DEFAULT_WAIT_TIMEOUT_MS : parseDurationMs(selected, opts.timeoutMs !== undefined)
        if (selected !== undefined && timeoutMs === undefined) {
          console.error(
            `tribe wait: bad ${opts.timeoutMs !== undefined ? "--timeout-ms" : "--timeout"} '${selected}' (expected integer milliseconds${opts.timeoutMs !== undefined ? "" : " or NNs|NNm|NNh"})`,
          )
          process.exit(2)
        }
        const json = opts.json ?? !process.stdout.isTTY
        const wakeOnCorrelatedReply = opts.wakeOnCorrelatedReply ?? true
        await cmdInboxWait({
          session: opts.session,
          timeoutMs,
          wakeOnCorrelatedReply,
          json,
          verb: "wait",
          clock,
        })
      },
    )

  const repairSession = cliOption(REPAIR_CLI, "session")
  const repairInboxCursor = cliOption(REPAIR_CLI, "inbox-cursor")
  const repairReapStaleTransports = cliOption(REPAIR_CLI, "reap-stale-transports")
  const repairDryRun = cliOption(REPAIR_CLI, "dry-run")
  const repairJson = cliOption(REPAIR_CLI, "json")
  program
    .command(REPAIR_CLI.name)
    .description(REPAIR_CLI.description)
    .option(repairSession.flags, repairSession.description, repairSession.default)
    .option(repairInboxCursor.flags, repairInboxCursor.description)
    .option(repairReapStaleTransports.flags, repairReapStaleTransports.description)
    .option(repairDryRun.flags, repairDryRun.description)
    .option(repairJson.flags, repairJson.description)
    .action((opts: RepairCliOptions) => cmdRepair(opts))

  program
    .command("restart")
    .description("Restart the tribe daemon from the same pinned module root via RPC tribe.restart")
    .option("--reason <text>", "Why the restart is needed (logged by the daemon)")
    .option("--json", "Emit machine-readable JSON")
    .action((opts: { reason?: string; json?: boolean }) => cmdRestart(opts))

  program
    .command("stop")
    .description("Stop the tribe daemon cleanly via RPC tribe.stop (drain, close socket, exit 0; no restart)")
    .option("--force", "Confirm stopping the shared daemon (required outside the hab supervisor context)")
    .option("--reason <text>", "Why the stop is needed (logged by the daemon)")
    .option("--json", "Emit machine-readable JSON")
    .action((opts: { force?: boolean; reason?: string; json?: boolean }) => cmdStop(opts))

  program
    .command("activity")
    .description("Tail the unified activity log (tribe DMs + recall injections + gate verdicts)")
    .option("-f, --follow", "Follow live — stream new entries as they land")
    .option("-s, --since <duration>", "Start from now-<duration>, e.g. 1h, 30m, 2d (default: today midnight)")
    .option("--no-color", "Disable ANSI colors (good for piping to jq / grep)")
    .action(async (opts: { follow?: boolean; since?: string; color?: boolean }) => {
      try {
        await watchActivity({
          follow: !!opts.follow,
          since: opts.since,
          noColor: opts.color === false,
        })
      } catch (err) {
        console.error(`tribe activity: ${err instanceof Error ? err.message : String(err)}`)
        process.exit(1)
      }
    })

  // @km/infra/reaper-and-cwd-guard-hardening-followons gap 1 — mark a PID exempt
  // from the health-reaper so a live #undead repro is never auto-killed.
  program
    .command("reaper-exempt [pid]")
    .description("Exempt a PID from the health-reaper auto-kill (a live repro); --clear removes, --list shows all")
    .option("--clear", "remove the exemption instead of adding it")
    .option("--list", "list all current exemptions")
    .option("--reason <text>", "why it is exempt (stored for --list)")
    .action((pid: string | undefined, opts: { clear?: boolean; list?: boolean; reason?: string }) => {
      if (opts.list) {
        const entries = listReaperExempt()
        if (entries.length === 0) {
          console.log("No reaper exemptions.")
          return
        }
        console.log(`${entries.length} reaper exemption(s):`)
        for (const e of entries) console.log(`  PID ${e.pid}${e.reason ? `  — ${e.reason}` : ""}`)
        return
      }
      const n = Number(pid)
      if (!pid || !Number.isInteger(n) || n <= 0) {
        console.error("tribe reaper-exempt: a positive <pid> is required (or pass --list)")
        process.exit(2)
      }
      if (opts.clear) {
        console.log(
          clearReaperExempt(n) ? `Cleared reaper exemption for PID ${n}.` : `No reaper exemption for PID ${n}.`,
        )
        return
      }
      setReaperExempt(n, opts.reason ?? "")
      console.log(
        `PID ${n} is now reaper-exempt${opts.reason ? ` (${opts.reason})` : ""} — the health-reaper will not auto-kill it.`,
      )
    })
}
