#!/usr/bin/env bun
/**
 * Stdio Adapter — thin MCP server that bridges Claude Code's stdio MCP wire
 * to the tribe daemon's Unix-socket MCP wire.
 *
 * Per-agent transport translator: stdio ↔ daemon. No direct DB access, no
 * polling, no plugins — just MCP forwarding.
 *
 * Local dev (workspace .mcp.json):
 *   `bun packages/wire/src/stdio-adapter.ts --name chief --role chief`
 * Published (plugin runtime): the plugin's `server.ts` calls
 *   `import { runStdioAdapter } from "tribe-wire/stdio"`
 * which transitively imports this file and invokes its module-level bootstrap.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { resolveProjectName } from "./lib/beads-path.ts"
import { markedType } from "./lib/notification-only.ts"
import {
  parseTribeArgs,
  parseSessionDomains,
  resolveClaudeSessionId,
  resolveClaudeSessionName,
  resolveProjectId,
} from "./lib/config-light.ts"
import {
  resolveSocketPath,
  connectToDaemon,
  createReconnectingClient,
  isHandoffRefusal,
  isSupportedProtocolVersion,
  negotiateProtocolVersion,
  protocolVersionAdvertisement,
  protocolVersionsFromMismatch,
  reconnectRegistrationJitterMs,
  TRIBE_PROTOCOL_VERSION,
  TRIBE_SUPPORTED_PROTOCOL_VERSIONS,
  type DaemonClient,
} from "./lib/socket.ts"
import { shouldAttemptDaemonRecovery } from "./lib/daemon-recovery.ts"
import { createReconnectWatchdog } from "./lib/reconnect-watchdog.ts"
import {
  parseDaemonCodeView,
  parseDaemonProtocolVersion,
  resolveCheckoutCodeIdentity,
  sourceRootFromWireModule,
} from "./lib/code-identity.ts"
import { pacedReexec, type ReloadDaemonView, type ReloadPeers } from "./lib/reload-pacing.ts"
import { createHash } from "node:crypto"
import { spawn as spawnHostedWake } from "node:child_process"
import { constants as osConstants } from "node:os"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { readIdentityTokenFromEnvironment } from "./lib/identity-token.ts"
import { launchSender, type LaunchSender } from "./service-send.ts"
import { certifiedReregistrationKey, keyedLaunchId } from "./launch-registration.ts"
import { deriveTribePersonaLaunchIdentity, formatInstanceId } from "./lib/persona-launch-identity.ts"
import { readUnverifiedTokenClaims } from "./lib/identity-token.ts"
import { participantLaunchNameRefusal } from "./lib/participant-launch-name.ts"
import { isIdentityTokenMissingRefusal } from "./lib/identity-token-missing-refusal.ts"
import { TRIBE_NAME_ENV, TRIBE_PLUGIN_PERSONA_REFUSAL_EXIT_CODE_ENV } from "./lib/session-identity-env.ts"
import { AG_HOST_LAUNCH_GENERATION_ENV } from "./lib/ag-host-env.ts"
import {
  HAB_ID_TOKEN_FILE_ENV,
  HAB_SESSION_LAUNCH_ID_ENV,
  HAB_SESSION_HABITAT_ROOT_ENV,
  HAB_SESSION_HABITAT_NAME_ENV,
} from "./lib/hab-session-env.ts"
import { CLI_ONLY_TOOLS, toolListForDeliveryCapability } from "./lib/tools-list.ts"
import { callTribeTool } from "./lib/tool-daemon-call.ts"
import { initialFilterModeFromEnv } from "./lib/filter-mode.ts"
import { isExplicitTribePersonaName, isTribeNameShape, TRIBE_NAME_SHAPE_ERROR } from "./lib/persona-name.ts"
import { createLogger, setSuppressConsole } from "loggily"
import { createTimers } from "./timers.ts"
import { defangModelInput } from "./lib/defang.ts"
import { composeForwardedRowContent, isWakeReadDirectiveId, wakeReadDirective } from "./lib/wake-read-directive.ts"
import { FOREIGN_REFUSAL_KINDS } from "./lib/foreign-refusal-kinds.ts"
import {
  createHostedWebhookWake,
  HOSTED_WEBHOOK_CAUSE_PREFIX,
  readHostedWebhookConfig,
} from "./lib/hosted-webhook-wake.ts"
import {
  createDeliveryCounter,
  createForwardedAttentionTracker,
  decidePendingBallSummary,
  directiveEnvelopeMeta,
  escapeEnvelopeMeta,
  formatStartupBanner,
  MAX_REPLAY_EVENTS,
  replayEnvelopeMeta,
  selectReplayEvents,
  settledEnvelopeMeta,
  unverifiedEnvelopeMeta,
  type PendingBallSummaryState,
} from "./lib/replay-cap.ts"
import {
  cureDeliveryWakeFailures,
  DELIVERY_LEDGER_WINDOW_MS,
  openDeliveryLedgerWindow,
  recordDeliveryWakeFailure,
  recordDeliveryWakeQueued,
  resumeDeliveryLedger,
  saveDeliveryLedger,
  type DeliveryLedgerState,
} from "./lib/delivery-ledger.ts"
import { evaluateCwdPolicy, probeCwd, readCwdPolicyFromEnv, type CwdEvaluation } from "./lib/cwd-guardrail.ts"
import {
  resolveDeliveryCapability,
  resolveJoinDelivery,
  validateDeliveryAcknowledgement,
  type TribeDeliveryAcknowledgement,
  type TribeDeliveryCapability,
} from "./lib/delivery.ts"
import { adapterLaunchIdentity } from "./lib/adapter-launch-identity.ts"
import { TRIBE_PLUGIN_HANDOVER_CATALOG_ENV, TRIBE_PLUGIN_HOST_INITIALIZE_ENV } from "./lib/session-identity-env.ts"
import {
  TRIBE_MCP_SERVER_INFO,
  tribeLaunchDelivery,
  tribeMcpCapabilities,
  tribeMcpInstructions,
  tribeToolCatalogDigest,
  tribeUnjoinedToolList,
} from "./lib/mcp-surface.ts"
import {
  TRIBE_PLUGIN_ADAPTER_CHILD_ENV,
  TRIBE_PLUGIN_ADAPTER_EXIT_RECORD_ENV,
  TRIBE_PLUGIN_ANNOUNCED_DELIVERY_ENV,
  TRIBE_PLUGIN_PROVIDER_PARENT_PID_ENV,
  TRIBE_PLUGIN_REEXEC_EXIT_CODE_ENV,
  TRIBE_PLUGIN_RESUME_JOINED_ENV,
  TRIBE_TAKEOVER_ENV,
} from "./launch-environment.ts"

// stdout IS the MCP wire — a single non-JSON line (a loggily INFO banner)
// poisons the host's JSON-RPC parser and the session silently loses its
// tribe tools. Console suppression is therefore UNCONDITIONAL here
// (deliberate divergence from bearly's DEBUG_LOG-gated shape, which only
// survives there because the bearly plugin wrapper always sets DEBUG_LOG).
// Logs flow to LOG_FILE/DEBUG_LOG when set; otherwise they are dropped.
setSuppressConsole(true)
if (process.env.DEBUG_LOG) process.env.LOG_FILE ??= process.env.DEBUG_LOG

const log = createLogger("tribe:stdio-adapter")

const proxyAc = new AbortController()
const timers = createTimers(proxyAc.signal)

const HOSTED_WAKE_TIMEOUT_MS = 30_000
/**
 * #39832 - `hab run --input` exits 6 with WAKE_QUEUED when the host holds the
 * input behind a running turn (ag 38607/39520; the one exit that means QUEUED,
 * never "not delivered"). This adapter is the exit-only caller those codes
 * exist for: a queued wake is not a failed one, so it is recorded as queued and
 * never counted among failed wakes.
 */
const HOSTED_WAKE_QUEUED_EXIT = 6
const hostedWakeArgv = (() => {
  const raw = process.env.TRIBE_HOSTED_WAKE_ARGV
  if (raw === undefined) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((part) => typeof part === "string" && part.trim().length > 0)
    ) {
      return value as [string, ...string[]]
    }
  } catch {
    process.stderr.write("tribe hosted wake: TRIBE_HOSTED_WAKE_ARGV contains invalid JSON; hosted wake disabled\n")
    return undefined
  }
  process.stderr.write(
    "tribe hosted wake: TRIBE_HOSTED_WAKE_ARGV must be a JSON array of non-empty strings; hosted wake disabled\n",
  )
  return undefined
})()
// #39832 - one held wake must not swallow the next. A `hab run --input` child
// lives as long as the turn it opened, so a boolean "in flight" flag dropped
// every other wake that arrived while that turn ran: no turn opened for it, no
// queue row, no error. Distinct rows are delivered one after another instead;
// when the seat is busy between them the host queues the next wake behind the
// running turn (`hab run` exits 6, WAKE_QUEUED, and the failure record below
// states it). The same row is never queued twice.
const hostedWakePending: string[] = []
let hostedWakeInFlight: string | undefined
// #44722: one wake per row per adapter process. The same row can be reached by two rails (the attention
// projection and the daemon's announced message id); a second turn on traffic already carried is the
// duplicate this record exists to stop (`hostedWakePending` only holds CONCURRENT repeats).
const hostedWoken = new Set<string>()

// #41281 - the hosted seat's wake as ONE signed webhook POST per drain, beside
// (never instead of) the argv wake above. Misconfiguration throws here, at
// launch, naming the variable: a seat that was meant to be woken must not start
// silently unwakeable.
const hostedWebhookConfig = readHostedWebhookConfig(process.env)
const hostedWebhookWake =
  hostedWebhookConfig === undefined
    ? undefined
    : createHostedWebhookWake({
        config: hostedWebhookConfig,
        thread: () => myName,
        recordFailure: (rowId, cause, atMs) => recordHostedWakeFailure(rowId, cause, atMs),
        cureFailures: (rowIds) => cureHostedWebhookWakeFailures(rowIds),
        warn: (line) => process.stderr.write(`${line}\n`),
        setTimer: (fn, ms) => timers.setTimeout(fn, ms),
        clearTimer: (timer) => timers.clearTimeout(timer as ReturnType<typeof setTimeout>),
        signal: proxyAc.signal,
      })

/**
 * The row id a hosted wake may name, or undefined: only this joined seat's
 * unsettled request/query/assign/verdict rows with a nameable id qualify. The
 * argv wake and the #41281 webhook wake share this one predicate.
 */
function hostedWakeRowId(row: NonNullable<TribeFetchResult["events"]>[number]): string | undefined {
  if (!joined || proxyAc.signal.aborted || row.settled === true) return undefined
  if (!["request", "query", "assign", "verdict"].includes(String(row.type))) return undefined
  const id = typeof row.id === "string" ? row.id.trim() : ""
  return isWakeReadDirectiveId(id) ? id : undefined
}

/** #41281 - add a row that qualifies for a hosted wake to this drain's one webhook POST. */
function collectHostedWebhookRow(row: NonNullable<TribeFetchResult["events"]>[number], into: string[]): void {
  if (hostedWebhookWake === undefined) return
  const id = hostedWakeRowId(row)
  if (id !== undefined) into.push(id)
}

function wakeHostedSeat(row: NonNullable<TribeFetchResult["events"]>[number]): void {
  if (!hostedWakeArgv) return
  const id = hostedWakeRowId(row)
  if (id === undefined) return
  if (hostedWoken.has(id) || hostedWakeInFlight === id || hostedWakePending.includes(id)) return
  hostedWoken.add(id)
  hostedWakePending.push(id)
  deliverHostedWake()
}

/**
 * #44722 — wake on the row a `wakeup` ANNOUNCED, by id. A delivered answer (verdict/response) is retired
 * from attention by `deliveredAnswer` before the drain that follows the wakeup, and the mailbox cursor can
 * already be past it, so neither attention nor the ambient window is a reliable carrier. The daemon names
 * the row it wrote (`params.message_id`); reading that one id back (receipt:false, so it acknowledges
 * nothing) answers "is this my unsettled actionable row" without depending on either cursor.
 */
async function wakeHostedSeatById(id: string | undefined): Promise<void> {
  if (id === undefined || hostedWakeArgv === undefined || !joined || proxyAc.signal.aborted) return
  if (!isWakeReadDirectiveId(id) || hostedWoken.has(id)) return
  const client = daemon
  if (client === undefined) return
  // #44739: a hosted seat's MCP launch reads no stderr, so the line below reaches nobody. The same row id and a
  // bounded cause go to the delivery ledger the report reads, where a FAILED lookup is told apart from a readable
  // answer whose row merely did not qualify (absent, not this seat's, or already settled).
  const failed = (why: string): void => {
    const cause = `announced-row lookup failed: ${boundedWakeCause(why)}`
    process.stderr.write(`tribe hosted wake: could not read announced row ${id} for ${myName}: ${cause}\n`)
    recordHostedWakeFailure(id, cause)
  }
  try {
    const result = parseToolText<TribeFetchResult>(await client.call("tribe.fetch", { ids: [id], receipt: false }))
    if (result === null || !Array.isArray(result.events)) {
      failed("the answer was not a readable tribe.fetch result")
      return
    }
    const row = result.events.find((event) => event.id === id)
    if (row !== undefined && row.to === myName) wakeHostedSeat(row)
  } catch (error) {
    // The wakeup's row stays durable and fetchable; say why this wake could not be checked (NO SILENT ERRORS).
    failed(error instanceof Error ? error.message : String(error))
  }
}

function deliverHostedWake(): void {
  if (hostedWakeArgv === undefined || proxyAc.signal.aborted || hostedWakeInFlight !== undefined) return
  const id = hostedWakePending.shift()
  if (id === undefined) return
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    HAB_ID_TOKEN_FILE_ENV,
    HAB_SESSION_LAUNCH_ID_ENV,
    HAB_SESSION_HABITAT_ROOT_ENV,
    HAB_SESSION_HABITAT_NAME_ENV,
    AG_HOST_LAUNCH_GENERATION_ENV,
    "TRIBE_SOCKET",
  ]) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  env[TRIBE_NAME_ENV] = myName
  hostedWakeInFlight = id
  let reported = false
  let finished = false
  const done = (): void => {
    if (finished) return
    finished = true
    hostedWakeInFlight = undefined
    deliverHostedWake()
  }
  const fail = (cause: string): void => {
    if (reported) return
    reported = true
    process.stderr.write(`tribe hosted wake: ${myName} message ${id} failed: ${cause}\n`)
    // #37430 - NO SILENT ERRORS: a hosted seat's MCP launch configures no reader
    // for this stderr, so the line above reaches nobody. Record the failure in
    // the same per-pane ledger the delivery report reads, so the row id and the
    // cause survive the pane.
    recordHostedWakeFailure(id, cause)
  }
  try {
    const wake = spawnHostedWake(
      hostedWakeArgv[0],
      [...hostedWakeArgv.slice(1), "--input", id, myName, "--", wakeReadDirective(id)],
      {
        env,
        stdio: ["ignore", "ignore", "pipe"],
        timeout: HOSTED_WAKE_TIMEOUT_MS,
        killSignal: "SIGKILL",
        signal: proxyAc.signal,
      },
    )
    let stderr = ""
    wake.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-1_024)
    })
    wake.once("error", (error) => {
      fail(error.message)
      done()
    })
    wake.once("close", (code, signal) => {
      if (code === HOSTED_WAKE_QUEUED_EXIT) {
        process.stderr.write(`tribe hosted wake: ${myName} message ${id} queued behind a running turn (WAKE_QUEUED)\n`)
        recordHostedWakeQueued(id, `exit 6, WAKE_QUEUED${stderr ? `: ${stderr.trim()}` : ""}`)
      } else if (code !== 0) {
        fail(
          `exit ${String(code)}, signal ${String(signal)}, timeout ${HOSTED_WAKE_TIMEOUT_MS}ms${stderr ? `: ${stderr.trim()}` : ""}`,
        )
      }
      done()
    })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
    done()
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

const args = parseTribeArgs()
const SOCKET_PATH = resolveSocketPath(args.socket)
const SESSION_DOMAINS = parseSessionDomains(args)
const CLAUDE_SESSION_ID = resolveClaudeSessionId()
const CLAUDE_SESSION_NAME = resolveClaudeSessionName()
// MCP-only clients without a Claude channel reader (codex, gemini, hermes,
// etc.) should run with TRIBE_DELIVERY=pull so the daemon queues events for
// tribe.fetch instead of fanning them out down a Claude-specific notification
// channel. lib/mcp-surface.ts reads these facts once, for the adapter and the
// plugin supervisor alike (#42077).
const LAUNCH_DELIVERY = tribeLaunchDelivery(process.env)
const DELIVERY = LAUNCH_DELIVERY.delivery
const CLAUDE_CHANNEL_ENABLED = LAUNCH_DELIVERY.channelEnabled
const PULL_TRANSPORT = LAUNCH_DELIVERY.pullTransport
const DELIVERY_CAPABILITY = LAUNCH_DELIVERY.configured
// What a session that has not joined actually gets: the daemon holds it as pull
// (see currentDeliveryCapability), so that is what its model is told.
const UNJOINED_DELIVERY_CAPABILITY = LAUNCH_DELIVERY.unjoined

// A launch controller may declare one existing daemon filter as session
// configuration. The adapter forwards it on register so the session is never
// push-eligible under the default mode, even for one event-loop turn.
const INITIAL_FILTER_MODE = initialFilterModeFromEnv(process.env.TRIBE_FILTER_MODE)
// c6071f3: a connected MCP adapter is NOT a push-delivered tribe member until
// the model explicitly calls tribe.join. Keep pre-join delivery pull-only, but
// seed explicit @personas at register time so configured Codex identities
// (`TRIBE_NAME=@chief`, `@agent/N`, etc.) never surface as unknown-*.
const REQUIRE_EXPLICIT_JOIN = LAUNCH_DELIVERY.requireExplicitJoin
const LAUNCH_NAME = typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : undefined
// 21768 — a MALFORMED launch name is an operator error, not a hint to fall back
// on. The daemon would reject it at register/join anyway, so degrading to an
// `unknown-<rand>` placeholder only converts a fixable startup error into
// minutes of silently dropped messages. Fail at launch, naming the string.
//
// The line is malformed vs. merely sigil-less. A well-formed bare name
// (`degrade-test`) is a legitimate unidentified session: it is still not
// pre-seeded under require-join and still joins from inside, exactly as before.
// Only a name that could never be a valid tribe name is fatal.
if (LAUNCH_NAME !== undefined && !isTribeNameShape(LAUNCH_NAME)) {
  throw new Error(
    `Invalid TRIBE_NAME=${JSON.stringify(LAUNCH_NAME)}; ${TRIBE_NAME_SHAPE_ERROR} ` +
      "Refusing to register under an unaddressable unknown-<rand> placeholder.",
  )
}
const REGISTER_WITH_LAUNCH_NAME =
  LAUNCH_NAME !== undefined && (!REQUIRE_EXPLICIT_JOIN || isExplicitTribePersonaName(LAUNCH_NAME))
const participantNameRefusal = participantLaunchNameRefusal(process.env, LAUNCH_NAME)
if (participantNameRefusal !== null) throw new Error(participantNameRefusal)
let joined = !REQUIRE_EXPLICIT_JOIN || process.env[TRIBE_PLUGIN_RESUME_JOINED_ENV] === "1"
let deliveryAcknowledgement: TribeDeliveryAcknowledgement = {
  acknowledged: false,
  cause: "awaiting daemon registration",
}
/**
 * Confirmed delivery follows this transport's ACK; neither configuration nor
 * a sibling's effective session push mode confirms this adapter's capability.
 */
function currentDeliveryCapability(): TribeDeliveryCapability {
  const capability =
    joined && deliveryAcknowledgement.acknowledged
      ? resolveDeliveryCapability({
          delivery: deliveryAcknowledgement.transportDelivery,
          channel: CLAUDE_CHANNEL_ENABLED,
          pullTransport: PULL_TRANSPORT,
        })
      : UNJOINED_DELIVERY_CAPABILITY
  return { ...capability, acknowledgement: deliveryAcknowledgement }
}

function deliveryAcknowledgementSummary(): string {
  return deliveryAcknowledgement.acknowledged
    ? `acknowledged transportDelivery=${deliveryAcknowledgement.transportDelivery}; session delivery=${deliveryAcknowledgement.delivery}`
    : `unacknowledged: ${deliveryAcknowledgement.cause}; delivery=pull`
}

function bannerDeliveryClause(): string {
  return deliveryAcknowledgement.acknowledged
    ? deliveryAcknowledgement.transportDelivery
    : deliveryAcknowledgementSummary()
}

function acceptDeliveryAcknowledgement(reply: unknown, requested: "push" | "pull"): void {
  deliveryAcknowledgement = validateDeliveryAcknowledgement(reply, requested)
  if (!deliveryAcknowledgement.acknowledged) {
    log.warn?.(`tribe delivery acknowledgement ${deliveryAcknowledgementSummary()}`)
  }
}

/**
 * 28743 — the startup banner is a session's FIRST-connect signal, not a
 * per-reconnect one. Since 28691 the wire daemon restarts on every promotion;
 * re-emitting the banner on each reconnect woke every idle Claude seat as a user
 * turn (~60 extra model turns an hour while quota pacing). A reconnect whose
 * acknowledged delivery mode is unchanged is a non-event for the seat and emits
 * nothing; the first connect, and any reconnect that actually changed the
 * acknowledged mode, still emit.
 */
function bannerDeliverySignature(): string {
  return deliveryAcknowledgement.acknowledged
    ? `${deliveryAcknowledgement.transportDelivery}/${deliveryAcknowledgement.delivery}`
    : "unacknowledged"
}

/**
 * A signature is mode fields only, never rendered text — 31111's wording change alters none of them.
 * Mirrors TribeDelivery (lib/delivery.ts:1): if that union grows, this must too, or a valid seed is
 * rejected as unparseable (loudly, and the banner returns on every restart).
 */
const BANNER_SIGNATURE_RE = /^(?:unacknowledged|(?:push|pull)\/(?:push|pull))$/

/**
 * 28743 — the seed the plugin supervisor hands a REPLACED adapter child: the
 * signature this provider session already announced. Absent on a first launch.
 * An unparseable seed is never a reason to suppress — it announces as before and
 * says so once, because a silent suppress would hide a real mode change.
 */
function seededAnnouncedDelivery(): string | null {
  const raw = process.env[TRIBE_PLUGIN_ANNOUNCED_DELIVERY_ENV]?.trim()
  if (raw === undefined || raw.length === 0) return null
  if (BANNER_SIGNATURE_RE.test(raw)) return raw
  log.warn?.(`ignoring unparseable ${TRIBE_PLUGIN_ANNOUNCED_DELIVERY_ENV} seed; announcing as on a first launch`)
  return null
}

let lastBannerDeliverySignature: string | null = seededAnnouncedDelivery()

/**
 * 28743 — remember the delivery state this session has already ANNOUNCED to the
 * model. BOTH the startup banner and the `tribe.join` acknowledgement announce
 * it, so a join that confirms push after a pull first connect must update this;
 * otherwise the next unchanged-mode reconnect re-announces a mode the seat was
 * already told about (peer review, 2026-10-11).
 */
function rememberAnnouncedDelivery(): void {
  lastBannerDeliverySignature = bannerDeliverySignature()
}

/**
 * 28743 — tell the supervisor what this adapter announced, after the banner is
 * written to the provider stream. The supervisor lives for the provider session
 * and seeds this process's replacement with it; it is a memory, never a switch.
 */
function reportAnnouncedDelivery(): void {
  if (!PLUGIN_ADAPTER_CHILD) return
  process.send?.({ tribePluginIdentity: { name: myName, joined, announcedDelivery: bannerDeliverySignature() } })
}

function shouldEmitStartupBanner(isFirstConnect: boolean): boolean {
  // 28743 — "first" means this PROVIDER SESSION has announced nothing yet, not
  // that this process just started: an adapter replaced by a wire restart arrives
  // seeded, so its first connect is not a first announcement.
  const firstForProviderSession = isFirstConnect && lastBannerDeliverySignature === null
  if (!firstForProviderSession && bannerDeliverySignature() === lastBannerDeliverySignature) return false
  rememberAnnouncedDelivery()
  return true
}

// 20703 — managed spawns set TRIBE_TAKEOVER=1 so an explicit-persona
// respawn can supersede a stale live holder once. The capability is consumed
// after the first successful registration; replaying it on reconnect lets two
// displaced adapters evict each other forever (21049).
const TAKEOVER = REGISTER_WITH_LAUNCH_NAME && process.env[TRIBE_TAKEOVER_ENV] === "1"
const PLUGIN_ADAPTER_CHILD = process.env[TRIBE_PLUGIN_ADAPTER_CHILD_ENV] === "1"
const PLUGIN_PROVIDER_PARENT_PID_RAW = process.env[TRIBE_PLUGIN_PROVIDER_PARENT_PID_ENV]?.trim() ?? ""
// G9 P0 row 7 — the launch's adapter-exit record, named by the supervisor that
// appends to it (plugins/claude/supervisor-exit-record.ts). Registering it lets
// tribe members name the file on this seat's row after this adapter is gone.
const ADAPTER_EXIT_RECORD = PLUGIN_ADAPTER_CHILD
  ? process.env[TRIBE_PLUGIN_ADAPTER_EXIT_RECORD_ENV]?.trim() || undefined
  : undefined

function reportSupervisedIdentity(name: string): void {
  if (!PLUGIN_ADAPTER_CHILD || !isTribeNameShape(name)) return
  process.send?.({ tribePluginIdentity: { name, joined } })
}

function resolveLaunchParentPid(): number {
  if (!PLUGIN_ADAPTER_CHILD) return process.ppid
  const providerParentPid = Number(PLUGIN_PROVIDER_PARENT_PID_RAW)
  if (!/^[1-9]\d*$/u.test(PLUGIN_PROVIDER_PARENT_PID_RAW) || !Number.isSafeInteger(providerParentPid)) {
    throw new Error(
      "tribe plugin adapter child is missing valid provider-parent provenance; restart the host session or reinstall the Tribe plugin",
    )
  }
  return providerParentPid
}

// 21049 — adapters forward a complete launcher-minted identity or nothing.
// They never mint/default the id themselves. A direct adapter uses its actual
// OS parent. A plugin-supervised adapter uses the provider parent validated by
// its stable wrapper: either the complete Hab launcher tuple or, for standalone
// plugins, the wrapper's actual OS parent. Thus child replacements preserve one
// launch owner without treating ambient adapter env as authoritative.
// 25074 3d-1: a launch-named adapter holding its token keys under the token's sid (adapter-launch-identity.ts).
const LAUNCH_READ = adapterLaunchIdentity({
  env: process.env,
  launchName: REGISTER_WITH_LAUNCH_NAME ? LAUNCH_NAME : undefined,
  resolveParentPid: resolveLaunchParentPid,
})
if (LAUNCH_READ.malformedToken !== null) {
  process.stderr.write(`tribe adapter: ${LAUNCH_READ.malformedToken}; the daemon's verifier judges it\n`)
}
const LAUNCH_IDENTITY = LAUNCH_READ.identity

// 30968 (@cto delta GO): a supervisor-minted Hab service actor registers as a
// certified service principal through the same parameters connectTribeLaunch
// sends — principalClass service, this process's own pid as both pid and
// launchParentPid, pull delivery — and the register response is certified
// below. Agent actors keep the existing agent registration untouched. The
// sender resolution reuses service-send's launchSender; a missing or
// malformed token leaves the ordinary agent path in charge (the daemon's
// verifier still judges any token that is present).
const SERVICE_SENDER: Extract<LaunchSender, { kind: "service" }> | null = (() => {
  try {
    const sender = launchSender("tribe stdio adapter", process.env)
    return sender.kind === "service" ? sender : null
  } catch {
    // silent-fallback-allow: no usable service token here means the ordinary
    // agent registration path owns this adapter; a present-but-malformed token
    // is still forwarded in the register params and judged by the daemon.
    return null
  }
})()

// Worktree-isolation guardrail (km-bearly.tribe-codex-cwd-worktree-guardrail):
// standalone codex / non-launcher MCP clients inherit the user's invocation
// cwd. If that cwd is the main repo while a `<basename>-wtN` pool exists,
// warn the agent so edits don't leak into main. Evaluation is pure; the
// notification fires after MCP is up. Policy env: TRIBE_MAIN_REPO_POLICY.
const CWD_POLICY = readCwdPolicyFromEnv()
const CWD_EVAL: CwdEvaluation = evaluateCwdPolicy(CWD_POLICY, probeCwd())
if (CWD_EVAL.kind === "warn" || CWD_EVAL.kind === "refuse") {
  log.warn?.(CWD_EVAL.message)
} else {
  log.debug?.(`cwd-guardrail: ${CWD_EVAL.kind} (${CWD_EVAL.reason})`)
}

log.info?.(`Connecting to daemon at ${SOCKET_PATH}`)

let myName = "pending"
let myRole = "member"
const PROJECT_NAME = resolveProjectName()

// MCP server reference — constructed + connected to Claude Code BEFORE the
// daemon connection resolves, so the MCP `initialize` handshake is answered
// in milliseconds rather than blocked on daemon spawn/connect.
// oxlint-disable-next-line prefer-const, typescript/no-deprecated -- deferred init, assigned before use; the adapter is built on the low-level Server, and moving it to McpServer is its own change
let mcp: Server
// Daemon client — populated asynchronously by `daemonReady` (the daemon
// block below). Stays `undefined` until the background connect resolves;
// call sites either `await daemonReady` (when they need a guaranteed
// client) or use `daemon?.` (best-effort).
let daemon: DaemonClient | undefined
let registrationInFlight: Promise<unknown> | null = null
// oxlint-disable-next-line eslint(prefer-const) -- assigned in the daemon block below
let daemonReady: Promise<DaemonClient>
// Daemon-unavailable degrade ("loud but soft", km 19851): when the daemon can
// never start, the adapter stays alive as a fully functional solo session —
// MCP handshake answered, every tribe tool returns ONE clear sentence, and the
// degrade is announced exactly once (log + channel), never once per call.
let daemonDegradedReason: string | null = null

/**
 * Forward a channel notification to Claude Code.
 *
 * The `content` is defanged via `defangModelInput` before reaching the
 * MCP wire. This is the third leg of the autocatalytic-trigger fix
 * (alongside the hook-stdio muzzle in `lib/tribe/hook-dispatch.ts` and
 * the envelope-defang in `injection-envelope/src/emit.ts`):
 *
 *   - Hooks → handled by hook-dispatch muzzle.
 *   - additionalContext payloads → handled by emit.ts defang.
 *   - **Tribe channel notifications** (this path) → handled here.
 *     These travel through the MCP server's notification channel,
 *     which Claude Code wraps as `<system-reminder>A message arrived
 *     from plugin:tribe:tribe ...</system-reminder>`. Without this
 *     defang, content like `agent7 | claimed: ... last commit: <SHA>`
 *     reads as transcript-shaped to the model — same trigger surface
 *     as additionalContext but a different transport.
 *
 * `meta` is harness/tribe routing metadata (from / type / bead /
 * message_id) — not user-visible content — so it's left as-is.
 *
 * #28378: the returned promise is the TRANSPORT's own — it resolves when the
 * host accepted the notification and rejects with the transport's cause when it
 * did not. `undefined` means there was nothing to send (not joined yet, no
 * channel capability, no MCP server) and is not a failure. A caller that
 * records delivery awaits this and records only on success; a diagnostic caller
 * uses `sendChannelDetached`.
 */
function sendChannel(content: string, meta: Record<string, string | undefined>): Promise<void> | undefined {
  if (meta.from !== "tribe-startup" && (!joined || !currentDeliveryCapability().channel)) return undefined
  if (!CLAUDE_CHANNEL_ENABLED) return undefined
  if (!mcp) return undefined // Not yet initialized
  const safeContent = defangModelInput(content)
  // 29327 row 5 (@cto 66ffa581 req 2, amended by @cto 51217743 GO (a)): the ONE
  // place envelope meta is assembled before it reaches the host. The host escapes
  // attributes itself (Claude Code 2.1.302 escapes & < > " '), so the wire only
  // folds newlines — see escapeEnvelopeMeta; a raw quote cannot close the attribute.
  return mcp.notification({
    method: "notifications/claude/channel",
    params: { content: safeContent, meta: escapeEnvelopeMeta(meta) },
  })
}

/**
 * Fire-and-forget channel notification for callers with no delivery accounting
 * (startup banner, degrade notice, join acknowledgement, cwd guardrail, pending
 * ball summary, session events). The rejection is surfaced on the adapter log
 * with its cause — never swallowed (#28378).
 */
function sendChannelDetached(content: string, meta: Record<string, string | undefined>): void {
  void sendChannel(content, meta)?.catch((error) => {
    log.warn?.(`tribe channel notification was not delivered: ${errorMessage(error)}`)
  })
}

/** One row of a `tribe.fetch` result — the same shape for the attention
 * projection and the ambient event window. */
type TribeFetchResultRow = {
  id?: string
  type?: string
  from?: string
  /** The row's recipient: only this seat's own mail may start a hosted turn. */
  to?: string
  content?: string
  bead?: string | null
  topic?: string | null
  ts?: string
  /** 29327 row 5 — the sender's one-line summary. A ball-opening row cannot
   *  carry a body, so this is the only preview of what the directive names;
   *  every other row carries its body inline and forwards it unchanged. */
  summary?: string | null
  from_authority?: string | null
  /** 27488 phase 1 — the row's durable kind. True on a watcher incident row,
   *  which is state in `pending_balls`, never a message the pane is handed as
   *  an envelope. False/absent on every message row. */
  is_incident?: boolean
  /**
   * 29327 - the ball behind this row is settled. The daemon decides it from
   * the tracker, and names the settler only when its own record has one; the
   * pane envelope must carry both so a settled request never reads as owed.
   */
  settled?: boolean
  settled_by?: string | null
  /**
   * 27346 - the daemon sets this true when the mailbox cursor is already past
   * the row, so this presentation is a re-presentation of something the seat
   * has already been shown (the tracked branch of selectAttention keeps an
   * untaken ball visible past the cursor on purpose, 22203). Never set on an
   * ambient window row, which is new by construction.
   */
  replay?: boolean
}

type TribeFetchResult = {
  attention?: {
    actionable_unread?: TribeFetchResultRow[]
    pending_balls?: Array<{
      request_id?: string
      sender?: string
      opened_at?: string
      expires_at?: string
      status?: string
      age_ms?: number
      message_id?: string
      fanout?: string
      summary?: string
    }>
    pending_balls_summary?: {
      total?: number
      oldest_age_ms?: number
      truncated?: boolean
      /** Latest overdue due time (epoch ms) over the FULL owned set before the
       * 10-row preview cap, or null when none (wake removal 1). The bounded
       * `pending_balls` preview cannot carry a due transition for a ball outside
       * it; the decision reads THIS watermark. Absent on an older daemon. */
      newest_overdue_due_at?: number | null
      withheld?: {
        total?: number
        by_kind?: { request?: number; incident?: number }
      }
    }
  }
  events?: TribeFetchResultRow[]
}

function parseToolText<T>(result: unknown): T | null {
  const text = (result as { content?: Array<{ text?: string }> }).content?.[0]?.text
  if (typeof text !== "string") return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Daemon connection
// ---------------------------------------------------------------------------

// Identity token — stable across Claude Code restarts in the same project
// with the same role hint. Hash of (claude_session_id, project_path, role_hint)
// → first 16 hex chars of sha256. When claude_session_id is null (some
// environments), the token still matches on project+role — weaker but safe
// (no cross-project or cross-role leakage). See km-tribe.session-identity.
const identityToken = createHash("sha256")
  .update(`${CLAUDE_SESSION_ID ?? ""}|${process.cwd()}|${args.role ?? "member"}`)
  .digest("hex")
  .slice(0, 16)
// 25074 3b — only a registration under the launch's own name presents the launch's token: an unnamed or renamed
// child inheriting it would be refused as a mismatch, where today it is served on its claimed name.
const launchIdentityToken = REGISTER_WITH_LAUNCH_NAME ? readIdentityTokenFromEnvironment(process.env) : null

const baseRegisterParams = {
  ...(REGISTER_WITH_LAUNCH_NAME ? { name: LAUNCH_NAME } : {}),
  role: args.role ?? "member",
  domains: SESSION_DOMAINS,
  project: process.cwd(),
  projectName: PROJECT_NAME,
  projectId: resolveProjectId(),
  // Peer-direct messaging was removed (km-tribe DM-body-drop bug): a DM
  // delivered socket-to-socket bypassed the daemon journal, so the body row
  // never landed in `messages` and pull/reconnect readers lost it. All sends
  // now route through the daemon, which persists the row AND fans out.
  peerSocket: null,
  pid: process.pid,
  claudeSessionId: CLAUDE_SESSION_ID,
  claudeSessionName: CLAUDE_SESSION_NAME,
  identityToken,
  ...(launchIdentityToken === null ? {} : { idToken: launchIdentityToken }),
  // 25074 3c-2b (@cto def441bf): the adapter registers by the seat's token with its launch parent pid and the daemon
  // keys it `<sid>@<gen>`. LAUNCH_IDENTITY is the token's sid (3d-1); no launcher projects TRIBE_LAUNCH_ID (3d-2b).
  ...(LAUNCH_IDENTITY
    ? { launchId: LAUNCH_IDENTITY.id, launchParentPid: LAUNCH_IDENTITY.parentPid }
    : launchIdentityToken !== null
      ? { launchParentPid: resolveLaunchParentPid() }
      : {}),
  ...(ADAPTER_EXIT_RECORD === undefined ? {} : { adapterExitRecord: ADAPTER_EXIT_RECORD }),
  ...(INITIAL_FILTER_MODE === undefined ? {} : { filterMode: INITIAL_FILTER_MODE }),
  // @km/infra/15641 Phase 1 — per-session account/provider label sourced
  // from `ag` via TRIBE_ACCOUNT / TRIBE_PROVIDER env vars (which ag sets
  // at backend-launch time). Tribe stores them; quota visibility lives in
  // ag, not here.
  ...(args.account ? { account: args.account } : {}),
  ...(args.provider ? { provider: args.provider } : {}),
}
let hasRegistered = false
let hasAttemptedRegistration = false
let selectedProtocolVersion = TRIBE_PROTOCOL_VERSION - 1
let protocolMismatchReason: string | null = null

type RequiredMcpTransportStatus = "advertised" | "live" | "closed"

interface RequiredMcpTransportHealth {
  readonly status: RequiredMcpTransportStatus
  readonly reason: string
}

let managedRegistrationConflicts = 0
let registeredDaemonPid: number | null = null
let requiredMcpTransportHealth: RequiredMcpTransportHealth = {
  status: "advertised",
  reason: "awaiting daemon registration",
}

function setRequiredMcpTransportHealth(status: RequiredMcpTransportStatus, reason: string): void {
  requiredMcpTransportHealth = { status, reason }
}

function requiredMcpTransportFailureResult(): {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }]
  readonly isError: true
} {
  const launchId = LAUNCH_IDENTITY?.id ?? "missing"
  const recovery =
    requiredMcpTransportHealth.status === "closed"
      ? `reconnect_attempts=${managedRegistrationConflicts}`
      : "reconnect_attempts=pending"
  return {
    content: [
      {
        type: "text",
        text:
          `required MCP tribe status=${requiredMcpTransportHealth.status}; ` +
          `stop_reason=${requiredMcpTransportHealth.reason}; ` +
          `launch_id=${launchId}; launch_parent_pid=${LAUNCH_IDENTITY?.parentPid ?? process.ppid}; ` +
          `transport_pid=${process.pid}; ${recovery}`,
      },
    ],
    isError: true,
  }
}

function registerParamsForConnection(): typeof baseRegisterParams & {
  delivery: "push" | "pull"
  takeover?: true
  name?: string
  principalClass?: "service"
  launchParentPid?: number
} {
  if (SERVICE_SENDER !== null) {
    // Certified service registration (connectTribeLaunch's wire shape): the
    // exact token actor as the name, this process as its own launch parent,
    // pull delivery, and never a takeover of another principal.
    return {
      ...baseRegisterParams,
      ...protocolVersionAdvertisement(selectedProtocolVersion),
      name: SERVICE_SENDER.name,
      principalClass: "service",
      pid: process.pid,
      launchParentPid: process.pid,
      delivery: "pull",
    }
  }
  return {
    ...baseRegisterParams,
    ...protocolVersionAdvertisement(selectedProtocolVersion),
    delivery: joined ? DELIVERY_CAPABILITY.delivery : UNJOINED_DELIVERY_CAPABILITY.delivery,
    ...(TAKEOVER && !hasRegistered ? { takeover: true as const } : {}),
  }
}

/** The first launch key this service certified; retained across reconnects. */
let certifiedServiceLaunchKey: string | null = null

/**
 * Certify a service registration through the canonical certifier
 * (launch-registration's keyedLaunchId, the same check connectTribeLaunch
 * runs): the daemon must have registered the exact token actor, as a service
 * principal, keyed under the derived launch key (or this token's
 * `<sid>@<gen>`) and this process. The certified key is latched: a reconnect
 * must present the same key, with the one canonical promotion from the
 * claimed derived key to the exact verified `<sid>@<gen>` instance
 * (connectTribeLaunch's reregister latch). Anything else is refused loudly
 * here rather than silently degrading the service to an uncertified
 * registration.
 */
function certifyServiceRegistration(reg: {
  name: string
  principalClass?: unknown
  launchId?: unknown
  launchParentPid?: unknown
}): void {
  if (SERVICE_SENDER === null) return
  if (reg.name !== SERVICE_SENDER.name) {
    throw new Error(`Tribe registered ${JSON.stringify(reg.name)} instead of ${JSON.stringify(SERVICE_SENDER.name)}`)
  }
  if (reg.principalClass !== "service") {
    throw new Error(
      `Tribe did not certify service lifetime for ${SERVICE_SENDER.name}; the daemon must support service principals`,
    )
  }
  if (LAUNCH_IDENTITY === null) {
    throw new Error(`Tribe register refused by this client: ${SERVICE_SENDER.name} has no launch identity to certify`)
  }
  const derived = REGISTER_WITH_LAUNCH_NAME
    ? LAUNCH_IDENTITY.id
    : deriveTribePersonaLaunchIdentity(SERVICE_SENDER.name, LAUNCH_IDENTITY.id).providerLaunchKey
  const key = keyedLaunchId(reg, derived, true, process.pid)
  if (certifiedServiceLaunchKey === null) {
    certifiedServiceLaunchKey = key
    return
  }
  // The shared re-registration transition (launch-registration): same key, or
  // the one promotion from the claimed derived key to the token's exact
  // verified instance; any other key is a different launch.
  const claims = readUnverifiedTokenClaims(SERVICE_SENDER.idToken, { generation: true })
  const nextKey = certifiedReregistrationKey({
    currentKey: certifiedServiceLaunchKey,
    nextKey: key,
    claimedKey: derived,
    tokenInstanceKey: formatInstanceId(claims.sid, claims.gen),
  })
  if (nextKey === null) {
    throw new Error(
      `Tribe re-registered ${SERVICE_SENDER.name} as launch ${key}, not its own ${certifiedServiceLaunchKey}`,
    )
  }
  certifiedServiceLaunchKey = nextKey
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isPersonaNameConflictError(err: unknown): boolean {
  const errorLike = err as { code?: unknown; message?: unknown }
  return (
    errorLike.code === -32000 &&
    typeof errorLike.message === "string" &&
    /^Name "[^"]+" is already taken by live pid \d+/.test(errorLike.message)
  )
}

function isManagedPersonaRegistrationConflict(err: unknown): boolean {
  return REGISTER_WITH_LAUNCH_NAME && isPersonaNameConflictError(err)
}

/**
 * 24767 — the daemon refused this transport because it presents its seat's
 * session authority under another seat's name and launch (a shared provider
 * config baked the other identity into this connector's env). Retrying cannot
 * change who this connector claims to be, so every tool call answers with the
 * refusal at once instead of waiting on a registration that will not come.
 *
 * 29686: the NAME follows the set it is filled from. This holds every refusal
 * `isUnretryableRegisterRefusal` accepts, so it carries a contradicted token — a fault in this connector's OWN
 * identity — as well as the foreign kinds; `foreignIdentityRefusal` claimed the foreign half alone.
 */
let unretryableRegisterRefusal: string | null = null

/**
 * 29686: this set is NOT the daemon's foreign classification, and it is NOT published — it is derived here, in the
 * wire's stdio adapter, its only consumer, from the wire's one owner (`FOREIGN_REFUSAL_KINDS`). It answers a different
 * question: the register refusals a RETRY cannot change, because the identity this connector presented is itself what
 * the daemon refused, so every tool call would be refused the same way. It adds `identity-contradicted` — the verifier
 * contradicting the token it was shown — which FOREIGN_REFUSAL_KINDS must NOT carry: that set is the daemon's
 * classification of the kinds it files as foreign, and it says nothing about whose identity was carried, while a
 * contradicted token is a fault in this connector's OWN identity, not another seat's. A verifier FAULT is in neither
 * set, because it may clear and is worth retrying.
 */
const UNRETRYABLE_REGISTER_REFUSAL_KINDS: readonly string[] = [...FOREIGN_REFUSAL_KINDS, "identity-contradicted"]

function isUnretryableRegisterRefusal(err: unknown): boolean {
  // #42100 (@cto 18d07792): a live duplicate of this generation clears when its holder leaves; the client retries it.
  if (isHandoffRefusal(err)) return false
  const data = (err as { data?: unknown } | null)?.data
  // 25074 3b — a token the daemon's verifier contradicts, or one naming another actor, is refused the same way:
  // retrying cannot change what the token proves. A verifier fault is not here; it may clear, so it retries.
  const kind = typeof data === "object" && data !== null ? (data as { kind?: unknown }).kind : undefined
  return typeof kind === "string" && UNRETRYABLE_REGISTER_REFUSAL_KINDS.includes(kind)
}

let fatalRegistrationRefusal: string | null = null
function failManagedPersonaRegistration(err: unknown): never {
  const reason = errorMessage(err)
  if (fatalRegistrationRefusal !== null) throw err
  fatalRegistrationRefusal = reason
  log.warn?.(`tribe registration failed for explicit launch persona ${LAUNCH_NAME}: ${reason}`)
  process.stderr.write(`tribe stdio adapter: ${reason}\n`)
  setRequiredMcpTransportHealth("closed", reason)
  daemon?.close()
  proxyAc.abort()
  const refusalExit = Number(process.env[TRIBE_PLUGIN_PERSONA_REFUSAL_EXIT_CODE_ENV])
  const exitCode =
    isIdentityTokenMissingRefusal(err) && Number.isSafeInteger(refusalExit) && refusalExit > 0 && refusalExit <= 252
      ? refusalExit
      : 2
  process.exitCode = exitCode
  if (!isIdentityTokenMissingRefusal(err)) process.exit(2)
  // Leave one flush window for an already-arrived MCP tool call to receive this refusal before stdio closes.
  setTimeout(() => process.exit(exitCode), 100)
  throw err
}

function reportProtocolVersion(reason: string): void {
  log.warn?.(`tribe protocol version mismatch; staying degraded until it is repaired: ${reason}`)
}

function pluginReexecExitCode(): number | null {
  const supervisedExitCode = Number(process.env[TRIBE_PLUGIN_REEXEC_EXIT_CODE_ENV])
  if (Number.isSafeInteger(supervisedExitCode) && supervisedExitCode > 0 && supervisedExitCode <= 252) {
    return supervisedExitCode
  }
  return null
}

function supervisedReexecExitCode(reasonOffset = 0): number | null {
  const baseExitCode = pluginReexecExitCode()
  return baseExitCode === null ? null : baseExitCode + reasonOffset + (joined ? 1 : 0)
}

function requestPluginReexec(reason: string, supervisedExitCode = supervisedReexecExitCode()): never {
  daemon?.close()
  proxyAc.abort()
  if (supervisedExitCode !== null) {
    log.warn?.(`tribe plugin requesting current-disk re-exec: ${reason}`)
    process.exitCode = supervisedExitCode
    process.exit()
  }
  process.stderr.write(
    `tribe plugin reconnect failed: ${reason}; restart the host session or reinstall the Tribe plugin.\n`,
  )
  process.exitCode = 2
  process.exit()
}

/**
 * 29162 (#4) — true while a daemon generation change owns the reconnect. The
 * reconnect watchdog must not fire during it: a generation change restarts the
 * daemon, every transport is dropped in that window, and the paced re-exec is the
 * path that must resolve it. The single watchdog fire at 17:01:15, mid-restart,
 * burned the last armed window and left the seat dark.
 */
let generationChangeInFlight = false

function handleDaemonGenerationChange(reason: string): void {
  if (supervisedReexecExitCode(2) !== null) {
    generationChangeInFlight = true
    requestPacedReexec(reason, () => supervisedReexecExitCode(2))
    return
  }
  log.info?.(`tribe direct adapter re-registered without a host re-exec supervisor: ${reason}`)
}

/** cli_status `reload_peers`: absent from an older daemon (null), malformed from a broken one (a loud read failure). */
function parseReloadPeers(raw: unknown): ReloadPeers | null {
  if (raw === undefined) return null
  const names = (value: unknown, field: string): string[] => {
    if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) {
      throw new Error(`cli_status reload_peers.${field} is not a list of names`)
    }
    return value as string[]
  }
  if (typeof raw !== "object" || raw === null) throw new Error("cli_status reload_peers is not an object")
  const peers = raw as { declared?: unknown; live_undeclared?: unknown }
  return {
    declared: names(peers.declared, "declared"),
    liveUndeclared: names(peers.live_undeclared, "live_undeclared"),
  }
}

/** The daemon view a paced reload reads: the peers for this adapter's rank, and the code (root, cert) the daemon runs. */
async function readReloadDaemonView(): Promise<ReloadDaemonView> {
  const probe = await connectToDaemon(SOCKET_PATH, { callTimeoutMs: 1_000 })
  try {
    const status = (await probe.call("cli_status")) as {
      sessions?: Array<{ name?: unknown }>
      reload_peers?: unknown
    }
    const liveNames = (status.sessions ?? []).flatMap((session) =>
      typeof session.name === "string" ? [session.name] : [],
    )
    const code = parseDaemonCodeView(status)
    return {
      liveNames,
      peers: parseReloadPeers(status.reload_peers),
      runningCert: code.cert,
      runningRoot: code.root,
      // 27941 AC2a — the wire protocol version the daemon's code speaks, compared with this adapter's own only when
      // the daemon publishes one; a daemon that publishes none is compared on its cert alone.
      runningProtocolVersion: parseDaemonProtocolVersion(status),
    }
  } finally {
    probe.close()
  }
}

const ADAPTER_SOURCE_DIR = dirname(fileURLToPath(import.meta.url))
/** This adapter's OWN landing root (27531), from its own file location; compared with the daemon's at every read. */
const ADAPTER_SOURCE_ROOT = sourceRootFromWireModule(import.meta.url)

function reloadDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    timers.setTimeout(resolve, ms)
  })
}
let pacedReexecPending = false

/**
 * A fleet-wide re-exec (a source change, a daemon generation change) waits for this adapter's slot in a rolling
 * restart and for a daemon running the code on disk (25663). The first request wins; a second while one is pending
 * is the same reload. The exit code is read when the adapter re-execs, not when the reload is requested: it carries
 * the joined bit, and a seat that joins during the paced wait must re-exec joined (25663 P4-1).
 */
function requestPacedReexec(reason: string, supervisedExitCode: () => number | null): void {
  if (supervisedExitCode() === null) requestPluginReexec(reason, null)
  if (pacedReexecPending) {
    log.info?.(`paced re-exec already pending; also: ${reason}`)
    return
  }
  pacedReexecPending = true
  void pacedReexec(
    {
      self: myName,
      readDaemon: readReloadDaemonView,
      onDiskCert: () => {
        const onDisk = resolveCheckoutCodeIdentity(ADAPTER_SOURCE_DIR).onDisk
        return onDisk.ok ? onDisk.value : null
      },
      selfRoot: () => ADAPTER_SOURCE_ROOT,
      selfProtocolVersion: () => TRIBE_PROTOCOL_VERSION,
      sleep: reloadDelay,
      timeout: reloadDelay,
      warn: (message) => log.warn?.(message),
      info: (message) => log.info?.(message),
      reexec: (why) => requestPluginReexec(why, supervisedExitCode()),
      // The decision reaches the daemon's journal (27548) so a promotion receipt reads it, not a /proc census. No
      // swallow here: a missing connection warns, and a rejected call is caught and warned by pacedReexec itself.
      emitDecision: (decision) => {
        if (!daemon) {
          log.warn?.(`reload pacing: no daemon connection; could not emit the ${decision.decision} decision event`)
          return
        }
        return daemon
          .call("log_event", { type: "adapter_reload_decision", meta: { ...decision } })
          .then(() => undefined)
      },
    },
    reason,
  )
    .catch((error: unknown) =>
      requestPluginReexec(`${reason}; paced re-exec failed: ${errorMessage(error)}`, supervisedExitCode()),
    )
    .finally(() => {
      pacedReexecPending = false
      generationChangeInFlight = false
    })
}

/**
 * 29162 — the reconnect watchdog's threshold, with a test seam. The shipped
 * value is 60s; a test that must WITNESS the fire (not wait a minute for it)
 * overrides it, exactly as TRIBE_DAEMON_CALL_TIMEOUT already is. An
 * unset/nonsensical value keeps the shipped 60s.
 */
function reconnectWatchdogThresholdMs(): number {
  const raw = process.env.TRIBE_RECONNECT_WATCHDOG_MS
  if (raw === undefined) return 60_000
  const value = Number(raw)
  if (Number.isFinite(value) && value > 0) return value
  // NO SILENT ERRORS: a set-but-unusable override is named, not quietly ignored.
  log.warn?.(`TRIBE_RECONNECT_WATCHDOG_MS=${raw} is not a positive number; using the shipped 60000ms`)
  return 60_000
}

const reconnectWatchdog = createReconnectWatchdog({
  timers,
  thresholdMs: reconnectWatchdogThresholdMs(),
  retryMs: 5_000,
  now: () => Date.now(),
  async probeDaemon() {
    let probe: DaemonClient | undefined
    try {
      probe = await connectToDaemon(SOCKET_PATH, { callTimeoutMs: 1_000 })
      await probe.call("cli_daemon")
      return true
    } catch {
      return false
    } finally {
      probe?.close()
    }
  },
  // 29162 (#4) — a generation change owns the reconnect; do not consume the armed window.
  shouldFire: () => !generationChangeInFlight,
  onStuck({ reconnectingMs }) {
    if (protocolMismatchReason !== null) {
      reportProtocolVersion(`${protocolMismatchReason}; retrying without host re-exec`)
      return
    }
    const reason = `primary transport remained reconnecting for ${reconnectingMs}ms while the daemon answered a fresh connection`
    // 29162 (#1) — repair in place first; only a fresh connection that ALSO fails
    // returns the seat to the host, which may not respawn it (the dark-seat cause).
    void repairPrimaryInPlace().then((repaired) => {
      if (!repaired) requestPluginReexec(reason)
      return repaired
    })
  },
})

// NON-BLOCKING: the daemon connect runs in the background. We do NOT await
// it here — module evaluation continues straight through to `mcp.connect()`
// so the MCP `initialize` handshake is answered immediately. Without this, a
// slow daemon connect (cold start, or spawn + retry backoff) stalled the
// handshake long enough for codex's MCP launcher to time out and relaunch
// the server — the double-spawn seen in the connect logs. Tool calls that
// arrive before the daemon is ready `await daemonReady` in the handler.
function startDaemonConnection(): Promise<DaemonClient> {
  return createReconnectingClient({
    socketPath: SOCKET_PATH,
    // Provider-owned bridges reconnect to the singleton; they never own it.
    // Lifecycle belongs to an explicit daemon install or Hab supervision.
    noSpawn: true,
    async onConnect(client) {
      const isFirstConnect = !hasAttemptedRegistration
      if (!isFirstConnect) {
        await timers.delay(reconnectRegistrationJitterMs())
      }
      hasAttemptedRegistration = true
      let reg: {
        sessionId: string
        name: string
        role: string
        chief: string
        protocolVersion?: number
        transportDelivery?: unknown
        delivery?: unknown
        principalClass?: unknown
        launchId?: unknown
        launchParentPid?: unknown
        daemon?: { pid?: number }
      }
      client.onNotification(handleDaemonNotification)
      try {
        const registration = registerParamsForConnection()
        const registerPromise = client.call("register", registration)
        registrationInFlight = registerPromise
        try {
          reg = (await registerPromise) as typeof reg
          if (SERVICE_SENDER !== null) certifyServiceRegistration(reg)
          acceptDeliveryAcknowledgement(reg, registration.delivery)
        } finally {
          registrationInFlight = null
        }
      } catch (err) {
        const reason = errorMessage(err)
        if (isIdentityTokenMissingRefusal(err)) failManagedPersonaRegistration(err)
        if (/protocol version mismatch/i.test(reason)) {
          protocolMismatchReason = reason
          const daemonVersions = protocolVersionsFromMismatch(reason)
          const negotiatedVersion = negotiateProtocolVersion(TRIBE_SUPPORTED_PROTOCOL_VERSIONS, daemonVersions)
          if (negotiatedVersion !== null) {
            selectedProtocolVersion = negotiatedVersion
            reportProtocolVersion(`${reason}; retrying protocol=${negotiatedVersion}`)
          } else {
            reportProtocolVersion(`${reason}; no compatible version in the shipped window; retrying slowly`)
          }
        }
        // Legacy adapters launched without a logical launch id cannot tell a
        // transient reconnect race from another adapter in the same provider
        // launch. Closing their provider-owned stdio leaves native Codex with
        // an advertised tool that can only report `Transport closed`, so keep
        // stdio alive and reuse the bounded reconnect loop. Identified launches
        // are different: the daemon fans same-launch transports together, so a
        // conflict means an explicit different-launch takeover and
        // must retain the existing fail-loud displacement behavior.
        if (hasRegistered && isManagedPersonaRegistrationConflict(err)) {
          if (LAUNCH_IDENTITY) failManagedPersonaRegistration(err)
          managedRegistrationConflicts += 1
          setRequiredMcpTransportHealth("closed", errorMessage(err))
        }
        // #42100 (@cto 18d07792): while a live holder keeps this generation the seat is not dark by its own fault and
        // not closed for good: health says who holds it (the refusal names the holder's pid and launch parent), so a
        // pane sweep or hab ps finds the second process, and the client retries until that holder leaves.
        if (isHandoffRefusal(err)) setRequiredMcpTransportHealth("advertised", errorMessage(err))
        if (isUnretryableRegisterRefusal(err)) {
          unretryableRegisterRefusal = errorMessage(err)
          log.warn?.(unretryableRegisterRefusal)
          setRequiredMcpTransportHealth("closed", unretryableRegisterRefusal)
        }
        throw err
      }
      const nextDaemonPid = typeof reg.daemon?.pid === "number" ? reg.daemon.pid : null
      if (
        hasRegistered &&
        registeredDaemonPid !== null &&
        nextDaemonPid !== null &&
        nextDaemonPid !== registeredDaemonPid
      ) {
        handleDaemonGenerationChange(`daemon generation changed from pid ${registeredDaemonPid} to ${nextDaemonPid}`)
      }
      registeredDaemonPid = nextDaemonPid
      hasRegistered = true
      protocolMismatchReason = null
      unretryableRegisterRefusal = null
      managedRegistrationConflicts = 0
      setRequiredMcpTransportHealth("live", "registered with tribe daemon")
      reconnectWatchdog.markConnected()
      daemonDegradedReason = null
      myName = reg.name
      reportSupervisedIdentity(myName)
      myRole = reg.role
      log.info?.(`Registered as ${myName} (${myRole})`)
      if (typeof reg.protocolVersion === "number") {
        if (isSupportedProtocolVersion(reg.protocolVersion)) {
          selectedProtocolVersion = reg.protocolVersion
        } else {
          reportProtocolVersion(`session=${TRIBE_PROTOCOL_VERSION}, daemon=${reg.protocolVersion}`)
        }
      }
      void client.call("subscribe").catch(() => {})

      // Startup banner — emit tribe state to the channel so the agent (and user)
      // sees the setup. 28743: on the FIRST connect only, or when the acknowledged
      // delivery mode actually changed. Since 28691 the wire daemon restarts on
      // every promotion; re-sending the banner on each reconnect woke every idle
      // Claude seat as a user turn. An unchanged mode makes a restart a non-event.
      // This is the last thing onConnect does, so the early return is exact.
      if (!shouldEmitStartupBanner(isFirstConnect)) {
        log.debug?.("startup banner suppressed on reconnect; acknowledged delivery mode unchanged")
        return
      }
      try {
        const membersResult = (await client.call("tribe.members", {})) as { content: Array<{ text: string }> }
        const membersData = JSON.parse(membersResult.content?.[0]?.text ?? "{}") as {
          sessions?: Array<{
            name: string
            role: string
            transport_state: "connected" | "disconnected"
            uptime_min: number
            delivery?: string
          }>
          /** 29162 — present only when durable launches have no transport; names the count and names. */
          headline?: string
          membership_discrepancy?: {
            expected_count?: number
            connected_expected_count?: number
            connected_durable_launches: number
            known_durable_launches: number
            missing: Array<{ name: string }>
          }
        }
        const sessions = (membersData.sessions ?? []).filter((session) => session.transport_state === "connected")
        const banner = formatStartupBanner({
          name: myName,
          deliveryClause: bannerDeliveryClause(),
          connectedCount: sessions.length,
          headline: membersData.headline,
          membershipDiscrepancy: membersData.membership_discrepancy,
        })
        sendChannelDetached(banner, { from: "tribe-startup", type: "system" })
        reportAnnouncedDelivery()
      } catch {
        // Non-fatal — banner is diagnostic, don't block startup
        log.debug?.("Startup banner failed (non-fatal)")
      }
    },
    onDisconnect() {
      deliveryAcknowledgement = { acknowledged: false, cause: "daemon connection closed; reconnecting" }
      reconnectWatchdog.markReconnecting()
      if (REGISTER_WITH_LAUNCH_NAME) {
        setRequiredMcpTransportHealth("advertised", "daemon connection closed; reconnecting")
      }
      log.debug?.(`Daemon connection lost`)
    },
    onReconnect() {
      log.info?.(`Reconnected to daemon`)
    },
    maxAttempts: Number.POSITIVE_INFINITY,
  }).then((client) => {
    daemon = client
    // A successful (re)connect clears the degrade — the session is live again.
    daemonDegradedReason = null
    return client
  })
}

// The ONE degrade notice. Without this catch, a daemon that can never start
// (no socket + no daemon script — e.g. a standalone install with a broken
// spawn path) rejects the connect promise and every chained `.then` unhandled.
// Re-armed on each recovery attempt (see recoverDaemonIfDegraded), but the
// notice itself fires exactly ONCE per process (km 19851): re-setting the
// reason each time keeps state accurate without spamming the log/channel on
// every failed retry.
let degradeAnnounced = false
function armDegradeNotice(p: Promise<DaemonClient>): void {
  p.catch((err: unknown) => {
    if (fatalRegistrationRefusal !== null) return
    if (isManagedPersonaRegistrationConflict(err)) {
      failManagedPersonaRegistration(err)
    }

    daemonDegradedReason = errorMessage(err)
    if (degradeAnnounced) return
    degradeAnnounced = true
    log.warn?.(`tribe daemon unavailable — running solo (${daemonDegradedReason})`)
    try {
      sendChannelDetached(
        `**tribe** unavailable — running solo. This session works normally; tribe tools are disabled.`,
        {
          from: "tribe-startup",
          type: "system",
        },
      )
    } catch {
      // Channel may not be wired yet/at all — the log line above is the notice.
    }
  })
}

// Self-heal: a degraded session re-attempts the daemon connect on demand. The
// reconnect loop only covers post-connect drops, so an initial-connect failure
// (transient ECONNREFUSED during a startup herd, daemon briefly down at launch)
// would otherwise pin the session solo until restart. Throttled so a daemon
// that is genuinely down is not respawned/hammered on every tool call.
let lastDaemonRecoveryMs = 0
const DAEMON_RECOVERY_THROTTLE_MS = 5_000
async function recoverDaemonIfDegraded(): Promise<void> {
  const nowMs = Date.now()
  if (
    !shouldAttemptDaemonRecovery({
      daemonConnected: daemon !== undefined,
      degraded: daemonDegradedReason !== null,
      lastAttemptMs: lastDaemonRecoveryMs,
      nowMs,
      throttleMs: DAEMON_RECOVERY_THROTTLE_MS,
    })
  ) {
    return
  }
  lastDaemonRecoveryMs = nowMs
  const attempt = startDaemonConnection()
  armDegradeNotice(attempt)
  daemonReady = attempt
  try {
    await attempt
  } catch {
    // Still unreachable — daemonDegradedReason is re-set by armDegradeNotice.
  }
}

daemonReady = startDaemonConnection()
armDegradeNotice(daemonReady)

/**
 * 29162 (#1) — repair the primary transport IN PLACE instead of exiting.
 *
 * At onStuck the watchdog has just proven a FRESH probe succeeds while this
 * adapter primary has been reconnecting for the whole armed window. That gap is
 * "reachable socket vs accepted registration": only a successful onConnect —
 * whose last step is the register call — clears the watchdog, while the probe
 * only connects and asks cli_daemon. So the primary cycle is wedged even though
 * the daemon is registerable, and a NEW connection escapes it.
 *
 * We therefore retire the wedged client and adopt a freshly connected+registered
 * one as the primary, bounded by that client own initial connect budget (no new
 * budget, no new surface, and the exit path below is unchanged). Exit 75 is only
 * requested if the fresh connection itself fails.
 */
let inPlaceRepair: Promise<boolean> | null = null
function repairPrimaryInPlace(): Promise<boolean> {
  if (inPlaceRepair !== null) return inPlaceRepair
  const previous = daemon
  daemon = undefined
  previous?.close()
  const attempt = startDaemonConnection()
  armDegradeNotice(attempt)
  daemonReady = attempt
  inPlaceRepair = attempt
    .then(() => true)
    .catch(() => false)
    .finally(() => {
      inPlaceRepair = null
    })
  return inPlaceRepair
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

// `experimental["claude/channel"]` registers this MCP server as a Claude Code
// *channel source*. Claude Code reads this capability from the `initialize`
// response, then captures every `notifications/claude/channel` notification
// the server emits (see `sendChannel` above) — queuing them and draining on
// the next REPL turn. This IS Claude Code's native channel-delivery mechanism;
// there is no `--channels` CLI flag (the flag does not exist in Claude Code
// 2.1.145 — channel delivery is purely the MCP capability + notification).
//
// This is Mode 2 of the three-host tribe-delivery design (km epic 15409): a
// `claude` session launched via `ag` receives tribe messages through this
// channel pipe, no silvercode host and no pty send-keys hack. The tribe MCP
// `tools/*` (fetch/send/members/…) stay alongside — channels is *additive*
// delivery (push), the tools remain the pull surface.
//
// Native auto-wake of an idle REPL on channel arrival is currently bug-broken
// upstream — Claude Code GitHub issue #44380 (channel messages queue but do
// not wake an idle REPL). Channels-as-delivery is still correct: messages
// arrive, queue, and drain on the next turn. The `/loop` heartbeat is the
// interim wake mechanism until #44380 lands.
// The surface (server info, capabilities, instructions) is lib/mcp-surface.ts's, shared with the plugin
// supervisor that answers the host while the daemon is down (#42077). The instructions' role is the launch-time
// hint (`args.role`): the daemon has not connected yet, so a daemon-assigned role is not available this early.
// oxlint-disable-next-line typescript/no-deprecated -- the adapter is built on the low-level Server (see its declaration)
mcp = new Server(TRIBE_MCP_SERVER_INFO, {
  capabilities: tribeMcpCapabilities(LAUNCH_DELIVERY),
  instructions: tribeMcpInstructions(LAUNCH_DELIVERY, typeof args.role === "string" ? args.role : undefined),
})

// ---------------------------------------------------------------------------
// Tools — forward all to daemon
// ---------------------------------------------------------------------------

// Projected per call: inbox.wait describes the delivery this session has now,
// which changes at tribe.join. (An auto-identify join nudge used to fire here;
// it went through sendChannel, which drops everything before join, so no
// session could ever receive it.)
// Every listed tool is re-read by the model each turn; the verbs the installed CLI covers are not listed (see
// `mcpList` in command-descriptors.ts) but are still answered by name.
log.info?.(
  `tools/list omits ${CLI_ONLY_TOOLS.size} CLI-covered verbs: ${[...CLI_ONLY_TOOLS].map(([name, cli]) => `${name} (${cli})`).join("; ")}`,
)
mcp.setRequestHandler(ListToolsRequestSchema, () => {
  const tools = toolListForDeliveryCapability(currentDeliveryCapability())
  if (PLUGIN_ADAPTER_CHILD) process.send?.({ tribePluginCatalog: tribeToolCatalogDigest(tools) })
  return { tools }
})

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: toolArgs } = req.params
  const a = (toolArgs ?? {}) as Record<string, unknown>

  try {
    if (fatalRegistrationRefusal !== null) {
      return { content: [{ type: "text", text: fatalRegistrationRefusal }], isError: true }
    }
    if (REGISTER_WITH_LAUNCH_NAME && hasAttemptedRegistration && requiredMcpTransportHealth.status === "advertised") {
      try {
        await daemonReady
      } catch (error) {
        if (isIdentityTokenMissingRefusal(error)) {
          return { content: [{ type: "text", text: errorMessage(error) }], isError: true }
        }
      }
    }
    if (unretryableRegisterRefusal !== null) {
      return { content: [{ type: "text", text: unretryableRegisterRefusal }], isError: true }
    }
    // Degraded: an earlier connect failed. Before reporting either managed
    // transport health or solo mode, self-heal — the daemon may be up now.
    // Throttled inside recoverDaemonIfDegraded.
    if (daemonDegradedReason !== null && daemon === undefined) {
      await recoverDaemonIfDegraded()
    }
    // 30082: when the daemon connection closes mid-session, onDisconnect sets
    // requiredMcpTransportHealth to status="advertised" ("daemon connection closed;
    // reconnecting"). A single-recipient send must still enter callTribeTool so the
    // shared 28900 retry loop reuses one stable message_id across the reconnect (or
    // throws unknown acceptance with that message_id past the deadline) instead of
    // returning the pre-dispatch advertised notice without retrying.
    const canRetryDisconnectedSend =
      name === "send" &&
      !Array.isArray(a.to) &&
      daemon !== undefined &&
      requiredMcpTransportHealth.status === "advertised"
    if (REGISTER_WITH_LAUNCH_NAME && requiredMcpTransportHealth.status !== "live" && !canRetryDisconnectedSend) {
      return requiredMcpTransportFailureResult()
    }
    // Attach identity_token to join so the daemon can adopt prior
    // session state when Claude Code restarts and the agent calls join again.
    const payload =
      name === "join"
        ? {
            ...a,
            ...(a.role === undefined && args.role === "watch" ? { role: "watch" } : {}),
            // Pull-only adapters have no channel reader. Do not let a model
            // self-report push and make later tribe.fetch calls skip directs.
            delivery: resolveJoinDelivery({
              adapterDelivery: DELIVERY,
              requestedDelivery: a.delivery,
              allowRequestedDelivery: CLAUDE_CHANNEL_ENABLED,
            }),
            identity_token: identityToken,
            // @km/tribe/19975 — forward the launch-time account/provider label
            // on join (symmetric with registerParams). A join is authoritative
            // for these in the daemon, so re-joining corrects a row that was
            // first seeded with a stale label. Only attach when the model
            // didn't pass its own, and only when ag set the env (TRIBE_ACCOUNT
            // / TRIBE_PROVIDER) — an unset launch context omits them and the
            // daemon-side COALESCE preserves any existing good label.
            ...(a.account === undefined && args.account ? { account: args.account } : {}),
            ...(a.provider === undefined && args.provider ? { provider: args.provider } : {}),
          }
        : a
    // Still degraded after the retry → one clear sentence per call, never the
    // raw connect error (km 19851 loud-but-soft).
    if (daemonDegradedReason !== null && daemon === undefined) {
      return {
        content: [
          {
            type: "text",
            text: `tribe unavailable — running solo. This session works normally without tribe; it auto-retries the daemon connection periodically — restart it to force an immediate retry.`,
          },
        ],
      }
    }
    // A tool call may arrive before the background daemon connect resolves
    // (the daemon block is non-blocking) — await `daemonReady` in that case.
    const d = daemon ?? (await daemonReady)
    const result = await callTribeTool(d, name, payload)
    // Update local name/role after join/rename
    if (name === "join") {
      const data = parseToolText<Record<string, unknown>>(result)
      if (data?.joined === true && (result as { isError?: boolean }).isError !== true) {
        acceptDeliveryAcknowledgement(data, payload.delivery as "push" | "pull")
        joined = deliveryAcknowledgement.acknowledged
      } else {
        joined = false
        deliveryAcknowledgement = {
          acknowledged: false,
          cause: `join refused: ${String(data?.error ?? "no joined acknowledgement")}`,
        }
        log.warn?.(`tribe delivery acknowledgement ${deliveryAcknowledgementSummary()}`)
      }
      // The join acknowledgement is an announcement too: record it so a later
      // reconnect under this same mode is silent (28743).
      rememberAnnouncedDelivery()
      sendChannelDetached(`tribe ${myName} ${bannerDeliveryClause()}`, {
        from: "tribe-startup",
        type: "system",
      })
      reportAnnouncedDelivery()
      if (joined && currentDeliveryCapability().channel) drainDaemonInbox()
    }
    if ((name === "join" && joined) || name === "rename") {
      const r = result as { content: Array<{ type: string; text: string }> }
      try {
        const data = JSON.parse(r.content[0]?.text ?? "{}") as Record<string, string>
        if (data.name) {
          myName = data.name
          reportSupervisedIdentity(myName)
        }
        if (data.role) myRole = data.role
      } catch {
        /* parse error, ignore */
      }
      // Explicit rename by the agent — don't auto-rename later
      autoRenamed = true
    }
    if (READ_TOOL_NAMES.has(name)) recordModelRead(result)
    return result as { content: Array<{ type: string; text: string }> }
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      // @ag/tribe/27428 — a caught throw must reach the host as a tool error. Without this, an
      // MCP client that keys on isError reads a transport failure as a successful result whose
      // payload happens to be a string.
      isError: true,
    }
  }
})

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

// Code changes reach this adapter through the DAEMON's published code identity (27531), not a source watcher: a
// daemon generation change requests the paced re-exec, and the readiness gate then waits for the daemon's
// (root, cert) to match this adapter's own. The shared-main/workspace source watcher (lib/hot-reload.ts) is gone
// with it, and with the landing model there is no source tree of ours to watch.

const shutdown = (exitCode = 0) => {
  proxyAc.abort()
  daemon?.close()
  process.exit(exitCode)
}
// A signal exits 128+signo, never 0 (25661). Code 0 is the host closing our
// stdin, which the plugin wrapper treats as final because a replacement would
// inherit fd 0 at EOF; a signal aimed at this child alone is a crash to retry.
const shutdownOnSignal = (signal: "SIGINT" | "SIGTERM") => () => shutdown(128 + osConstants.signals[signal])
// The harness closing our stdin is the end of this launch — the provider
// process is gone and nothing will reconnect under this launch id. Say so to
// the daemon before closing, so the `session.left` fact carries a reason a
// reader can act on; a signal says nothing about the launch and closes
// silently (@ag/tribe/tribe-membership-projection-counts-permanent-history-as-degraded).
let harnessExitAnnounced = false
const shutdownAfterHarnessExit = () => {
  if (harnessExitAnnounced) return
  harnessExitAnnounced = true
  const announced = daemon?.call("leave", { reason: "harness-exited" }).catch(() => undefined)
  const deadline = new Promise<void>((resolve) => {
    setTimeout(resolve, 500)
  })
  void Promise.race([announced ?? Promise.resolve(), deadline]).finally(() => shutdown(0))
}
process.on("SIGINT", shutdownOnSignal("SIGINT"))
process.on("SIGTERM", shutdownOnSignal("SIGTERM"))
process.stdin.once("end", shutdownAfterHarnessExit)
process.stdin.once("close", shutdownAfterHarnessExit)

// Connect MCP to Claude Code
await mcp.connect(new StdioServerTransport())

// #42077, #44360: the host keeps its initialization and last list across adapter replacements.
// Only a degraded supervisor answered initialize itself. A previous adapter may have served
// either delivery description, even before this one's daemon has acknowledged its join.
const handoverCatalog = process.env[TRIBE_PLUGIN_HANDOVER_CATALOG_ENV]
if (handoverCatalog !== undefined) {
  const hostInitialize = process.env[TRIBE_PLUGIN_HOST_INITIALIZE_ENV]
  const landingCatalog = tribeToolCatalogDigest(tribeUnjoinedToolList(LAUNCH_DELIVERY))
  const differs =
    handoverCatalog !== "" &&
    handoverCatalog !== landingCatalog &&
    (hostInitialize !== undefined ||
      handoverCatalog !== tribeToolCatalogDigest(toolListForDeliveryCapability(DELIVERY_CAPABILITY)))
  log.info?.(
    (hostInitialize === undefined
      ? "replaced the previous adapter; "
      : `took over a degraded session from the plugin supervisor; host initialize ${hostInitialize.slice(0, 300)}; `) +
      (handoverCatalog === ""
        ? "the host had not listed tools"
        : differs
          ? `served catalog ${handoverCatalog} differs from this landing's ${landingCatalog}: sending tools/list_changed`
          : `catalog ${handoverCatalog} unchanged`),
  )
  if (differs) {
    void mcp.sendToolListChanged().catch((error: unknown) => {
      log.warn?.(`tools/list_changed after the handover failed: ${errorMessage(error)}`)
    })
  }
}

// Surface the cwd-guardrail decision on the tribe channel so the agent sees
// it next to other startup signals. Wrapped in setTimeout to give the MCP
// channel time to settle (mirrors the autoidentify nudge pattern above).
if (CWD_EVAL.kind === "warn" || CWD_EVAL.kind === "refuse") {
  const prefix = CWD_EVAL.kind === "refuse" ? "system" : "warning"
  timers.setTimeout(() => {
    sendChannelDetached(CWD_EVAL.message, { from: "stdio-adapter", type: prefix })
    // Also log to the daemon's activity stream so diagnostics can surface it.
    daemon
      ?.call("log_event", {
        type: CWD_EVAL.kind === "refuse" ? "cwd_guardrail_refuse" : "cwd_guardrail_warn",
        content: CWD_EVAL.message,
      })
      .catch(() => {
        /* daemon may not be ready yet — log_event is best-effort */
      })
  }, 750)
}

// Watch transcript file for /rename slug changes and auto-sync to tribe
import { resolveTranscriptPath, readTranscriptSlug } from "./lib/transcript.ts"
import { createTranscriptSlugSync } from "./lib/transcript-slug-sync.ts"
import { createClaimAutoRename } from "./lib/claim-auto-rename.ts"
{
  const transcriptPath = resolveTranscriptPath(CLAUDE_SESSION_ID)
  if (transcriptPath) {
    // wire-rename-refuse (@cto 5d2291ef item c): this adapter cannot know whether its session is verified, so the call
    // stays; a refusal is logged once per slug and autoRenamed is set only after the daemon applied the rename.
    const checkSlug = createTranscriptSlugSync({
      readSlug: () => readTranscriptSlug(transcriptPath),
      currentName: () => myName,
      rename: async (slug) => {
        if (!daemon) throw new Error("the tribe daemon is not connected")
        const result = (await daemon.call("tribe.rename", { new_name: slug })) as {
          content: Array<{ type: string; text: string }>
        }
        const text = result.content[0]?.text ?? "{}"
        try {
          const data = JSON.parse(text) as { name?: string; new_name?: string; error?: string }
          return { name: data.new_name ?? data.name, error: data.error }
        } catch {
          return { error: `unparseable tribe.rename answer: ${text.slice(0, 200)}` }
        }
      },
      onRenamed: (name) => {
        autoRenamed = true
        myName = name
        reportSupervisedIdentity(myName)
        log.info?.(`auto-renamed from /rename slug: ${myName}`)
      },
      warn: (message) => log.warn?.(message),
    })
    // Check periodically (file watch is unreliable for appended JSONL files)
    timers.setInterval(checkSlug, 5_000)
  }
}

// Auto-rename: when this session claims a bead, rename to the bead scope
// e.g., claiming "km-storage.foo" renames session to "km-storage".
// 34204: the decision lives in claim-auto-rename.ts so its refusals are testable; nothing here swallows one.
let autoRenamed = false
const claimAutoRename = createClaimAutoRename({
  currentName: () => myName,
  sessionId: () => CLAUDE_SESSION_ID ?? undefined,
  rename: async (scope) => {
    if (!daemon) throw new Error("the tribe daemon is not connected")
    const result = (await daemon.call("tribe.rename", { new_name: scope })) as {
      content: Array<{ type: string; text: string }>
    }
    const text = result.content[0]?.text ?? "{}"
    try {
      const data = JSON.parse(text) as { name?: string; new_name?: string; error?: string }
      const name = data.name ?? data.new_name
      return {
        ...(name === undefined ? {} : { name }),
        ...(data.error === undefined ? {} : { error: data.error }),
      }
    } catch {
      return { error: "unparseable tribe.rename answer: " + text.slice(0, 200) }
    }
  },
  onRenamed: (name) => {
    myName = name
    reportSupervisedIdentity(myName)
  },
  warn: (message) => log.warn?.(message),
  renamed: () => autoRenamed,
  markRenamed: () => {
    autoRenamed = true
  },
})
function tryAutoRenameOnClaim(content: string): void {
  claimAutoRename(content)
}

async function forwardFetchedEvent(event: NonNullable<TribeFetchResult["events"]>[number]): Promise<boolean> {
  const kind = String(event.type ?? "notify")
  const type = markedType(kind, event.settled === true)
  const rowId = event.id === undefined ? undefined : String(event.id)
  const composed = composeForwardedRowContent(event)
  if (composed.unnameable) {
    log.warn?.(`tribe drain: ${kind} row ${rowId} cannot be named in a read directive; forwarding its body unchanged`)
  }
  const content = composed.content
  if (type === "bead:claimed") tryAutoRenameOnClaim(content)
  const handoff = sendChannel(content, {
    from: String(event.from ?? "unknown"),
    type,
    bead: event.bead ? String(event.bead) : undefined,
    message_id: rowId,
    // 25074 3d-1a + 31111 (@cto 88bd9852 / f49f779d): omit authority when verified (absence = verified);
    // carry unverified="<source>" only when unverified, rendered from the existing from_authority.
    ...unverifiedEnvelopeMeta(event),
    // 27346 - a re-presented attention row names itself a replay and when it
    // was first sent, so a pane that drains hours later does not read it as a
    // fresh instruction.
    ...replayEnvelopeMeta(event),
    // 29327 - a settled row names itself settled in the envelope, not in the
    // sender's words: the type marker says no reply is owed and this says why.
    ...settledEnvelopeMeta(event),
    // 29327 row 5 - a directive carries no body, so the summary that would have
    // introduced it travels as an attribute instead (never on any other kind).
    ...(composed.directive ? directiveEnvelopeMeta(event) : {}),
  })
  if (handoff === undefined) return false
  await handoff
  return true
}

/**
 * 27488 phase 1 (@cto Q3) — the row's own KIND decides what may become a pane
 * envelope. An incident row is a live condition: it is the `pending_balls`
 * state and the seat's own read is its content path, so it is never forwarded
 * as a message. No predicate over machine sender names — a sender leaves the
 * flood by using the rail, not by being added to a list the adapter keeps
 * (derived-membership). A row without the field is a message and fails OPEN.
 */
function isForwardableRow(row: TribeFetchResultRow): boolean {
  return row.is_incident !== true
}

function formatPendingBallAge(ageMs: number): string {
  const minutes = Math.max(0, Math.floor(ageMs / 60_000))
  if (minutes < 1) return "<1m"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

function forwardPendingBallSummary(
  balls: NonNullable<NonNullable<TribeFetchResult["attention"]>["pending_balls"]>,
  summary?: NonNullable<TribeFetchResult["attention"]>["pending_balls_summary"],
): void {
  const total = summary?.total ?? balls.length
  if (total === 0) return
  const ordered = [...balls].sort((left, right) => (right.age_ms ?? 0) - (left.age_ms ?? 0))
  const oldest = formatPendingBallAge(summary?.oldest_age_ms ?? ordered[0]?.age_ms ?? 0)
  const top = ordered
    .map((ball) => ball.summary?.trim())
    .filter((summary): summary is string => Boolean(summary))
    .slice(0, 3)
  const topText = top.length > 0 ? ` Top: ${top.join(" | ")}` : ""
  const withheld = summary?.withheld
  const withheldText =
    withheld && (withheld.total ?? 0) > 0
      ? ` Preview withheld ${withheld.total} (${withheld.by_kind?.request ?? 0} request, ${withheld.by_kind?.incident ?? 0} incident).`
      : ""
  sendChannelDetached(
    `You own ${total} ${total === 1 ? "ball" : "balls"}, oldest ${oldest}.${topText}${withheldText}`,
    {
      from: "tribe",
      type: "attention:pending-balls",
    },
  )
}

let drainInFlight = false
let drainAgain = false
// 27346 — in-memory only; the adapter process lifetime is the throttle scope.
let pendingBallSummaryState: PendingBallSummaryState | null = null
// wake removal 1 (@cto 4d3f3a83, @dev/review2 REVISE) — a daemon that does not
// report `newest_overdue_due_at` leaves the new-due reminder reading only the
// bounded preview, where an out-of-preview ball that newly passes its due can be
// missed. That coverage gap is NAMED once, on STDERR (loud), never silently
// substituted.
let pendingBallSummaryPreviewWarned = false
// 27346 — rows THIS pane has already been handed, so a re-presented attention
// row stops re-forwarding on every wakeup. Adapter-local by necessity: the
// daemon's `replay` flag is cursor-based and a registration tail-reset makes a
// never-delivered recovery row read `replay:true` (see createForwardedAttentionTracker).
const forwardedAttention = createForwardedAttentionTracker()

// #27459 — the per-pane delivery counter (@cto 9a077460): `presented` is every
// actionable row the daemon exposes to this adapter (forwarded or suppressed);
// `delivered` is a successful handoff. The durable half is the per-pane
// first-successful-handoff ledger under habitat kpi state, so a handoff after a
// restart still reads as a duplicate rather than a fresh delivery.
const deliveryCounter = createDeliveryCounter()
let deliveryLedgerFilePath: string | null = null
let deliveryLedgerState: DeliveryLedgerState | null = null
let deliveryLedgerReady = false

function ensureDeliveryLedger(now: number): void {
  if (deliveryLedgerReady) return
  const pane = myName !== "" ? myName : process.env[TRIBE_NAME_ENV]?.trim() || "@unknown"
  const resume = resumeDeliveryLedger({ pane, env: process.env })
  if (resume === null) {
    // No habitat kpi root and no override: count in memory only, and never invent
    // a $HOME location (25231). The counters still work; only durability is off.
    deliveryLedgerReady = true
    return
  }
  // #28376 — the persisted `pane` is the ledger's OWNER and the file name is a
  // hint at best: the pre-fix key sanitized `/` to `_`, so two distinct valid
  // personas (`@dev/6`, `@dev_6`) named ONE file and the second resumed the
  // first's forwarded ids and counters. A window recorded for another persona is
  // ignored with one line and never resumed.
  if (resume.foreign !== null) {
    log.warn?.(
      `Tribe delivery ledger ${resume.foreign.path} records owner ${resume.foreign.owner}, not ${pane}; ignoring it (28376).`,
    )
  }
  const opened = openDeliveryLedgerWindow({
    existing: resume.load.state,
    coverage: resume.load.coverage,
    pane,
    now,
  })
  // #27459 REVISE — seed the cumulative same-window totals too, not just the
  // id set, or the first persist of a resumed window reads as all-zero.
  deliveryCounter.restore(opened.ids, opened.counters)
  forwardedAttention.restore(opened.ids)
  // #27459 gap-7 — the summary throttle is restored too, or a restart re-presents
  // an unchanged "You own N balls ..." line (the class the id set just closed).
  pendingBallSummaryState = opened.pendingBallSummary
  deliveryLedgerFilePath = resume.path
  deliveryLedgerState = opened
  deliveryLedgerReady = true
}

function persistDeliveryLedger(now: number): void {
  if (deliveryLedgerFilePath === null || deliveryLedgerState === null) return
  if (now - deliveryLedgerState.windowStartMs >= DELIVERY_LEDGER_WINDOW_MS) {
    deliveryCounter.resetCounters()
    deliveryLedgerState = openDeliveryLedgerWindow({
      existing: deliveryLedgerState,
      coverage: deliveryLedgerState.coverage,
      pane: deliveryLedgerState.pane,
      now,
    })
  }
  deliveryLedgerState = {
    ...deliveryLedgerState,
    updatedAtMs: now,
    ids: deliveryCounter.firstHandoffIds(),
    counters: deliveryCounter.snapshot(),
    // #27459 gap-7 — persisted with the ids so an adapter restart resumes the
    // throttle instead of re-presenting an unchanged summary.
    pendingBallSummary: pendingBallSummaryState,
  }
  try {
    saveDeliveryLedger(deliveryLedgerFilePath, deliveryLedgerState)
  } catch (err) {
    // NO SILENT ERRORS: a ledger we could not persist must not read as a clean 0.
    const message = err instanceof Error ? err.message : String(err)
    // #28283 - the failed write leaves a HOLE in this window's durability: a
    // restart resumes the last file that landed, so every count between that
    // write and this one is gone with no signal on disk. Mark THIS window a gap
    // in memory and carry it, so the next save that lands writes a window the
    // report reads as unmeasured (complete:false, alertInconclusive) instead of
    // a silent complete total.
    deliveryLedgerState = {
      ...deliveryLedgerState,
      coverage: { ...deliveryLedgerState.coverage, gap: true, gapReason: "write" },
    }
    log.error?.(`Failed to persist tribe delivery ledger ${deliveryLedgerFilePath}: ${message}`)
  }
}

/**
 * #37430 - the durable half of a failed hosted wake. The stderr line stays (a
 * test and any attached terminal still see it), but a hosted seat's MCP launch
 * leaves that pipe with no reader; this writes the same row id and cause into
 * the per-pane ledger the delivery report reads. No kpi root means no durable
 * home (25231): the stderr line is then the only record, and the report says so
 * by showing no failure rows, never an invented zero.
 */
function recordHostedWakeQueued(rowId: string, cause: string): void {
  const now = Date.now()
  ensureDeliveryLedger(now)
  if (deliveryLedgerFilePath === null || deliveryLedgerState === null) return
  deliveryLedgerState = recordDeliveryWakeQueued(deliveryLedgerState, { rowId, cause, atMs: now })
  persistDeliveryLedger(now)
}

function recordHostedWakeFailure(rowId: string, cause: string, atMs = Date.now()): void {
  ensureDeliveryLedger(atMs)
  if (deliveryLedgerFilePath === null || deliveryLedgerState === null) return
  deliveryLedgerState = recordDeliveryWakeFailure(deliveryLedgerState, { rowId, cause, atMs })
  persistDeliveryLedger(atMs)
}

/** #44739 — one bounded, single-line cause, so a ledger row stays readable and a daemon message cannot flood it. */
function boundedWakeCause(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  return oneLine.length > 300 ? `${oneLine.slice(0, 297)}...` : oneLine
}

/** #41281 - a webhook wake that landed clears its rows' webhook failures; argv failures stay. */
function cureHostedWebhookWakeFailures(rowIds: readonly string[]): void {
  const now = Date.now()
  ensureDeliveryLedger(now)
  if (deliveryLedgerFilePath === null || deliveryLedgerState === null) return
  const cured = new Set(rowIds)
  const next = cureDeliveryWakeFailures(
    deliveryLedgerState,
    (failure) => cured.has(failure.rowId) && failure.cause.startsWith(HOSTED_WEBHOOK_CAUSE_PREFIX),
  )
  if (next === deliveryLedgerState) return
  deliveryLedgerState = next
  persistDeliveryLedger(now)
}

/**
 * #27488 phase 0 - the ONE set of MCP tools whose result is model-requested
 * CONTEXT. Named once so the read cost and the "count every read tool" rule
 * cannot drift apart. `inbox.wait` is the dotted MCP tool name.
 */
const READ_TOOL_NAMES = new Set(["fetch", "pending", "inbox.wait"])

/** The text the adapter returns to the model (every content block, in order). */
function resultText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> } | null)?.content
  if (!Array.isArray(content)) return ""
  return content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("")
}

/**
 * #27488 phase 0 - measure one MODEL-requested read at what the MODEL received:
 * the RESULT text's bytes (not the sum of the rows' content fields - framing is
 * part of what the model pays for), plus the bodies a response returned twice
 * inside ONE response (`attention.actionable_unread` AND `events`, #27488
 * must-hold A; only `fetch` exposes both). Phase 0 counts it; phase 1 fixes the
 * read so the count can fall to 0. A response that cannot be parsed is a LOUD
 * warn - an unmeasurable read must never read as a clean zero.
 */
function recordModelRead(result: unknown): void {
  try {
    const bytes = Buffer.byteLength(resultText(result), "utf8")
    const parsed = parseToolText<TribeFetchResult>(result)
    const rows = [...(parsed?.attention?.actionable_unread ?? []), ...(parsed?.events ?? [])]
    let repeatBodies = 0
    let repeatBytes = 0
    const seen = new Set<string>()
    for (const row of rows) {
      const id = row.id ? String(row.id) : undefined
      if (id === undefined) continue
      const rowBytes = Buffer.byteLength(String(row.content ?? ""), "utf8")
      if (seen.has(id)) {
        repeatBodies++
        repeatBytes += rowBytes
      } else {
        seen.add(id)
      }
    }
    ensureDeliveryLedger(Date.now())
    deliveryCounter.recordReadPull({ bytes, repeatBodies, repeatBytes })
    persistDeliveryLedger(Date.now())
  } catch (err) {
    log.warn?.(
      `tribe read-cost: could not measure a read response: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

function drainDaemonInbox(): void {
  if (drainInFlight) {
    drainAgain = true
    return
  }
  drainInFlight = true
  // #41281 - every row this drain qualified for a hosted wake; the webhook gets ONE POST for all of them.
  const webhookRowIds: string[] = []
  void (async () => {
    try {
      if (registrationInFlight) {
        try {
          await registrationInFlight
        } catch {
          // silent-fallback-allow: registration rejection is handled by startDaemonConnection's own try/catch
        }
      }
      const d = daemon ?? (await daemonReady.catch(() => undefined))
      if (!d) return
      ensureDeliveryLedger(Date.now())
      do {
        drainAgain = false
        // 19442: against a current daemon this drain returns only unacked
        // actionable directs (the durable mailbox) plus genuinely-new rows —
        // a claim/rename floods nothing by construction. The replay cap below
        // is the STALE-DAEMON BACKSTOP: a legacy daemon that still rewinds
        // cursors can dump a large backlog, and only a recent, capped subset
        // may reach the model as <channel> envelopes. Excess AMBIENT rows are
        // still drained (the session cursor moves past them) — just not
        // replayed.
        //
        // 21757: `receipt:false` — no model is behind this read. sendChannel
        // below is a fire-and-forget notification the host may never render
        // (a dark pane), so this drain must not acknowledge the mailbox
        // cursor or count as the seat's attention read. The attention rows it
        // forwards stay in actionable_unread until the model's own in-turn
        // read (MCP fetch or `tribe inbox`) returns them — that read is the
        // receipt. On 2026-09-02 eight officer rows were drained, acked here,
        // and never seen; this is the line that lost them.
        const result = parseToolText<TribeFetchResult>(await d.call("tribe.fetch", { limit: 500, receipt: false }))
        // 27346 — forward an attention row only on its FIRST delivery to this
        // pane. The daemon's `replay` flag is NOT that fact (registration
        // tail-resets the session cursor, so a recovered row that predates this
        // seat reads replay:true on its first delivery), so delivery is tracked
        // adapter-locally. Ids are remembered from ALL actionable rows, before
        // the admission filter, so a suppressed row cannot sneak back in through
        // the ambient-events path below.
        // 27488 phase 1 — drop incident rows BEFORE the once-per-row admission
        // filter below, so a suppressed row cannot return through the ambient
        // events path either.
        const attentionEventsAll = (result?.attention?.actionable_unread ?? []).filter(isForwardableRow)
        const attentionIds = new Set(attentionEventsAll.map((event) => event.id).filter(Boolean))
        // #27459 — every actionable row the daemon exposed this drain is a
        // PRESENTATION; a row the once-per-row filter admits is also a DELIVERY.
        for (const event of attentionEventsAll) {
          deliveryCounter.present(event.id ? String(event.id) : undefined)
        }
        const attentionEvents = attentionEventsAll.filter(
          (event) => !forwardedAttention.has(event.id ? String(event.id) : undefined),
        )
        for (const event of attentionEvents) {
          // Only this recipient's authenticated attention can initiate a hosted turn.
          wakeHostedSeat(event)
          collectHostedWebhookRow(event, webhookRowIds)
          const eventId = event.id ? String(event.id) : undefined
          try {
            if (!(await forwardFetchedEvent(event))) continue
          } catch (error) {
            // #28378 — a REJECTED channel notification is not a completed
            // handoff: it must not enter the forwarded-id record, the delivery
            // counter or the durable ledger, and the next drain must be free to
            // forward the same row again. The cause is surfaced, not swallowed.
            log.warn?.(
              `tribe drain: channel notification for ${eventId ?? "a row"} was rejected and is not recorded as delivered; it can be forwarded again next drain: ${errorMessage(error)}`,
            )
            continue
          }
          // Marked only AFTER the handoff, so a throw re-delivers next drain.
          forwardedAttention.remember(eventId)
          deliveryCounter.deliver(eventId, Buffer.byteLength(String(event.content ?? ""), "utf8"))
        }
        const currentPendingBalls = result?.attention?.pending_balls ?? []
        const currentPendingBallSummary = result?.attention?.pending_balls_summary
        const currentPendingBallTotal = currentPendingBallSummary?.total ?? currentPendingBalls.length
        // 27346 / wake removal 1 — the summary line is re-surfaced ONLY when a
        // ball the seat owns newly passes its due (or once at adapter start);
        // a mere set change, and the old window re-send, are both gone.
        const pendingBallDecision = decidePendingBallSummary(
          {
            balls: currentPendingBalls,
            summary: currentPendingBallSummary,
            newestOverdueDueAt: currentPendingBallSummary?.newest_overdue_due_at,
          },
          { now: Date.now(), state: pendingBallSummaryState },
        )
        pendingBallSummaryState = pendingBallDecision.state
        // Only a summary that PRESENT but lacks the field names the old-daemon
        // gap. parseToolText returns null for an error or non-JSON fetch result
        // and the drain still reaches here; blaming an old daemon for a failed
        // fetch would spend this line's only firing (@cto 1d251d59 amendment).
        if (
          pendingBallDecision.readFromPreview &&
          currentPendingBallSummary !== undefined &&
          !pendingBallSummaryPreviewWarned
        ) {
          pendingBallSummaryPreviewWarned = true
          // Loud, once per adapter process, never per fetch (wake removal 1).
          // Written DIRECTLY to stderr in the adapter's loud-line idiom above,
          // never through log.warn: setSuppressConsole(true) drops the console
          // sink unless DEBUG_LOG/LOG_FILE is set, so a log.warn here would be
          // silent in exactly the production case the line exists for
          // (@dev/review2 52bab43e, @cto ae815826).
          process.stderr.write(
            "tribe stdio adapter: daemon summary lacks newest_overdue_due_at; new-due reminders read the 10-row preview until the daemon restarts\n",
          )
        }
        if (pendingBallDecision.send) forwardPendingBallSummary(currentPendingBalls, currentPendingBallSummary)
        const events = (result?.events ?? []).filter(
          (event) => isForwardableRow(event) && (!event.id || !attentionIds.has(event.id)),
        )
        // #27459 - the ambient events path is the SAME pane inbox as attention.
        // A notify recovered from the mailbox cursor re-appears on every
        // receipt:false drain; it obeys the one forwarded-id record too, and both
        // paths feed the delivery counter/ledger, or the report misses the
        // measured residual duplicate rate. The filter runs BEFORE the age/count
        // cap, and a row with no id fails open (never withheld).
        for (const event of events) {
          deliveryCounter.present(event.id ? String(event.id) : undefined)
        }
        const freshEvents = events.filter((event) => !forwardedAttention.has(event.id ? String(event.id) : undefined))
        const { forward, skippedOld, capped } = selectReplayEvents(freshEvents, { now: Date.now() })
        for (const event of forward) {
          const eventId = event.id ? String(event.id) : undefined
          // #44722: a delivered answer (verdict/response) is retired from attention by `deliveredAnswer`
          // (acted-after.ts) before this drain sees it, so the ambient window is its only surviving rail.
          // A hosted seat's model is reached by the wake argv alone (its Claude channel is not rendered), so
          // without this the row is acknowledged to the transport and never surfacing is silent. Only this
          // recipient's authenticated mail may start a turn; `hostedWakeRowId` keeps the type/id/settled guards.
          if (event.to === myName) {
            wakeHostedSeat(event)
            collectHostedWebhookRow(event, webhookRowIds)
          }
          try {
            if (!(await forwardFetchedEvent(event))) continue
          } catch (error) {
            // #28378 — same rule on the ambient path: no completed handoff, no
            // record, no count; the row stays deliverable and the cause is loud.
            log.warn?.(
              `tribe drain: channel notification for ${eventId ?? "a row"} was rejected and is not recorded as delivered; it can be forwarded again next drain: ${errorMessage(error)}`,
            )
            continue
          }
          forwardedAttention.remember(eventId)
          deliveryCounter.deliver(eventId, Buffer.byteLength(String(event.content ?? ""), "utf8"))
        }
        if (skippedOld > 0 || capped > 0) {
          log.warn?.(
            `tribe drain: surfaced ${attentionEvents.length} actionable + ${currentPendingBalls.length}/${currentPendingBallTotal} pending + ${forward.length}/${events.length} event(s) (skipped ${skippedOld} older than 1d, ${capped} over cap ${MAX_REPLAY_EVENTS}); rest drained but not replayed`,
          )
        }
      } while (drainAgain)
      persistDeliveryLedger(Date.now())
    } catch (err) {
      log.warn?.(`Failed to drain tribe inbox after wakeup: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      hostedWebhookWake?.wake(webhookRowIds)
      drainInFlight = false
      if (drainAgain) drainDaemonInbox()
    }
  })()
}

/**
 * 29327 row 5 (@cto 66ffa581 req 4) — a daemon method this adapter does not
 * handle is named ONCE per method, never dropped in silence: a stale daemon has
 * pushed bodies as `channel` before (km 19442), and an unhandled method is the
 * only symptom such a producer leaves here. The rows it would have carried stay
 * durable in the daemon journal and are fetchable with `tribe.fetch`.
 */
const loggedUnknownDaemonMethods = new Set<string>()

function handleDaemonNotification(method: string, params?: Record<string, unknown>): void {
  if (method === "wakeup") {
    drainDaemonInbox()
    // #44722: the wakeup names the row the daemon wrote (`singleEventNotification`/`batchedNotification`).
    // Waking on that id is what keeps an answer that `deliveredAnswer` already retired, and a mailbox cursor
    // already advanced past it, from being an announcement no model ever sees.
    void wakeHostedSeatById(typeof params?.message_id === "string" ? params.message_id : undefined)
    return
  }
  // 29327 row 5 (@cto 1eb4c66c requirement 4): the body-pushing `channel`
  // branch is gone. Producer census at this pin: the daemon emits only
  // `wakeup` and `successor_yield` (with-broadcast.ts:42,52;
  // with-dispatcher.ts:1200,2333), so nothing reaches this handler with
  // method=channel. A future body producer must reopen the settled-at-drain
  // question with its own facts rather than resurrect a push that cannot
  // re-mark a row after it was composed.
  if (method === "session.joined" || method === "session.left") {
    const action = method === "session.joined" ? "joined" : "left"
    sendChannelDetached(`${String(params?.name ?? "unknown")} ${action} the tribe`, { from: "daemon", type: "status" })
    return
  }
  if (!loggedUnknownDaemonMethods.has(method)) {
    loggedUnknownDaemonMethods.add(method)
    // Written DIRECTLY to stderr, never through log.warn: setSuppressConsole(true)
    // drops the console sink unless DEBUG_LOG/LOG_FILE is set, so a log.warn here
    // would be silent in exactly the production case the line exists for
    // (@dev/review2 6a418128 item 4, same idiom as the summary-preview line below).
    process.stderr.write(
      `tribe stdio adapter: unknown daemon notification method "${method}" ignored; its rows stay durable and fetchable via tribe.fetch\n`,
    )
  }
}

// Forward daemon notifications to Claude Code. Registered in onConnect before
// registration (26969 condition 3). The trailing catch keeps a degraded daemon
// from turning this chain into an unhandled rejection — the degrade notice is
// owned by the daemonReady.catch.
void daemonReady.catch(() => {
  /* daemon never came up — the CallTool handler surfaces this to callers */
})
