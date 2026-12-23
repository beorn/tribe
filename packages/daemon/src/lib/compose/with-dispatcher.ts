/**
 * withDispatcher — per-connection JSON-RPC dispatch loop.
 *
 * Owns:
 *   - `handleConnection(socket)` — accept-handler that creates a placeholder
 *     ClientSession, wires the line parser, and tears down on `close`.
 *   - `handleRequest(req, connId)` — JSON-RPC method router. The big switch
 *     covers `register`, every `tribe.*` coord method (delegated to
 *     `handleToolCall`), the `cli_*` introspection methods, `log_event`,
 *     `discover`, `set_state` / `get_state`, `subscribe`, plus the lore
 *     fallthrough in `default`.
 *   - The session-name resolution helpers (`adoptIdentity`,
 *     `adoptByProjectAndRole`, `resolveName`, `deduplicateName`,
 *     `applyClient`, `resetOffsetsToTail`, `announceJoin`).
 *
 * Runtime hooks injected via `withDispatcher({...})`:
 *   - `onActiveClient()` — invoked from accept (a fresh client connected).
 *     Wired to `withIdleQuit.markActive()`.
 *   - `onIdle()` — invoked when the registry empties on disconnect. Wired
 *     to `withIdleQuit.markIdle()`.
 *   - `getActivePluginNames()` — surfaced via `cli_status` for UI.
 *   - `getPluginStatus()` — the same, plus the plugins that failed to load and
 *     the cause, so `tribe status` names a disabled plugin instead of omitting it.
 *   - `getCliDaemonExtras()` / `getCliStatusExtras()` — late-bound
 *     introspection that needs runtime knobs (quitTimeout, etc.).
 *   - `suppressWindowMs` — join/leave broadcast window after hot-reload.
 *
 * The dispatcher attaches its connection handler to the bound `socket.server`
 * via `server.on("connection", handler)`.
 */

import { assertSingleStatement } from "@bearly/sqlite"
import { randomUUID, timingSafeEqual } from "node:crypto"
import { type Socket as NetSocket } from "node:net"
import { isAbsolute } from "node:path"
import { createLogger } from "loggily"
import { createEdgeAlertEmitter } from "tribe-wire/lib/alert-observation"
import { DEFAULT_INBOX_WAIT_SESSION, resolveInboxWaitOptions } from "tribe-wire"
import {
  deriveTribePersonaLaunchIdentity,
  formatInstanceId,
  providerLaunchIdOf,
} from "tribe-wire/lib/persona-launch-identity"
import { HAB_ID_TOKEN_ENV, MANAGED_INBOX_TOKEN_REQUIRED, readTokenLaunch } from "tribe-wire/lib/identity-token"
import { HAB_ID_TOKEN_FILE_ENV } from "tribe-wire/lib/hab-session-env"
import { isExplicitTribePersonaName } from "tribe-wire/lib/persona-name"
import {
  createLineParser,
  isRequest,
  makeError,
  makeNotification,
  makeResponse,
  negotiateProtocolVersion,
  supportedProtocolVersionsFromAdvertisement,
  TRIBE_SUPPORTED_PROTOCOL_VERSIONS,
  TRIBE_PROTOCOL_VERSION,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from "tribe-wire/lib/socket"
import { protocolVersionMismatchMessage } from "../../../../wire/src/lib/protocol-mismatch.ts"
import { detectRole, resolveProjectId, type TribeRole } from "tribe-wire/lib/config"
import { deliverResponseThenAcknowledge } from "./deliver-response-then-acknowledge.ts"
import { createTribeContext, type MessageInsertedInfo, type TribeContext } from "../context.ts"
import {
  fetchEvent,
  handleToolCall,
  isRemovedTribeMethod,
  projectMailboxReadIssues,
  projectSessionRowTransport,
  readAttentionProjection,
  readParticipantGrant,
  readUnackedAttentionRows,
  removedTribeMethodMessage,
  TRIBE_COORD_METHODS,
  readSeatTransportFacts,
  resolveRuntimeJoinIdentity,
  type HandlerOpts,
  type ParticipantGrantRecord,
  type ParticipantGrantState,
} from "../handlers.ts"
import { createLifecycleStore } from "../lifecycle-store.ts"
import { readActionableLagRows } from "../health-cadence.ts"
import { emptyFetchReadSelectorRefusal, hasEffectiveFetchReadSelector } from "../fetch-read-selector.ts"
import type { TribePluginHandle } from "../plugin-api.ts"
import { createInboxWaitManager, readInboxWaitWokenBy } from "../inbox-wait.ts"
import {
  countUnackedAttention,
  isTerminalSessionLeftReason,
  logEvent,
  logSessionLeft,
  sendMessage,
} from "../messaging.ts"
import { registerSession, NameConflictError, reapStaleTransportRows, activeLaunchIds } from "../session.ts"
import {
  foreignTransportView,
  judgeLaunchParent,
  judgeLaunchParentSafely,
  readProcessStartTime,
} from "../session-transport-state.ts"
import {
  adoptByPidCwd,
  adoptIdentity,
  isTombstonedSessionName,
  resolveName,
  type PriorSession,
} from "../resolve-name.ts"
import { type RecallConnState } from "../recall-handlers.ts"
import type { BaseTribe } from "./base.ts"
import type { WithBroadcast } from "./with-broadcast.ts"
import type { WithClientRegistry, ClientSession } from "./with-client-registry.ts"
import type { WithConfig } from "./with-config.ts"
import type { WithDaemonContext } from "./with-daemon-context.ts"
import { recordTurnEndReceipt } from "../acted-after.ts"
import type { WithDatabase } from "./with-database.ts"
import type { WithRecall } from "./with-recall.ts"
import type { WithSocketServer } from "./with-socket-server.ts"
import type { DirectDeliveryResolver } from "../delivery-resolution.ts"
import type { DeclaredRoster } from "../membership-declared-roster.ts"
import { STARTUP_SHA, TRIBE_SOURCE_ROOT } from "../code-pin.ts"
import { shouldLogSlowRequest } from "../slow-request-log.ts"
import { derivedLaunchPrefixUpperBound } from "../launch-prefix-range.ts"
import {
  displacementRule,
  sessionAuthority,
  type IdentityVerdict,
  type LoadedIdentityVerifier,
  type SessionAuthority,
} from "../identity-verifier.ts"
import {
  createRegistrationRefusals,
  DUPLICATE_STILL_SAID_EVERY_MS,
  FOREIGN_HABITAT_RULE,
} from "../registration-refusals.ts"
import { failureStackFrames, isClosedDatabaseError } from "./operation-failure.ts"

const log = createLogger("tribe:dispatcher")
// Known non-journal operations only: new routes stay visible until classified.
const QUIET_RECEIPT_METHODS: ReadonlySet<string> = new Set([
  "cli_protocol", // Published version constants.
  "cli_status", // Connected registry snapshot, not message/ball/lifecycle history.
  "cli_daemon", // Process and socket configuration already in memory.
  "subscribe", // Acknowledges subscription; does not replay the journal.
  TRIBE_COORD_METHODS.send, // Message publication, rather than a journal-reading operation.
  TRIBE_COORD_METHODS.debug, // Connected clients and the in-memory cursor map.
])
const IDENTITY_VERIFIER_INCIDENT = { emitter: "wire", subject: "identity-verifier", condition: "fault" } as const

/**
 * hh 43797: the socket errors that mean the peer had already ended its side, so the client closed first. #43790 spelled
 * this event EPIPE; the live socket raises a write after end (ERR_STREAM_WRITE_AFTER_END) for the same close. Both are
 * ordinary — one line at debug — and every other socket error keeps its warning with its code.
 */
const CLIENT_CLOSED_FIRST_ERROR_CODES: ReadonlySet<string> = new Set(["EPIPE", "ERR_STREAM_WRITE_AFTER_END"])

/**
 * 33937: the most rows one bounded log read may ask for. Above it a read is unbounded with extra steps, so the
 * dispatcher refuses rather than let one caller stall the single event loop for every other caller.
 */
export const CLI_LOG_MAX_LIMIT = 5000

export interface DispatcherRuntimeHooks {
  /** Called from accept(). Default: no-op. Wire to withIdleQuit. */
  onActiveClient?: () => void
  /** Called when the registry empties on disconnect. */
  onIdle?: () => void
  /** Plugin names surfaced via cli_status. Default: empty array. */
  getActivePluginNames?: () => string[]
  /**
   * Per-plugin load outcome surfaced via cli_status, INCLUDING plugins that
   * failed to start and why. Default: empty array. Without this a plugin that
   * refused to load is indistinguishable from one that was never configured.
   */
  getPluginStatus?: () => TribePluginHandle[]
  /** Idle-quit delay (seconds) returned by cli_daemon (wire key `quitTimeout`). Default: -1. */
  getIdleQuitAfterSec?: () => number
  /** Clean daemon shutdown for `tribe.stop`. Default: absent — the handler
   * then refuses loudly instead of pretending to stop anything. */
  triggerShutdown?: () => void
  /** Suppress-window for join/leave broadcasts. Default: 10000ms (0 disables). */
  suppressWindowMs?: number
  /** Generic direct-message delivery policy supplied by the composing layer. */
  resolveDelivery?: DirectDeliveryResolver
  /** Exact identities explicitly retired by the composing layer. */
  retiredNames?: ReadonlySet<string>
  /** Hab's declared roster (persona name -> "is this seat expected up"
   *  boolean) as it stands now, supplied by the composing layer so a running
   *  daemon follows the pin file (24660). Absent means no declaration —
   *  membership classification runs unchanged. */
  getExpectedMembers?: () => DeclaredRoster | undefined
  /** The composing layer's identity verifier, loaded at boot (25074 3b). Null or absent: no session is verified,
   *  and every registration is served on its claimed name. */
  identityVerifier?: LoadedIdentityVerifier | null
}

/**
 * Method handler for late-bound JSON-RPC methods (e.g. MCP-spec methods
 * registered by `withMCPServer()`). Returns the result data; the dispatcher
 * wraps it in a JSON-RPC response. Throw to surface a JSON-RPC error.
 */
export type MethodHandler = (params: Record<string, unknown>, ctx: { connId: string }) => unknown | Promise<unknown>

/**
 * Per-name sliding window for user-visible session announcements. The first
 * attempt passes; every attempt re-arms its name, so a seat churning faster
 * than the window stays quiet until a later transition occurs after a full
 * quiet window. Durable lifecycle events are written independently of this
 * broadcast-only throttle.
 */
function createSessionAnnounceGate(windowMs: number): (name: string, nowMs: number) => boolean {
  const lastAttemptByName = new Map<string, number>()
  return (name, nowMs) => {
    if (windowMs <= 0) return true
    // Session names are not a fixed universe. Expire inactive entries on the
    // next announcement so transient/auto-suffixed identities are not retained
    // for the daemon lifetime.
    for (const [candidate, lastAttempt] of lastAttemptByName) {
      if (nowMs - lastAttempt >= windowMs) lastAttemptByName.delete(candidate)
    }
    const lastAttempt = lastAttemptByName.get(name)
    lastAttemptByName.set(name, nowMs)
    return lastAttempt === undefined
  }
}

export interface Dispatcher {
  /** The accept-handler the socket server invokes. */
  handleConnection: (socket: NetSocket) => void
  /** The JSON-RPC method router. Exposed for tests. */
  handleRequest: (req: JsonRpcRequest, connId: string) => Promise<string>
  /**
   * Register a late-bound method handler. Used by surfaces (e.g. MCP server)
   * that need to answer JSON-RPC methods after the dispatcher is built.
   * Late-bound methods are checked BEFORE lore in the default branch, so they
   * never conflict with the explicit `tribe.*` cases above. Re-registration
   * throws.
   */
  register: (method: string, handler: MethodHandler) => void
  /** Answer pending long-polls before the daemon closes client sockets. */
  shutdown: () => void
  /** #43790 — close the request gate before sockets end and the db closes. A request then short-circuits to a
   *  reconnect refusal instead of running a statement against a closing database, and any closed-db error that still
   *  escapes an in-flight handler is attributed to shutdown (INFO) rather than logged as an operation failure. */
  beginShutdown: () => void
  /** Seats by transport from tribe.health's membership projection, for the bridge-lost check (25662). */
  seatTransportFacts: () => ReturnType<typeof readSeatTransportFacts>
}

export interface WithDispatcher {
  readonly dispatcher: Dispatcher
}

/**
 * wire-rename-refuse (@cto 5d2291ef): the only two names a verified persona may hold, structurally and with no seat
 * list. They are the role successor handoff's transitions (pm/@sop/artifacts/work.md § Role Handoffs): verified
 * `<base>/next` may hold `<base>/next` or `<base>`; any other verified `<base>` may hold `<base>` or `<base>/prev`.
 * No other suffix and no chain: `<base>/next` never reaches `<base>/prev`.
 */
function namesHeldByVerifiedPersona(verified: string): readonly [string, string] {
  const successorSuffix = "/next"
  return verified.endsWith(successorSuffix)
    ? [verified, verified.slice(0, -successorSuffix.length)]
    : [verified, `${verified}/prev`]
}

function relPath(p: string): string {
  const cwd = process.cwd()
  return p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : p
}

/** #30968 (@cto 51103f9d): the seats a participant may send to, declared on the tribe service row. */
export const TRIBE_PARTICIPANT_SEATS_ENV = "TRIBE_PARTICIPANT_SEATS"

export function withDispatcher<
  T extends BaseTribe &
    WithConfig &
    WithDatabase &
    WithDaemonContext &
    WithRecall &
    WithClientRegistry &
    WithBroadcast &
    WithSocketServer,
>(hooks: DispatcherRuntimeHooks = {}): (t: T) => T & WithDispatcher {
  return (t) => {
    const { db, stmts, daemonCtx, recall: recallHandlers, registry, broadcast, socket } = t
    const { clients, socketToClient } = registry
    // 33946 / #38997: the ledger of refused registrations that health reports (registration-refusals.ts).
    const registrationRefusals = createRegistrationRefusals(10 * 60_000)
    // A stop outcome may update an incident only from the watch that received
    // this exact notice. Several successors can be notified while the first
    // stop is pending; retain each pair until the watch transport expires.
    const notifiedSuccessorYields = new WeakMap<ClientSession, Set<string>>()
    // A persisted push row from the previous daemon is not a connected consumer.
    db.prepare(
      "UPDATE sessions SET delivery = 'pull', shows_text = 0 WHERE delivery <> 'pull' OR shows_text <> 0",
    ).run()
    const persistDelivery = db.prepare("UPDATE sessions SET delivery = ?, shows_text = ? WHERE id = ?")
    const stopDeliveryProjection = registry.onTransportsChanged((sessionId) => {
      persistDelivery.run(
        registry.getSessionDelivery(sessionId),
        registry.sessionShowsText(sessionId) ? 1 : 0,
        sessionId,
      )
    })
    t.scope.defer(stopDeliveryProjection)
    const onActiveClient = hooks.onActiveClient ?? (() => {})
    const onIdle = hooks.onIdle ?? (() => {})
    const getActivePluginNames = hooks.getActivePluginNames ?? (() => [])
    const getPluginStatus = hooks.getPluginStatus ?? (() => [] as TribePluginHandle[])
    const getIdleQuitAfterSec = hooks.getIdleQuitAfterSec ?? (() => -1)
    const suppressWindowMs = hooks.suppressWindowMs ?? (process.env.TRIBE_NO_SUPPRESS ? 0 : 10_000)
    const sessionAnnounceGate = createSessionAnnounceGate(suppressWindowMs)
    const channelJoinAnnounced = new Set<string>()
    const activeDuplicateJoins = new Set<string>()
    const dispatcherEdgeAlerts = createEdgeAlertEmitter((line) => {
      process.stdout.write(line)
    })
    let identityVerifierFaultIssue: string | null = null
    let tokenlessByLaunchRefusals = { count: 0, last_at: null as string | null, last_launch_id: null as string | null }

    /** 34667 / #31086: a duplicate-join conflict names two generations competing for one seat. Whenever a verified
     *  generation registers and holds the seat alone, emit resolved unconditionally through createEdgeAlertEmitter so
     *  a fresh daemon after restart clears any pre-restart firing alert once and suppresses repeats. */
    function clearEndedDuplicateJoin(client: ClientSession, sid: string | null, gen: number | null): void {
      const owner = t.config.duplicateIncidentOwner
      if (!owner || sid === null || gen === null) return
      const incident = {
        emitter: "wire",
        subject: `duplicate-join-${encodeURIComponent(client.name)}`,
        condition: "conflict",
      } as const
      for (const other of clients.values()) {
        if (other.name !== client.name) continue
        const held = holderIdentity(other.ctx.sessionId)
        if (held.sid !== sid || held.gen !== gen) return
      }
      activeDuplicateJoins.delete(incident.subject)
      const summary = `${client.name}: generation ${gen} holds ${client.name} alone; the duplicate-join conflict ended`
      const emitted = dispatcherEdgeAlerts.emit({
        emitter: incident.emitter,
        subject: incident.subject,
        condition: incident.condition,
        state: "resolved",
        owner,
        summary,
      })
      if (emitted !== null) log.info?.(summary)
    }

    function recordIdentityVerifierFault(verifier: string, cause: string): void {
      const issue = `identity verifier ${verifier} failed: ${cause}`
      if (identityVerifierFaultIssue === issue) return
      dispatcherEdgeAlerts.emit({
        emitter: IDENTITY_VERIFIER_INCIDENT.emitter,
        subject: IDENTITY_VERIFIER_INCIDENT.subject,
        condition: IDENTITY_VERIFIER_INCIDENT.condition,
        state: "firing",
        owner: "@chief",
        summary: issue,
      })
      identityVerifierFaultIssue = issue
    }

    function clearIdentityVerifierFault(): void {
      dispatcherEdgeAlerts.emit({
        emitter: IDENTITY_VERIFIER_INCIDENT.emitter,
        subject: IDENTITY_VERIFIER_INCIDENT.subject,
        condition: IDENTITY_VERIFIER_INCIDENT.condition,
        state: "resolved",
        owner: "@chief",
        summary: "identity verifier repaired",
      })
      identityVerifierFaultIssue = null
    }

    function identityLogFields(client: ClientSession): {
      connection_id: string
      member_id: string
      name: string
      role: TribeRole
      pid: number
      launch_id: string | null
      launch_parent_pid: number | null
    } {
      return {
        connection_id: client.id,
        member_id: client.ctx.sessionId,
        name: client.name,
        role: client.role,
        pid: client.pid,
        launch_id: client.launchId,
        launch_parent_pid: client.launchParentPid,
      }
    }

    function connectionLogIdentity(
      client: ClientSession | undefined,
      connId: string,
    ): ReturnType<typeof identityLogFields> | { connection_id: string } {
      if (!client || client.role === "pending") return { connection_id: connId }
      return identityLogFields(client)
    }

    /** #43790 — set once shutdown begins: gates new requests and tells the catch that a closed-db error is the
     *  expected shutdown race, not a fault. */
    let shuttingDown = false

    function errorCode(error: Error): string {
      const code = (error as NodeJS.ErrnoException).code
      return typeof code === "string" && code.length > 0 ? code : "UNKNOWN"
    }

    const methodHandlers = new Map<string, MethodHandler>()
    function register(method: string, handler: MethodHandler): void {
      if (methodHandlers.has(method)) {
        throw new Error(`Method "${method}" already registered`)
      }
      methodHandlers.set(method, handler)
    }

    function logActivity(type: string, content: string): void {
      sendMessage(daemonCtx, "*", content, type, undefined, undefined, "broadcast", {
        delivery: "pull",
        topic: `daemon:${type}`,
      })
    }

    /** 24284 — the caller's transport is still there to receive the response.
     * The socket is captured when the request arrives and re-read here at
     * acknowledgement time, because the ordinary close handler calls
     * `registry.removeTransport(connId)`: by then `clients.get(connId)` is gone,
     * and a missing entry can no longer tell a dead transport from an
     * identity-only direct call (MCP `tools/call`, tests) that never had one.
     * A call with no transport keeps the existing acknowledgement semantics;
     * only a socket the dispatcher would refuse to write to suppresses an ack,
     * and that is the same `destroyed` flag the response write is gated on. */
    function callerDeliveryAlive(socket: { destroyed?: boolean } | undefined): boolean {
      if (socket === undefined) return true
      return socket.destroyed !== true
    }

    /** 24284 — hold the transport a request arrived on. The socket close handler
     * deletes the registry entry, so liveness must be read from the socket the
     * request came in on, never re-looked-up from `clients` at ack time. */
    function captureCallerTransport(connId: string): { destroyed?: boolean } | undefined {
      return clients.get(connId)?.socket as { destroyed?: boolean } | undefined
    }

    function readInboxStatus(sessionName: string): {
      session: string
      unread_count: number
      /** The ids `unread_count` counts, in attention order (oldest first).
       * Added for the Stop hook, which compares them against the per-pane
       * delivery ledger instead of re-prompting for rows already handed to the
       * pane. A count with no id list would make that comparison silent, so the
       * ids travel with the count they explain (@cto e0b42a6e item 2). */
      unread_ids: string[]
      oldest_unread_age_min: number
      oldest_unread_ts: number
      /** #33867: when this seat last sent a message (live journal). Null when it
       * has none there, which is not the same as never having sent (@cpo/plat). */
      own_send_ts: number | null
      latest_actionable_seq: number | null
      latest_message_id: string | null
      latest_type: string | null
      /** Balls `session` owes from the complete owned set: untaken, or past their deadline (31092). A taken ball
       * stays open and is owed again once the due its TAKING receipt set passes. */
      owed_count: number
      /** Owed alarm (incident) balls from the complete owned set; a quiet incident is not owed. */
      owed_alarm_count: number
      /** Owned alarm (incident) balls that are NOT owed because their quiet-until has
       *  not passed. Named here so a mid-work rescan can see an open incident instead
       *  of reading a clean inbox (#33312); never added to owed_count. */
      acknowledged_incident_count: number
      /** Oldest owed ball from the complete owned set. */
      oldest_owed: {
        id: string
        sender: string
        age_ms: number
        summary: string | null
        alarm: boolean
      } | null
      /** Oldest-first preview (at most 10 rows) of balls `session` owes;
       * the full owned set belongs in `tribe pending`. */
      owed_balls: Array<{
        id: string
        sender: string
        age_ms: number
        summary: string | null
        alarm: boolean
      }>
    } {
      const {
        attentionRows,
        unreadRows,
        untakenPendingBalls,
        owedPendingBalls,
        actionableCount,
        acknowledgedIncidentCount,
      } = readAttentionProjection(daemonCtx, sessionName, Date.now(), 0, DAEMON_HANDLER_OPTS)
      // 38730: the count, the ids that explain it and their age all describe the
      // OWED set. A hand-closed row is still presented by the fetch (29327) but
      // is not unread work, so it must not re-block the Stop hook.
      const oldest = unreadRows[0]
      const latest = unreadRows.at(-1)
      const attentionMessageIds = new Set(attentionRows.map((row) => row.id))
      const oldestTrackedTs = untakenPendingBalls
        .filter((ball) => ball.request_kind !== "incident" && attentionMessageIds.has(ball.message_id))
        .reduce((oldestTs, ball) => Math.min(oldestTs, Date.parse(ball.opened_at)), Number.POSITIVE_INFINITY)
      const unread_count = actionableCount
      const oldestTs = Math.min(oldest?.ts ?? Number.POSITIVE_INFINITY, oldestTrackedTs)
      const oldest_unread_ts = Number.isFinite(oldestTs) ? oldestTs : 0
      const oldest_unread_age_min = oldest_unread_ts > 0 ? Math.floor((Date.now() - oldest_unread_ts) / 60_000) : 0
      const all_owed_balls = owedPendingBalls
        .toSorted((left, right) => right.age_ms - left.age_ms || left.request_id.localeCompare(right.request_id))
        .map((ball) => ({
          id: ball.request_id,
          sender: ball.sender,
          age_ms: ball.age_ms,
          summary: ball.summary,
          alarm: ball.request_kind === "incident",
        }))
      const owed_count = all_owed_balls.length
      const owed_alarm_count = all_owed_balls.filter((ball) => ball.alarm).length
      const oldest_owed = all_owed_balls[0] ?? null
      const owed_balls = all_owed_balls.slice(0, 10)
      const ownSend = stmts.getOwnSendTs.get({ $name: sessionName }) as { ts: number } | null
      return {
        session: sessionName,
        unread_count,
        unread_ids: unreadRows.map((row) => row.id),
        oldest_unread_age_min,
        oldest_unread_ts,
        own_send_ts: ownSend?.ts ?? null,
        latest_actionable_seq: latest?.rowid ?? null,
        latest_message_id: latest?.id ?? null,
        latest_type: latest?.type ?? null,
        owed_count,
        owed_alarm_count,
        acknowledged_incident_count: acknowledgedIncidentCount,
        oldest_owed,
        owed_balls,
      }
    }

    function latestInboxWaitMessage(
      sessionName: string,
      includeCorrelatedReplies: boolean,
      unacknowledgedOnly: boolean,
    ): { rowid: number } | null {
      const params = {
        $name: sessionName,
        $include_correlated_replies: includeCorrelatedReplies ? 1 : 0,
        $unacknowledged_only: unacknowledgedOnly ? 1 : 0,
      }
      const direct = stmts.getLatestInboxWaitMessage.get(params) as { rowid: number } | null
      const tracked = stmts.getLatestTrackedInboxWaitMessage.get({ $name: sessionName }) as {
        rowid: number
      } | null
      if (direct === null) return tracked
      if (tracked === null) return direct
      return direct.rowid >= tracked.rowid ? direct : tracked
    }

    type OperatorCapabilityVerdict = "authorized" | "unconfigured" | "rejected"

    function operatorCapabilityVerdict(value: unknown): OperatorCapabilityVerdict {
      const configured = t.config.operatorCapability?.trim()
      if (!configured) return "unconfigured"
      const supplied = typeof value === "string" ? value : ""
      if (supplied.length !== configured.length) return "rejected"
      return timingSafeEqual(Buffer.from(supplied), Buffer.from(configured)) ? "authorized" : "rejected"
    }

    function requiredNonEmptyString(value: unknown): string | null {
      return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
    }

    type FetchReadArgs = {
      ids?: string[]
      topics?: string[]
      since?: number
      before?: number
      withPeer?: string
      from?: string
      to?: string
      limit?: number
    }

    type AuthenticatedSessionCapability =
      | { kind: "inbox-ack"; limit: unknown; peek: boolean }
      | { kind: "pending-read"; expired: boolean; owed: boolean; staleMs?: number }
      | { kind: "pending-close"; owner: string; close: string | string[]; closeEvidence?: string }
      | { kind: "pending-claim"; claim?: string; unclaim?: string }
      | { kind: "pending-prune"; owner: string; staleMs: number }
      | { kind: "fetch-read"; args: FetchReadArgs }

    type SessionAuthorityResolution =
      | { context: TribeContext }
      | { errorCode: number; errorMessage: string; errorData: Record<string, unknown> }

    function invalidPendingReadFilter(params: Record<string, unknown>): string | undefined {
      if (params.close_evidence !== undefined) {
        return "Authenticated pending read does not accept close evidence"
      }
      if (params.expired !== undefined && typeof params.expired !== "boolean") {
        return "Authenticated pending read filter 'expired' must be boolean"
      }
      if (params.owed !== undefined && typeof params.owed !== "boolean") {
        return "Authenticated pending read filter 'owed' must be boolean"
      }
      if (
        params.stale_ms !== undefined &&
        (typeof params.stale_ms !== "number" || !Number.isFinite(params.stale_ms) || params.stale_ms < 0)
      ) {
        return "Authenticated pending read filter 'stale_ms' must be a finite non-negative number"
      }
      return undefined
    }

    /**
     * 27519 (@cto ruling 1c688dbc) — the authenticated fetch read is SNAPSHOT-
     * ONLY. The live default read is `tribe inbox` / the MCP fetch tool; a
     * selector-less CLI fetch would be a second verb that acknowledges the
     * mailbox (the 21757 hazard — rows marked read that no model saw), and an
     * advance would move the caller's cursor. Both are refused by the daemon's
     * OWN contract, not only by the CLI parser, so no transport can reach the
     * advancing branch. The canonical handleFetch then owns the semantics and
     * returns the same `{error}` the MCP tool does, so the two cannot drift.
     */
    function invalidFetchReadFilter(params: Record<string, unknown>): string | undefined {
      const isStringArray = (value: unknown): value is string[] =>
        Array.isArray(value) && value.every((entry) => typeof entry === "string")
      if (params.ids !== undefined && !isStringArray(params.ids)) {
        return "Authenticated fetch read filter 'ids' must be an array of strings"
      }
      if (params.topics !== undefined && !isStringArray(params.topics)) {
        return "Authenticated fetch read filter 'topics' must be an array of strings"
      }
      if (
        params.since !== undefined &&
        (typeof params.since !== "number" || !Number.isFinite(params.since) || params.since < 0)
      ) {
        return "Authenticated fetch read filter 'since' must be a finite non-negative number"
      }
      if (
        params.before !== undefined &&
        (typeof params.before !== "number" || !Number.isFinite(params.before) || params.before < 0)
      ) {
        return "Authenticated fetch read filter 'before' must be a finite non-negative number"
      }
      for (const key of ["with", "from", "to"] as const) {
        if (params[key] !== undefined && typeof params[key] !== "string") {
          return `Authenticated fetch read filter '${key}' must be a string`
        }
      }
      if (
        params.limit !== undefined &&
        (typeof params.limit !== "number" || !Number.isFinite(params.limit) || params.limit <= 0)
      ) {
        return "Authenticated fetch read filter 'limit' must be a positive finite number"
      }
      for (const key of ["advance", "receipt"] as const) {
        if (Object.prototype.hasOwnProperty.call(params, key)) {
          return `Authenticated fetch read is snapshot-only; '${key}' is not accepted`
        }
      }
      // 28402 — an EFFECTIVE selector, not merely a present key. `topics: []`,
      // `ids: []`, `from: ''`, `to: ''` and `with: ''` are present selectors
      // that select nothing, and accepting one here let the read fall through
      // to the acknowledging default drain, so a fresh unread verdict vanished
      // from the caller's unread view (the 21757 hazard). A present non-empty
      // sibling — `since: 0` counts — makes the read a snapshot on its own, so
      // the empty field beside it stays inert. The refusal lives only at this
      // snapshot-only boundary; the canonical handleFetch keeps its existing
      // MCP semantics for a registered seat's own read (review 2026-10-09).
      const emptySelector = emptyFetchReadSelectorRefusal(params)
      if (emptySelector !== undefined) return emptySelector
      if (!hasEffectiveFetchReadSelector(params)) {
        return "Authenticated fetch read requires a snapshot selector (ids, topics, since, before, with, from, to); the live read is tribe inbox"
      }
      return undefined
    }

    /**
     * Resolve the caller's identity token exactly once for every authenticated
     * one-shot operation. The capability union above is deliberately closed:
     * extending what a one-shot caller may do requires a new typed member and
     * its own boundary test, never a caller-supplied method name.
     */
    type LaunchAuthorityRow = {
      id: string
      name: string
      principal_class: "agent" | "service" | "participant"
      launch_id: string | null
      launch_parent_pid: number | null
    }

    /** One authority decision for lookup, fan-in, one-shot reads, and attributed
     * operations (including the send transaction that creates a ball).
     * A service CLI transport cannot outlive its service owner's authority.
     * Agents intentionally retain disconnected launch recovery.
     */
    function hasLaunchAuthority(session: LaunchAuthorityRow): boolean {
      if (isTombstonedSessionName(session.name)) return false
      if (session.principal_class === "agent") return true
      // #30968 F2: a participant's authority is its verified grant, re-checked at every protected operation
      // (participantOperationGate), never its transport; a one-shot participant is refused before it reaches here.
      if (session.principal_class === "participant") return true
      if (session.principal_class !== "service") throw new Error(`invalid principal class for ${session.name}`)
      if (!registry.hasActiveTransport(session.id)) return false
      return Array.from(clients.values()).some(
        (client) =>
          client.ctx.sessionId === session.id &&
          client.principalClass === "service" &&
          client.launchId === session.launch_id &&
          client.launchParentPid === session.launch_parent_pid &&
          client.pid === session.launch_parent_pid &&
          !client.socket.destroyed,
      )
    }

    type AuthorityRow = LaunchAuthorityRow & {
      role: TribeRole
      domains: string
      claude_session_id: string | null
      claude_session_name: string | null
    }
    const AUTHORITY_ROW_COLUMNS =
      "id, name, role, domains, principal_class, launch_id, launch_parent_pid, claude_session_id, claude_session_name"

    function rejected(reason: string, message: string): Extract<SessionAuthorityResolution, { errorCode: number }> {
      return { errorCode: -32003, errorMessage: message, errorData: { kind: "unauthenticated", reason } }
    }

    /**
     * 25074 3d-3 — one decision for a one-shot caller's authority: its launch's identity token, and nothing else. A
     * verified token resolves the session its registration recorded under the token's sid; the verifier already proved
     * the instance live, so a service needs no connected owner transport beside it. Every other outcome is one named
     * refusal: no token, no verifier, a verifier fault (retryable), an unreadable or contradicted token, or a verified
     * token whose sid has no session yet (retryable: the adapter registers with the token on its next connect).
     *
     * The launcher-minted bearer is gone (@cto 657011c8). An older client may still send it as `authority`: ignored
     * when the token verifies, and named in the refusal only when nothing verifies (rider 1), so a caller learns the
     * credential it carried is no longer accepted rather than seeing it silently dropped.
     */
    type VerifiedOneShotToken = { verdict: Extract<IdentityVerdict, { result: "verified" }> }

    const redactIdentityToken = (message: string, token: string): string =>
      token.length === 0 ? message : message.replaceAll(token, "[redacted identity token]")

    async function verifyOneShotToken(
      value: unknown,
      idToken: unknown,
      connId: string,
    ): Promise<VerifiedOneShotToken | Extract<SessionAuthorityResolution, { errorCode: number }>> {
      const token = requiredNonEmptyString(idToken)
      const verifier = hooks.identityVerifier
      const refuse = (
        refusal: Extract<SessionAuthorityResolution, { errorCode: number }>,
      ): Extract<SessionAuthorityResolution, { errorCode: number }> =>
        requiredNonEmptyString(value) === null
          ? refusal
          : {
              ...refusal,
              errorMessage: `${refusal.errorMessage}; the bearer authority it also carried is no longer accepted`,
              errorData: { ...refusal.errorData, stray_authority: true },
            }
      if (token === null) return refuse(authorityMissing(`this call carries no ${HAB_ID_TOKEN_ENV}`))
      if (!verifier) {
        return refuse(
          authorityMissing(
            `this daemon runs without an identity verifier, so the ${HAB_ID_TOKEN_ENV} cannot be verified`,
          ),
        )
      }
      let verdict: IdentityVerdict
      try {
        verdict = await verifier.verify(token)
      } catch (error) {
        const fault = redactIdentityToken(error instanceof Error ? error.message : String(error), token)
        recordIdentityVerifierFault(verifier.path, fault)
        log.error?.(`identity verifier ${verifier.path} failed on a one-shot caller's token: ${fault}`)
        return refuse(
          rejected(
            "identity-verifier-fault",
            `current session authority could not be evaluated: the identity verifier failed: ${fault}; retry`,
          ),
        )
      }
      if (verdict.result === "verified") clearIdentityVerifierFault()
      switch (verdict.result) {
        case "contradicted":
          return refuse(
            rejected(
              "identity-contradicted",
              `current session authority was rejected: the identity token is contradicted: ${redactIdentityToken(verdict.reason, token)}`,
            ),
          )
        case "unreadable":
          return refuse(
            rejected(
              "identity-token-unreadable",
              `current session authority was rejected: the ${HAB_ID_TOKEN_ENV} is unreadable: ${redactIdentityToken(verdict.reason, token)}`,
            ),
          )
        case "absent":
          return refuse(authorityMissing(`the identity verifier found no identity in the ${HAB_ID_TOKEN_ENV}`))
        case "undecided":
          // No verdict yet, not a broken verifier (28927 pin 4): refuse retryably under its own kind;
          // the probe is still running in the background and no fault is recorded for it.
          log.info?.(
            `identity verdict undecided on a one-shot caller's token (${verdict.reason}); answered retry at once`,
            {
              ...connectionLogIdentity(clients.get(connId), connId),
              caller_identity:
                !clients.has(connId) || clients.get(connId)?.role === "pending" ? "unobserved" : "registered",
              probe_id: verdict.diagnostic?.probeId ?? "unobserved",
            },
          )
          return refuse(
            rejected(
              "identity-undecided",
              `current session authority could not be evaluated: the identity verdict is undecided (${verdict.reason}); retry`,
            ),
          )
        case "verified":
          // #30968 slice A (@cto 7e926481): a participant operates through its registered persistent transport only.
          // A one-shot call (sessionless send, CLI fetch/inbox/pending by token) is refused by name, never half-run.
          if (verdict.kind === "participant") return refuse(participantOneShotRefusal(verdict.actor))
          return { verdict }
        default: {
          const unreachable: never = verdict
          throw new Error(`identity verifier returned an unknown verdict ${JSON.stringify(unreachable)}`)
        }
      }
    }

    function participantOneShotRefusal(actor: string): Extract<SessionAuthorityResolution, { errorCode: number }> {
      return {
        errorCode: -32003,
        errorMessage:
          `current session authority was refused: ${actor} is a participant, and one-shot participants arrive in ` +
          "#30968 slice B; until then a participant operates only through its registered persistent transport " +
          `(the tribe stdio adapter with ${HAB_ID_TOKEN_ENV}_FILE)`,
        errorData: { kind: "unauthenticated", reason: "participant-one-shot-unsupported" },
      }
    }

    async function resolveSessionAuthority(
      value: unknown,
      idToken: unknown,
      connId: string,
    ): Promise<SessionAuthorityResolution> {
      const verified = await verifyOneShotToken(value, idToken, connId)
      return "verdict" in verified ? contextForVerifiedToken(verified.verdict) : verified
    }

    function contextForVerifiedToken(
      verdict: Extract<IdentityVerdict, { result: "verified" }>,
    ): SessionAuthorityResolution {
      // A runtime rename keeps the sid. The actor's own row wins; a sole row under the sid is its renamed session.
      const rows = (
        db
          .prepare(assertSingleStatement(`SELECT ${AUTHORITY_ROW_COLUMNS} FROM sessions WHERE identity_sid = $sid`))
          .all({ $sid: verdict.sid }) as AuthorityRow[]
      ).filter((candidate) => !isTombstonedSessionName(candidate.name))
      const row =
        rows.find((candidate) => candidate.name === verdict.actor) ?? (rows.length === 1 ? rows[0] : undefined)
      if (row === undefined && rows.length > 1) {
        return rejected(
          "identity-ambiguous",
          `current session authority was rejected: ${verdict.actor}'s token is verified, but ${rows.length} ` +
            `sessions are registered under its sid ${verdict.sid} (${rows.map((candidate) => candidate.name).join(", ")}) ` +
            `and none is named ${verdict.actor}; read with --session <name>`,
        )
      }
      if (row === undefined) {
        return rejected(
          "identity-not-registered",
          `current session authority was rejected: ${verdict.actor}'s token is verified, but no session is ` +
            `registered under its sid ${verdict.sid} yet; the adapter registers with the token on its next ` +
            "connect, so retry after it does",
        )
      }
      return contextForAuthorityRow(row)
    }

    /** No verifiable identity: a managed seat inherits the token; a hand session names its seat or sends anonymously. */
    function authorityMissing(why: string): Extract<SessionAuthorityResolution, { errorCode: number }> {
      return {
        errorCode: -32004,
        errorMessage:
          `current session authority is missing: ${why}. A managed seat inherits ${HAB_ID_TOKEN_ENV} from its launch; ` +
          "from a hand session, read with --session <name> or send with --anonymous",
        errorData: { kind: "could-not-evaluate", reason: "session-authority-missing" },
      }
    }

    function contextForAuthorityRow(row: AuthorityRow): SessionAuthorityResolution {
      const domains = JSON.parse(row.domains) as unknown
      if (!Array.isArray(domains) || !domains.every((domain): domain is string => typeof domain === "string")) {
        return {
          errorCode: -32603,
          errorMessage: `stored domains for ${row.name} are invalid`,
          errorData: { kind: "invalid-state", reason: "session-authority-domains-invalid" },
        }
      }
      return {
        context: createTribeContext({
          db,
          stmts,
          sessionId: row.id,
          sessionRole: row.role,
          initialName: row.name,
          domains,
          claudeSessionId: row.claude_session_id,
          claudeSessionName: row.claude_session_name,
          onMessageInserted,
        }),
      }
    }

    async function dispatchAuthenticatedSessionCapability(
      credentials: { readonly authority: unknown; readonly idToken: unknown },
      capability: AuthenticatedSessionCapability,
      connId: string,
      /** 39440 — supplied by the socket path only: mailbox acknowledgements the
       * caller must receive before they retire rows. */
      onDelivered?: (acknowledge: () => void) => void,
    ): Promise<
      | { result: Awaited<ReturnType<typeof handleToolCall>> }
      | { errorCode: number; errorMessage: string; errorData: Record<string, unknown> }
    > {
      const callerSocket = captureCallerTransport(connId)
      const resolution = await resolveSessionAuthority(credentials.authority, credentials.idToken, connId)
      if (!("context" in resolution)) {
        if (capability.kind === "pending-close" || capability.kind === "pending-prune") {
          const closeIds =
            capability.kind === "pending-close"
              ? Array.isArray(capability.close)
                ? capability.close
                : [capability.close]
              : undefined
          const refusalEventId = logEvent(
            daemonCtx,
            "session.capability-refused",
            undefined,
            {
              capability: capability.kind,
              reason: resolution.errorData.reason,
              authority_env: HAB_ID_TOKEN_ENV,
              owner: capability.owner,
              ...(capability.kind === "pending-prune" ? { stale_ms: capability.staleMs } : { attempted_ids: closeIds }),
              pending_mutation: "none",
            },
            { sender: "daemon", ref: closeIds?.[0] },
          )
          return {
            ...resolution,
            errorData: { ...resolution.errorData, refusal_event_id: refusalEventId },
          }
        }
        return resolution
      }
      switch (capability.kind) {
        case "inbox-ack":
          return {
            result: await handleToolCall(
              resolution.context,
              TRIBE_COORD_METHODS.fetch,
              {
                limit: capability.limit,
                advance: capability.peek ? false : undefined,
                receipt: capability.peek ? false : undefined,
              },
              {
                ...DAEMON_HANDLER_OPTS,
                callerDeliveryAlive: () => callerDeliveryAlive(callerSocket),
                ...(onDelivered === undefined ? {} : { onDelivered }),
              },
              connId,
            ),
          }
        case "pending-read":
          return {
            result: await handleToolCall(
              resolution.context,
              TRIBE_COORD_METHODS.pending,
              {
                ...(capability.expired ? { expired: true } : {}),
                ...(capability.owed ? { owed: true } : {}),
                ...(capability.staleMs === undefined ? {} : { stale_ms: capability.staleMs }),
              },
              DAEMON_HANDLER_OPTS,
              connId,
            ),
          }
        case "pending-close":
          return {
            result: await handleToolCall(
              resolution.context,
              TRIBE_COORD_METHODS.pending,
              { owner: capability.owner, close: capability.close, close_evidence: capability.closeEvidence },
              DAEMON_HANDLER_OPTS,
              connId,
            ),
          }
        case "pending-claim":
          return {
            result: await handleToolCall(
              resolution.context,
              TRIBE_COORD_METHODS.pending,
              {
                ...(capability.claim !== undefined ? { claim: capability.claim } : {}),
                ...(capability.unclaim !== undefined ? { unclaim: capability.unclaim } : {}),
              },
              DAEMON_HANDLER_OPTS,
              connId,
            ),
          }
        case "pending-prune":
          return {
            result: await handleToolCall(
              resolution.context,
              TRIBE_COORD_METHODS.pending,
              { owner: capability.owner, prune: true, stale_ms: capability.staleMs },
              DAEMON_HANDLER_OPTS,
              connId,
            ),
          }
        case "fetch-read":
          return {
            result: await handleToolCall(
              resolution.context,
              TRIBE_COORD_METHODS.fetch,
              {
                ...(capability.args.ids === undefined ? {} : { ids: capability.args.ids }),
                ...(capability.args.topics === undefined ? {} : { topics: capability.args.topics }),
                ...(capability.args.since === undefined ? {} : { since: capability.args.since }),
                ...(capability.args.before === undefined ? {} : { before: capability.args.before }),
                ...(capability.args.withPeer === undefined ? {} : { with: capability.args.withPeer }),
                ...(capability.args.from === undefined ? {} : { from: capability.args.from }),
                ...(capability.args.to === undefined ? {} : { to: capability.args.to }),
                ...(capability.args.limit === undefined ? {} : { limit: capability.args.limit }),
              },
              {
                ...DAEMON_HANDLER_OPTS,
                callerDeliveryAlive: () => callerDeliveryAlive(callerSocket),
                ...(onDelivered === undefined ? {} : { onDelivered }),
              },
              connId,
            ),
          }
        default: {
          const unreachable: never = capability
          throw new Error(`unhandled authenticated session capability: ${JSON.stringify(unreachable)}`)
        }
      }
    }

    type InboxTargetResolution =
      | {
          sessionName: string
          launchId?: string
          launchParentPid?: number
          /** The resolved session row, for a launch-scoped read only. */
          sessionRow?: {
            id: string
            name: string
            updated_at: number
            delivery: string
            mailbox_authority_hash: string | null
            identity_sid: string | null
            principal_class: "agent" | "service" | "participant"
            participant_grant: string | null
          }
        }
      | { errorCode: number; errorMessage: string; errorData?: Record<string, unknown> }

    /**
     * Resolve an inbox target from durable daemon authority. Session names are
     * accepted only as explicit operator/read targets; a managed one-shot CLI
     * supplies its launch-scoped correlation id, never mutable name hints from
     * env. The daemon derives the parent-pid half of the authoritative
     * tuple from its own persisted session row and fails closed on ambiguity.
     */
    async function resolveInboxTarget(
      params: Record<string, unknown>,
      opts: { mode: "launch" } | { mode: "explicit"; defaultSession?: string },
      connId: string,
    ): Promise<InboxTargetResolution> {
      const hasSession = Object.prototype.hasOwnProperty.call(params, "session")
      const hasLaunchId = Object.prototype.hasOwnProperty.call(params, "launch_id")
      const hasLaunchParentPid = Object.prototype.hasOwnProperty.call(params, "launch_parent_pid")
      const hasLaunchParentPids = Object.prototype.hasOwnProperty.call(params, "launch_parent_pids")
      const hasPersona = Object.prototype.hasOwnProperty.call(params, "persona")
      if (opts.mode === "explicit") {
        if (hasLaunchId || hasLaunchParentPid || hasLaunchParentPids) {
          return { errorCode: -32602, errorMessage: "Explicit inbox request accepts session, not launch identity" }
        }
        if (hasSession) return { sessionName: String(params.session) }
        if (opts.defaultSession !== undefined) return { sessionName: opts.defaultSession }
        return { errorCode: -32602, errorMessage: "Explicit inbox request requires session" }
      }

      // A by-launch read is an authenticated self-read. The token's verified sid and registered session select the
      // target; the caller's launch_id is only a consistency check until old callers stop sending it.
      if (requiredNonEmptyString(params.id_token) === null) {
        const requestedLaunchId = requiredNonEmptyString(params.launch_id)
        // Only repeat a known launch identity in health. This field is caller-controlled;
        // an arbitrary value could itself contain bearer bytes.
        const knownLaunchId =
          requestedLaunchId !== null &&
          Array.from(clients.values()).some(
            (client) =>
              client.launchId !== null &&
              (client.launchId === requestedLaunchId || providerLaunchIdOf(client.launchId) === requestedLaunchId),
          )
            ? requestedLaunchId
            : null
        tokenlessByLaunchRefusals = {
          count: tokenlessByLaunchRefusals.count + 1,
          last_at: new Date().toISOString(),
          last_launch_id: knownLaunchId,
        }
        return {
          errorCode: -32004,
          errorMessage: `Managed inbox refused: ${MANAGED_INBOX_TOKEN_REQUIRED}`,
          errorData: { kind: "could-not-evaluate", reason: "session-authority-missing" },
        }
      }
      const verified = await verifyOneShotToken(undefined, params.id_token, connId)
      if (!("verdict" in verified)) return verified
      const verifiedSid = verified.verdict.sid

      if (hasSession || hasLaunchParentPid || hasLaunchParentPids) {
        return {
          errorCode: -32602,
          errorMessage: "Managed inbox request accepts a token and launch_id, not a session or parent identity",
        }
      }
      if (!hasLaunchId) {
        return { errorCode: -32602, errorMessage: "Managed inbox request requires a non-empty launch_id" }
      }

      const launchId = String(params.launch_id ?? "").trim()
      if (launchId.length === 0) {
        return {
          errorCode: -32602,
          errorMessage: "Managed inbox request requires a non-empty launch_id",
        }
      }
      // legacy wire/storage spelling of instanceId
      const personaLaunchKey = deriveTribePersonaLaunchIdentity(verified.verdict.actor, verifiedSid).providerLaunchKey
      if (launchId !== verifiedSid && launchId !== personaLaunchKey) {
        const claimedSid = providerLaunchIdOf(launchId)
        const claimedDerivedPrefix = `${claimedSid}::`
        const claimedVerifiedPrefix = `${claimedSid}@`
        const claimedDerivedUpper = derivedLaunchPrefixUpperBound(claimedDerivedPrefix)
        const claimedVerifiedUpper = derivedLaunchPrefixUpperBound(claimedVerifiedPrefix)
        if (claimedDerivedUpper !== null && claimedVerifiedUpper !== null) {
          const targetRows = stmts.getSessionsByProviderLaunchId.all({
            $launch_id: claimedSid,
            $derived_prefix: claimedDerivedPrefix,
            $derived_prefix_upper: claimedDerivedUpper,
            $verified_prefix: claimedVerifiedPrefix,
            $verified_prefix_upper: claimedVerifiedUpper,
          }) as Array<LaunchAuthorityRow & { name: string }>
          const rightful = targetRows.filter(hasLaunchAuthority)
          const exact = rightful.filter((row) => row.launch_id === launchId)
          const target = exact.length === 1 ? exact[0] : rightful.length === 1 ? rightful[0] : undefined
          if (target !== undefined && (claimedSid !== verifiedSid || target.name !== verified.verdict.actor)) {
            recordRegisterRefusal(target.id, {
              kind: "foreign-identity-transport",
              claimed: verified.verdict.actor,
              launch_id: provenInstanceId(verified.verdict.sid, verified.verdict.gen),
              pid: clients.get(connId)?.pid ?? 0,
            })
          }
        }
        return {
          errorCode: -32003,
          errorMessage: `Managed inbox refused: launch_id ${launchId} is not this token's verified sid or persona launch ${verifiedSid}`,
          errorData: { kind: "unauthenticated", reason: "identity-sid-mismatch" },
        }
      }
      const authority = contextForVerifiedToken(verified.verdict)
      if (!("context" in authority)) return authority
      const derivedPrefix = `${verifiedSid}::`
      const derivedPrefixUpper = derivedLaunchPrefixUpperBound(derivedPrefix)
      // A verified session is keyed by its provider launch, `<sid>@<gen>`, whether the caller's environment carries
      // that bare launch id (a seat) or its persona form `<launch>::<persona>` (a hab job's one-shot).
      const verifiedPrefix = `${verifiedSid}@`
      const verifiedPrefixUpper = derivedLaunchPrefixUpperBound(verifiedPrefix)
      if (derivedPrefixUpper === null || verifiedPrefixUpper === null) {
        // Unreachable: launchId is non-empty above, so the prefix is too. A
        // null bound would silently widen or void the range, so refuse rather
        // than run a query whose result would not mean what it claims.
        return { errorCode: -32602, errorMessage: "Managed inbox request requires a non-empty launch_id" }
      }
      const launchSessions = stmts.getSessionsByProviderLaunchId.all({
        $launch_id: verifiedSid,
        $derived_prefix: derivedPrefix,
        $derived_prefix_upper: derivedPrefixUpper,
        $verified_prefix: verifiedPrefix,
        $verified_prefix_upper: verifiedPrefixUpper,
      }) as Array<
        LaunchAuthorityRow & {
          updated_at: number
          delivery: string
          mailbox_authority_hash: string | null
          identity_sid: string | null
          participant_grant: string | null
        }
      >
      const routableLaunchSessions = launchSessions.filter(hasLaunchAuthority)
      const persona = hasPersona && typeof params.persona === "string" ? params.persona.trim() : ""
      if (hasPersona && persona.length === 0) {
        return { errorCode: -32602, errorMessage: "Managed inbox persona must be a non-empty string" }
      }
      // A launch can host distinct bridges. The verified token's registered session selects exactly one;
      // the caller's persona remains only a syntax-checked hint, including after a runtime rename.
      const resolvedLaunchSessions = routableLaunchSessions.filter(
        (session) => session.id === authority.context.sessionId,
      )
      const launchSession = resolvedLaunchSessions[0]
      if (resolvedLaunchSessions.length !== 1 || launchSession === undefined) {
        return {
          errorCode: -32003,
          // 25074 (@cto P4): a launch whose every stored session has lost its owner transport (a service after a
          // wire restart, before it re-registers) is typed, so a caller retries after re-registering rather than
          // matching this message's prose.
          ...(routableLaunchSessions.length === 0 && launchSessions.length > 0
            ? {
                errorData: {
                  kind: "launch-unroutable",
                  reason: "owner-transport-disconnected",
                  stored: launchSessions.length,
                },
              }
            : {}),
          errorMessage:
            `Inbox launch identity resolved to ${routableLaunchSessions.length} sessions (${launchSessions.length} stored)` +
            (persona.length > 0 ? `; persona ${persona} matched ${resolvedLaunchSessions.length}` : "") +
            "; exactly one routable session is required",
        }
      }
      if (launchSession.launch_id === null) {
        return { errorCode: -32003, errorMessage: "Inbox launch identity has no authoritative launch id" }
      }
      if (!Number.isSafeInteger(launchSession.launch_parent_pid) || Number(launchSession.launch_parent_pid) <= 0) {
        return { errorCode: -32003, errorMessage: "Inbox launch identity has no authoritative parent pid" }
      }
      return {
        sessionName: launchSession.name,
        launchId: launchSession.launch_id,
        launchParentPid: Number(launchSession.launch_parent_pid),
        sessionRow: {
          id: launchSession.id,
          name: launchSession.name,
          updated_at: launchSession.updated_at,
          delivery: launchSession.delivery,
          mailbox_authority_hash: launchSession.mailbox_authority_hash,
          identity_sid: launchSession.identity_sid,
          principal_class: launchSession.principal_class,
          participant_grant: launchSession.participant_grant,
        },
      }
    }

    const inboxWait = createInboxWaitManager(
      readInboxStatus,
      (sessionName) => readAttentionProjection(daemonCtx, sessionName, Date.now(), 0, DAEMON_HANDLER_OPTS).attention,
      (sessionName, wakeOnCorrelatedReply) => {
        const latest = latestInboxWaitMessage(sessionName, wakeOnCorrelatedReply, false)
        return latest?.rowid ?? 0
      },
      (sessionName, wakeOnCorrelatedReply) => {
        const current = latestInboxWaitMessage(sessionName, wakeOnCorrelatedReply, true)
        return current?.rowid ?? 0
      },
      (sessionName, seq, wakeOnCorrelatedReply) => readInboxWaitWokenBy(stmts, sessionName, seq, wakeOnCorrelatedReply),
    )
    const previousOnMessageInserted = daemonCtx.onMessageInserted
    const onMessageInserted = (info: MessageInsertedInfo) => {
      previousOnMessageInserted?.(info)
      inboxWait.onMessageInserted(info)
    }
    daemonCtx.onMessageInserted = onMessageInserted

    /** In-memory per-session lifecycle-snapshot cache. Last-write-wins;
     *  lost on daemon restart by design (sessions re-publish on the next
     *  state transition). Wired via `getLifecycleStore` so direct-handler
     *  callers (smoke harness, tests) can opt out by omitting the
     *  accessor. See `@km/infra/15630-stuck-agent-observability` § S4. */
    const lifecycleStore = createLifecycleStore()

    /**
     * Project participating sessions, not transport sockets. One managed
     * provider launch can hold several MCP transports that intentionally fan
     * into the same durable session id; exposing each socket as a session made
     * those healthy transports look like duplicate/stale role registrations.
     */
    function canonicalSessionRows(now: number) {
      const members = registry.getActiveSessionInfo()
      const transportsBySession = new Map<string, ClientSession[]>()
      for (const client of clients.values()) {
        if (client.role !== "member") continue
        const id = client.ctx.sessionId
        const transports = transportsBySession.get(id)
        if (transports) transports.push(client)
        else transportsBySession.set(id, [client])
      }

      const parentMap = new Map<string, string>()
      for (const member of members) {
        if (member.claudeSessionId && !parentMap.has(member.claudeSessionId)) {
          parentMap.set(member.claudeSessionId, member.name)
        }
      }

      return members.map((member) => {
        const transports = transportsBySession.get(member.id) ?? []
        const representative = transports.find((client) => client.pid === member.pid) ?? transports[0]
        const lastActivityAt = transports.reduce(
          (latest, client) => Math.max(latest, client.lastActivityAt),
          member.registeredAt,
        )
        const parent = member.claudeSessionId ? parentMap.get(member.claudeSessionId) : undefined
        return {
          id: member.id,
          name: member.name,
          role: member.role,
          domains: [...new Set(transports.flatMap((client) => client.domains))],
          pid: member.pid,
          transportPids: member.transportPids,
          transportCount: member.transportPids.length,
          project: member.cwd,
          projectName: representative?.projectName,
          projectId: representative?.projectId,
          claudeSessionId: member.claudeSessionId,
          peerSocket: representative?.peerSocket ?? null,
          connectedAt: member.registeredAt,
          uptimeMs: now - member.registeredAt,
          idleMs: now - lastActivityAt,
          cwd: member.cwd,
          source: "daemon" as const,
          conn: representative?.conn,
          resources: [] as string[],
          parent: parent && parent !== member.name ? parent : undefined,
          lifecycle: lifecycleStore.get(member.name) ?? null,
          protocol_versions: [...new Set(transports.flatMap((client) => client.protocolVersion ?? []))].sort(
            (a, b) => b - a,
          ),
          version_state: transports.some(
            (client) => typeof client.protocolVersion === "number" && client.protocolVersion < TRIBE_PROTOCOL_VERSION,
          )
            ? ("version-degraded" as const)
            : transports.some((client) => typeof client.protocolVersion === "number")
              ? ("current" as const)
              : ("version-unknown" as const),
        }
      })
    }

    /**
     * Attention-recovery nudge (19442, 21757) — when handleJoin / handleRename
     * detects unacknowledged attention directs waiting in the claimed name's
     * durable mailbox, fire an MCP `wakeup` notification at the claiming
     * session's live socket so push-mode clients drain immediately instead of
     * waiting for the next turn-start `tribe.fetch` (whose default drain
     * injects + acknowledges the recovered attention). Pull-mode clients
     * pick them up on their next poll regardless — the wakeup is
     * opportunistic, not load-bearing.
     */
    function notifyWakeupForReplay(sessionId: string, claimedName: string, targetConnId?: string): void {
      let connId: string | undefined = targetConnId
      if (connId !== undefined) {
        const client = clients.get(connId)
        if (!client || client.ctx.sessionId !== sessionId || client.delivery !== "push") {
          connId = undefined
        }
      }
      if (connId === undefined) {
        for (const [cid, c] of clients) {
          if (c.ctx.sessionId === sessionId && c.delivery === "push") {
            connId = cid
            break
          }
        }
      }
      if (!connId) return
      const tail = stmts.getMessageTailSeq.get() as { seq: number } | null
      broadcast.pushToClient(connId, "wakeup", {
        latest_seq: tail?.seq ?? null,
        reason: "actionable-recovery",
        claimed_name: claimedName,
      })
    }

    const reapStaleTransports = (dryRun = false) => {
      const nowMs = Date.now()
      const report = reapStaleTransportRows(db, {
        nowMs,
        hasActiveTransport: (sessionId) => registry.hasActiveTransport(sessionId),
        isReconnectGraceProtected: (sessionId) => registry.isReconnectGraceProtected(sessionId, nowMs),
        getActiveLaunchIds: () => activeLaunchIds(registry.getActiveSessionInfo()),
        judgeLaunchParent: judgeLaunchParentSafely,
        onOwnerGoneReap: (row) =>
          logSessionLeft(daemonCtx, {
            memberId: row.memberId,
            name: row.name,
            role: row.role,
            domains: row.domains,
            launchId: row.launchId,
            launchParentPid: row.launchParentPid,
            reason: "reaped-parent-gone",
            launchParentComparison: row.comparison,
          }),
        ...(dryRun ? { dryRun: true } : {}),
      })
      registry.forgetTransportSessions(report.reaped_sessions.map((session) => session.member_id))
      return report
    }

    /** No-op handler opts for daemon-side tool calls. */
    const DAEMON_HANDLER_OPTS = {
      cleanup: () => {},
      userRenamed: false,
      setUserRenamed: () => {},
      getActiveSessionIds: () => registry.getActiveSessionIds(),
      hasActiveTransport: (sessionId: string) => registry.hasActiveTransport(sessionId),
      // 34069 — the same grace rule the reap sweep uses, wired into the opts that
      // serve `tribe health`, so the report cannot call a held row litter.
      isReconnectGraceProtected: (sessionId: string) => registry.isReconnectGraceProtected(sessionId, Date.now()),
      startupReconnectGraceRemainingMs: (nowMs: number) => registry.startupReconnectGraceRemainingMs(nowMs),
      getActiveSessionInfo: () => registry.getActiveSessionInfo(),
      // 29686 (@cto ruling 1): the store holds the last register refusal, and the wire's `foreign_transport` is
      // DERIVED from it, so a reader of that field sees exactly the shape it saw before this change.
      getLastRefusal: (sessionId: string) => registry.getRegisterRefusal(sessionId),
      getForeignIdentityTransport: (sessionId: string) => foreignTransportView(registry.getRegisterRefusal(sessionId)),
      getLifecycleStore: () => lifecycleStore,
      inboxWait,
      notifyWakeupForReplay,
      reapStaleTransports,
      resolveDelivery: hooks.resolveDelivery,
      retiredNames: hooks.retiredNames,
      getExpectedMembers: hooks.getExpectedMembers,
      recallVaultRefusal: t.config.vaultDbRefusal ?? null,
      identityVerifierPath: hooks.identityVerifier?.path ?? null,
      identityVerifierSuppliesGen: hooks.identityVerifier ? hooks.identityVerifier.suppliesGen : null,
      getIdentityVerifierFault: () => identityVerifierFaultIssue,
      getTokenlessByLaunchRefusals: () => tokenlessByLaunchRefusals,
      // tribe.stop actuator — absent (handler refuses loudly) unless the
      // composing daemon supplied its shutdown.
      triggerStop: hooks.triggerShutdown,
      getDebugState: () => ({
        clients: Array.from(clients.values()).map((c) => ({
          member_id: c.ctx.sessionId,
          name: c.name,
          role: c.role,
          pid: c.pid,
          launch_id: c.launchId,
          launch_parent_pid: c.launchParentPid,
          registeredAt: c.registeredAt,
        })),
        members: registry.getActiveSessionInfo().map((member) => ({
          member_id: member.id,
          name: member.name,
          launch_id: member.launchId,
          launch_parent_pid: member.launchParentPid,
          transport_pids: member.transportPids,
        })),
        cursors: db.prepare("SELECT id, name, last_delivered_ts, last_delivered_seq FROM sessions").all() as Array<{
          id: string
          name: string
          last_delivered_ts: number | null
          last_delivered_seq: number | null
        }>,
      }),
    } as const satisfies HandlerOpts

    function deduplicateName(name: string): string {
      const live = Array.from(clients.values())
      const holder = live.find((c) => c.name === name)
      if (!holder) return name
      // No silent fallback. Surface the conflict so the caller picks a fresh
      // name explicitly. The connected-clients map proves the conflict; the
      // holder PID is diagnostic metadata only and must not be reused as
      // disconnected-owner identity by callers.
      const connectedNames = live.map((c) => c.name).sort()
      throw new NameConflictError(name, connectedNames, holder.pid || null)
    }

    /** 29686 (@cto ruling 2): every register refusal names its KIND, because the one write path stores that kind as
     *  the last refusal's `kind` on the presented name's newest row. */
    type RegistrationRefusal = { readonly message: string; readonly data: { kind: string } & Record<string, unknown> }
    type PersonaTokenDefect = "missing" | "malformed" | "absent"

    /** The session's own stored label (#43635: the one label) when it is one of the verified persona's two names. */
    function savedExemptName(sessionId: string, allowed: readonly string[]): string | null {
      const row = db.prepare("SELECT name FROM sessions WHERE id = ?").get(sessionId) as { name: string } | null
      return row !== null && allowed.includes(row.name) ? row.name : null
    }

    /** The participant namespace (`@ext/<slug>`): an outside principal hab does not launch, so `launch through hab`
     *  is not its cure and would send it down a path it cannot take (#38632). */
    const PARTICIPANT_NAME_PREFIX = "@ext/"

    function missingPersonaTokenRefusal(claimed: string, reason: PersonaTokenDefect, action: string) {
      const cure = claimed.startsWith(PARTICIPANT_NAME_PREFIX)
        ? `${claimed} is a participant, not a hab seat: declare it under \`participants\` in the habitat file, run ` +
          `\`hab participant mint ${claimed}\`, and start its adapter with ${HAB_ID_TOKEN_FILE_ENV}=<the file mint ` +
          `prints> and --name ${claimed}, since an adapter presents a participant token only under a launch name`
        : "launch through hab so the token reaches this process, or join without a persona name"
      const message = `${action} refused: explicit persona ${claimed} has a ${reason} ${HAB_ID_TOKEN_ENV}; ${cure}`
      broadcast.log(`tribe:dispatcher: ${message}`, "health:identity-token-missing")
      return { message, data: { kind: "identity-token-missing", claimed, reason } } as const
    }

    /** 25074 3b, 26524 — verify a register's identity token through the composing layer's verifier. A managed
     *  daemon refuses an explicit persona with no usable token; standalone, bare and unnamed joins stay claimed.
     *  A cryptographically unreadable token still uses the existing claimed fallback. */
    async function verifyRegistrationIdentity(
      token: string | null,
      requestedName: unknown,
    ): Promise<
      | {
          readonly sid: string | null
          readonly gen: number | null
          /** The verified persona; present exactly when `sid` is, and equal to the register's requested name. */
          readonly actor?: string
          /** #30968: the verified principal kind; absent for an agent. */
          readonly kind?: "service" | "participant"
          /** #30968: a participant token's expiry, epoch seconds. */
          readonly exp?: number
          readonly habitatRoot?: string
          readonly observedAgPid?: number
          readonly observedAgStartTime?: string
          readonly personaTokenDefect?: PersonaTokenDefect
        }
      | { readonly refusal: RegistrationRefusal }
    > {
      const verifier = hooks.identityVerifier
      const claimed = typeof requestedName === "string" ? requestedName : "(no name)"
      const managedPersona = !!verifier && isExplicitTribePersonaName(claimed)
      const refuseMissingPersonaToken = (reason: PersonaTokenDefect) => ({
        refusal: missingPersonaTokenRefusal(claimed, reason, "register"),
      })
      if (token === null) {
        return managedPersona
          ? refuseMissingPersonaToken("missing")
          : { sid: null, gen: null, personaTokenDefect: "missing" }
      }
      if (!verifier) return { sid: null, gen: null }
      const malformedToken = readTokenLaunch({ [HAB_ID_TOKEN_ENV]: token }).malformedToken !== null
      if (managedPersona && malformedToken) {
        return refuseMissingPersonaToken("malformed")
      }
      let verdict: IdentityVerdict
      try {
        verdict = await verifier.verify(token)
      } catch (error) {
        const fault = redactIdentityToken(error instanceof Error ? error.message : String(error), token)
        recordIdentityVerifierFault(verifier.path, fault)
        log.error?.(`identity verifier ${verifier.path} failed on the token ${claimed} presented: ${fault}`)
        return {
          refusal: {
            message: `register refused: the identity verifier failed on the token ${claimed} presented: ${fault}`,
            data: { kind: "identity-verifier-fault", verifier: verifier.path },
          },
        }
      }
      if (verdict.result === "verified") clearIdentityVerifierFault()
      switch (verdict.result) {
        case "verified":
          if (verdict.actor === requestedName) {
            return {
              sid: verdict.sid,
              gen: verdict.gen ?? null,
              actor: verdict.actor,
              ...(verdict.kind === undefined ? {} : { kind: verdict.kind }),
              ...(verdict.exp === undefined ? {} : { exp: verdict.exp }),
              ...(verdict.habitatRoot === undefined ? {} : { habitatRoot: verdict.habitatRoot }),
              ...(verdict.observedAgPid === undefined
                ? {}
                : { observedAgPid: verdict.observedAgPid, observedAgStartTime: verdict.observedAgStartTime }),
              ...(malformedToken && { personaTokenDefect: "malformed" as const }),
            }
          }
          return {
            refusal: {
              message: `register refused: this transport claims ${claimed}, but its identity token names ${verdict.actor}`,
              data: { kind: "identity-name-mismatch", claimed, actor: verdict.actor },
            },
          }
        case "contradicted":
          return {
            refusal: {
              message: `register refused: the identity token ${claimed} presented is contradicted: ${redactIdentityToken(verdict.reason, token)}`,
              data: {
                kind: "identity-contradicted",
                claimed,
                reason: redactIdentityToken(verdict.reason, token),
                ...(verdict.rule === undefined ? {} : { rule: verdict.rule }),
              },
            },
          }
        case "unreadable":
          log.warn?.(
            `register: ${claimed}'s identity token is unreadable (${redactIdentityToken(verdict.reason, token)}); not verified`,
          )
          return { sid: null, gen: null, ...(malformedToken && { personaTokenDefect: "malformed" as const }) }
        case "absent":
          return managedPersona
            ? refuseMissingPersonaToken("absent")
            : { sid: null, gen: null, personaTokenDefect: malformedToken ? "malformed" : "absent" }
        case "undecided":
          // No verdict yet, not a broken verifier (28927 pin 4): refuse retryably under its own kind;
          // the probe is still running in the background and no fault is recorded for it.
          log.info?.(
            `identity verdict undecided on the token ${claimed} presented (${verdict.reason}); refused retry at once`,
          )
          return {
            refusal: {
              message: `register refused: the identity verdict for the token ${claimed} presented is undecided (${verdict.reason}); retry`,
              data: { kind: "identity-undecided" },
            },
          }
      }
    }

    // ---------------------------------------------------------------------------------------------------------------
    // #30968 slice A — participant principals (plan r2.1, rulings 3-5; @cto 7e926481).
    //
    // A participant is a declared outside principal whose Hab grant the injected verifier judges. It registers over a
    // persistent transport (the beorn-mac stdio adapter over SSH); its row is keyed `<sid>@<gen>` with no launch parent
    // (F3), selected by (sid, gen, actor), and every protected call it makes re-verifies the token its transport
    // registered with (ruling 4). Its row records the verifier's last verdict (F4b), which the mailbox-read
    // capability projects.
    // ---------------------------------------------------------------------------------------------------------------

    type ParticipantRegisterFields = {
      readonly delivery: "push" | "pull"
      readonly showsText: boolean
      readonly filterMode: SessionFilterMode | undefined
      readonly claudeSessionId: string | null
      readonly claudeSessionName: string | null
      readonly identityToken: string | null
      readonly adapterExitRecord: string | null
      readonly negotiatedProtocolVersion: number | null
    }

    /** Write the participant row's last verifier verdict (F4b); `exp` carries forward from the last verified one. */
    function recordParticipantGrant(
      sessionId: string,
      state: ParticipantGrantState,
      detail: { readonly exp?: number; readonly reason?: string } = {},
    ): void {
      const prior = db.prepare("SELECT participant_grant FROM sessions WHERE id = ?").get(sessionId) as {
        participant_grant: string | null
      } | null
      const exp = detail.exp ?? readParticipantGrant(prior?.participant_grant ?? null)?.exp
      const record: ParticipantGrantRecord = {
        state,
        checked_at: new Date().toISOString(),
        ...(exp === undefined ? {} : { exp }),
        ...(detail.reason === undefined ? {} : { reason: detail.reason }),
      }
      db.prepare("UPDATE sessions SET participant_grant = ? WHERE id = ?").run(JSON.stringify(record), sessionId)
    }

    function registerParticipant(
      id: number | string,
      connId: string,
      p: Record<string, unknown>,
      identity: {
        readonly sid: string | null
        readonly gen: number | null
        readonly actor?: string
        readonly exp?: number
        readonly habitatRoot?: string
      },
      fields: ParticipantRegisterFields,
    ): string {
      const presented = typeof p.name === "string" ? p.name : "(no name)"
      const clientPid = Number(p.pid ?? 0)
      const refuse = (kind: string, message: string, extra: Record<string, unknown> = {}, target?: string): string => {
        log.warn?.(message)
        return refuseRegister(
          id,
          presented,
          { message, data: { kind, claimed: presented, ...extra } },
          { target, launch_id: provenInstanceId(identity.sid, identity.gen), pid: clientPid },
        )
      }
      const { sid, gen, actor, exp } = identity
      // verifyRegistrationIdentity proved actor === the requested name; the contract proved exp for this kind.
      if (sid === null || actor === undefined || exp === undefined) {
        throw new Error(`participant verdict for ${presented} reached registration without sid, actor or exp`)
      }
      const instance = proveInstanceId(sid, gen)
      if ("defect" in instance || gen === null) {
        return refuse(
          "identity-verdict-without-gen",
          `register refused: ${actor}'s participant token verified, but the verdict proves no usable instance — ` +
            ("defect" in instance ? instance.defect : "it carries no gen"),
        )
      }
      const launchId = instance.launch_id
      // F3: sessions.pid stays NOT NULL; the registering caller's pid is recorded as information only.
      if (!Number.isSafeInteger(clientPid) || clientPid <= 0) {
        return makeError(id, -32602, "a participant register requires its own positive integer pid")
      }
      if (exp * 1000 <= Date.now()) {
        return refuse(
          "participant-grant-expired",
          `register refused: ${actor}'s participant token expired at ${new Date(exp * 1000).toISOString()}; ` +
            "mint a fresh one with hab participant mint",
          { reason: "participant-grant-expired" },
        )
      }
      // F6: the name names one principal for good, and one grant names one name. A row of this name under another
      // sid, or a row of this sid under another name, is a different principal: refused, the row untouched.
      const rows = db
        .prepare(
          "SELECT id, name, principal_class, identity_sid, identity_gen FROM sessions WHERE name = ? OR identity_sid = ?",
        )
        .all(actor, sid) as Array<{
        id: string
        name: string
        principal_class: string
        identity_sid: string | null
        identity_gen: number | null
      }>
      const foreign = rows.find(
        (row) =>
          (row.name === actor && (row.identity_sid !== sid || row.principal_class !== "participant")) ||
          (row.name !== actor && row.identity_sid === sid),
      )
      if (foreign !== undefined) {
        return refuse(
          "participant-principal-conflict",
          foreign.name === actor
            ? `register refused: ${actor} is held by another principal (session ${foreign.id}, ` +
                `${foreign.identity_sid === null ? "claimed" : `sid ${foreign.identity_sid}`}, ${foreign.principal_class}); ` +
                "a participant never takes over a name another principal holds, and its row is untouched"
            : `register refused: ${actor}'s grant ${sid} is already registered as ${foreign.name}; ` +
                "one grant names one participant, and that row is untouched",
          { reason: "participant-principal-conflict", holder: foreign.name },
          foreign.id,
        )
      }
      const row = rows.find((candidate) => candidate.name === actor)
      const heldGen = row?.identity_gen ?? null
      if (row !== undefined && heldGen !== null && gen < heldGen) {
        return refuse(
          "foreign-identity-transport",
          `register refused: ${actor} generation ${gen} is older than its registered generation ${heldGen}; ` +
            "a replaced participant token never displaces its successor",
          {
            reason: "identity-generation-stale",
            transport: { name: actor, gen },
            holder: { name: actor, gen: heldGen },
          },
          row.id,
        )
      }
      const superseding = row !== undefined && heldGen !== null && gen > heldGen
      const liveHolders = Array.from(clients.values()).filter(
        (client) => client.id !== connId && client.name === actor && client.role !== "pending",
      )
      if (superseding) {
        // A higher generation of the same grant supersedes the lower one: its transports are retired, the row and
        // mailbox stay the same principal's.
        for (const holder of liveHolders) {
          logEvent(holder.ctx, "session.superseded", undefined, {
            name: actor,
            old_pid: holder.pid,
            new_pid: clientPid,
            reason: `participant grant generation ${gen} supersedes ${String(heldGen)} (30968)`,
          })
          retireReplacedClient(holder, "identity-displacement")
        }
      }
      const fanInHolder = superseding ? undefined : liveHolders.find((holder) => holder.ctx.sessionId === row?.id)
      let role = detectRole(db, { role: p.role as string | undefined })
      if (role === "daemon" || role === "pending") role = "member"
      const project = String(p.project ?? process.cwd())
      const projectName = String(p.projectName ?? project.split("/").pop() ?? "unknown")
      const projectId = String(p.projectId ?? resolveProjectId(project))
      const domains = (p.domains as string[]) ?? []
      const token = p.idToken as string
      let ctx: TribeContext
      if (fanInHolder !== undefined) {
        // The same (sid, gen, actor) registering again is idempotent: the same row, refreshed, one more transport.
        ctx = fanInHolder.ctx
        db.prepare("UPDATE sessions SET pid = ?, verified_id_token = ?, updated_at = ? WHERE id = ?").run(
          clientPid,
          token,
          Date.now(),
          ctx.sessionId,
        )
      } else {
        ctx = createTribeContext({
          db,
          stmts,
          sessionId: row?.id ?? randomUUID(),
          sessionRole: role,
          initialName: actor,
          domains,
          claudeSessionId: fields.claudeSessionId,
          claudeSessionName: fields.claudeSessionName,
          onMessageInserted,
        })
        registerSession(
          ctx,
          projectId,
          (sessionId) => registry.hasActiveTransport(sessionId),
          fields.identityToken,
          clientPid,
          fields.delivery,
          project,
          typeof p.account === "string" ? p.account : null,
          typeof p.provider === "string" ? p.provider : null,
          launchId,
          null,
          new Set(),
          { sid, gen },
        )
      }
      // F3: launch_id `<sid>@<gen>`, no launch parent; the class the verified token named.
      db.prepare(
        `UPDATE sessions SET principal_class = 'participant', identity_sid = ?, identity_gen = ?, verified_id_token = ?,
           launch_id = ?, launch_parent_pid = NULL, launch_parent_start_time = NULL WHERE id = ?`,
      ).run(sid, gen, token, launchId, ctx.sessionId)
      recordParticipantGrant(ctx.sessionId, "active", { exp })
      if (fields.filterMode !== undefined) applyLaunchDeclaredFilter(ctx, fields.filterMode)
      const client = applyClient(connId, {
        name: actor,
        role,
        domains,
        principalClass: "participant",
        project,
        projectName,
        projectId,
        pid: clientPid,
        launchId,
        launchParentPid: null,
        ...(identity.habitatRoot === undefined ? {} : { verifiedHabitatRoot: identity.habitatRoot }),
        verifiedName: actor,
        claudeSessionId: fields.claudeSessionId,
        peerSocket: (p.peerSocket as string) ?? null,
        ctx,
        protocolVersion: fields.negotiatedProtocolVersion,
        delivery: fields.delivery,
        showsText: fields.showsText,
        adapterExitRecord: fields.adapterExitRecord,
        participant: { token, sid, gen },
      })
      registry.markTransportConnected(client.ctx.sessionId)
      if (fanInHolder === undefined) {
        resetOffsetsToTail(client)
        announceJoin(client)
      }
      log.info?.("session.identified", {
        ...identityLogFields(client),
        operation: "register",
        principal_class: "participant",
      })
      if (client.delivery === "push" && countUnackedAttention(client.ctx, client.name) > 0) {
        setImmediate(() => {
          notifyWakeupForReplay(client.ctx.sessionId, client.name, connId)
        })
      }
      const coordState = db
        .prepare("SELECT key, value FROM coordination WHERE project_id = ?")
        .all(projectId) as Array<{ key: string; value: string | null }>
      return makeResponse(id, {
        sessionId: client.ctx.sessionId,
        launchId: client.launchId,
        launchParentPid: client.launchParentPid,
        name: client.name,
        role: client.role,
        principalClass: "participant",
        protocolVersion: fields.negotiatedProtocolVersion ?? TRIBE_PROTOCOL_VERSION,
        // #44809: the socket this reply certifies is identified, never a `pending-*` transport.
        identified: client.role !== "pending",
        transportDelivery: client.delivery,
        delivery: registry.getSessionDelivery(client.ctx.sessionId),
        supportedProtocolVersions: [...TRIBE_SUPPORTED_PROTOCOL_VERSIONS],
        coordinationState: coordState,
        daemon: { pid: process.pid, uptime: Math.floor((Date.now() - socket.startedAt) / 1000) },
      })
    }

    /**
     * Ruling 4: re-verify a participant transport's own token at the operation boundary, fresh (never the bounded
     * verifier's cache), and record the verdict on its row. Returns null when the grant is live, else the refusal.
     * A verifier that cannot answer is refused as unavailable authority and never marks the grant revoked; nothing
     * here settles, discards or reroutes a message or a ball.
     */
    async function reverifyParticipant(
      client: ClientSession,
      operation: string,
      id: number | string,
    ): Promise<string | null> {
      const held = client.participant
      const refuse = (reason: string, message: string): string =>
        makeError(id, -32003, `${operation} refused: ${message}`, {
          kind: "unauthenticated",
          reason,
          rule: "#30968 ruling 4: a participant's token is re-verified at every protected call",
        })
      if (held === undefined) {
        throw new Error(`participant transport ${client.id} (${client.name}) registered without its token`)
      }
      const row = db
        .prepare("SELECT name, identity_sid, identity_gen, participant_grant FROM sessions WHERE id = ?")
        .get(client.ctx.sessionId) as {
        name: string
        identity_sid: string | null
        identity_gen: number | null
        participant_grant: string | null
      } | null
      if (row === null || row.identity_sid !== held.sid || row.identity_gen !== held.gen || row.name !== client.name) {
        // A transport of a superseded generation, or of a row that moved: refused without judging the row's grant,
        // which belongs to whichever generation holds it now.
        return refuse(
          "participant-generation-superseded",
          `${client.name}'s transport registered grant ${held.sid} generation ${held.gen}, which no longer holds ` +
            `its row${row === null ? " (the row is gone)" : ` (generation ${String(row.identity_gen)})`}; reconnect under the current token`,
        )
      }
      const verifier = hooks.identityVerifier
      if (!verifier) {
        recordParticipantGrant(client.ctx.sessionId, "unavailable", { reason: "no identity verifier" })
        return refuse(
          "identity-verifier-fault",
          `current session authority could not be evaluated: this daemon runs without an identity verifier`,
        )
      }
      const exp = readParticipantGrant(row.participant_grant)?.exp
      let verdict: IdentityVerdict
      try {
        verdict = await verifier.verify(held.token, { fresh: true })
      } catch (error) {
        const fault = redactIdentityToken(error instanceof Error ? error.message : String(error), held.token)
        recordIdentityVerifierFault(verifier.path, fault)
        log.error?.(`identity verifier ${verifier.path} failed on participant ${client.name}'s token: ${fault}`)
        recordParticipantGrant(client.ctx.sessionId, "unavailable", { reason: "identity-verifier-fault" })
        return refuse(
          "identity-verifier-fault",
          `current session authority could not be evaluated: the identity verifier failed: ${fault}; retry ` +
            "(the grant is not marked revoked)",
        )
      }
      if (verdict.result === "undecided") {
        recordParticipantGrant(client.ctx.sessionId, "unavailable", { reason: "identity-undecided" })
        return refuse(
          "identity-undecided",
          `current session authority could not be evaluated: the identity verdict is undecided (${verdict.reason}); retry`,
        )
      }
      if (verdict.result === "verified") {
        clearIdentityVerifierFault()
        if (
          verdict.kind !== "participant" ||
          verdict.sid !== held.sid ||
          verdict.gen !== held.gen ||
          verdict.actor !== client.name ||
          verdict.exp === undefined
        ) {
          return refuse(
            "participant-generation-superseded",
            `${client.name}'s token now verifies as ${verdict.actor} (${verdict.kind ?? "agent"}, sid ${verdict.sid}, ` +
              `generation ${String(verdict.gen)}), not the participant grant its transport registered`,
          )
        }
        if (verdict.exp * 1000 <= Date.now()) {
          recordParticipantGrant(client.ctx.sessionId, "expired", { exp: verdict.exp, reason: "token exp passed" })
          return refuse(
            "participant-grant-expired",
            `${client.name}'s participant grant expired at ${new Date(verdict.exp * 1000).toISOString()} ` +
              "(participant-grant-expired); mint a fresh token with hab participant mint",
          )
        }
        recordParticipantGrant(client.ctx.sessionId, "active", { exp: verdict.exp })
        return null
      }
      // contradicted / unreadable / absent: the grant no longer verifies. Its last verified expiry tells an expired
      // grant from a revoked one; the verifier's own reason is kept beside it.
      const why = "reason" in verdict ? redactIdentityToken(verdict.reason, held.token) : verdict.result
      const expired = exp !== undefined && exp * 1000 <= Date.now()
      const state = expired ? "expired" : "revoked"
      recordParticipantGrant(client.ctx.sessionId, state, { reason: why })
      return refuse(
        `participant-grant-${state}`,
        `${client.name}'s participant grant no longer verifies (participant-grant-${state}): ${why}`,
      )
    }

    /** Ruling 5: ordinary own-mailbox rights. Everything outside this list is refused for kind participant by name. */
    const PARTICIPANT_PERMITTED_METHODS: ReadonlySet<string> = new Set([
      TRIBE_COORD_METHODS.send,
      TRIBE_COORD_METHODS.fetch,
      TRIBE_COORD_METHODS.pending,
      TRIBE_COORD_METHODS.inboxWait,
      TRIBE_COORD_METHODS.members,
      TRIBE_COORD_METHODS.health,
      TRIBE_COORD_METHODS.join,
      TRIBE_COORD_METHODS.filter,
      TRIBE_COORD_METHODS.lifecycle,
      "subscribe",
      "leave",
      // #30968 peer read f9d8f3a9: no log_event, discover or get_state. An outside principal neither writes the
      // coordination log nor reads coordination state; it reads its own mailbox.
      "cli_protocol",
      "cli_status",
      "cli_health",
      "initialize",
      "tools/list",
      "tools/call",
      "ping",
    ])
    /** fetch arguments that read the whole journal rather than the caller's own mailbox. */
    const PARTICIPANT_JOURNAL_WIDE_FETCH_KEYS = ["ids", "with", "from", "to", "since", "before", "topics"] as const
    /**
     * #30968 (@cto 5ca32c74, fe467bec): a participant's send is an ALLOWLIST, never a deny-list. Only these types,
     * only to these seats; everything else (broadcast, assign, query, notify, status, verdict, any other seat) is
     * refused by name. The one exception is a response settling a ball the participant owns, which goes to that
     * ball's requester. The seats are a daemon SETTING, never a policy in code (@cto 51103f9d): the tribe service's
     * declared TRIBE_PARTICIPANT_SEATS (comma-separated), read once here at daemon start and logged. Missing or empty
     * fails closed: a participant may then only answer its own balls. Per-grant seats are a follow-up.
     */
    const PARTICIPANT_SEND_TYPES: ReadonlySet<string> = new Set(["request", "response"])
    const PARTICIPANT_NAMED_SEATS: ReadonlySet<string> = new Set(
      (process.env[TRIBE_PARTICIPANT_SEATS_ENV] ?? "")
        .split(",")
        .map((seat) => seat.trim())
        .filter((seat) => seat.length > 0),
    )
    log.info?.(
      PARTICIPANT_NAMED_SEATS.size === 0
        ? `tribe:dispatcher: ${TRIBE_PARTICIPANT_SEATS_ENV} unset: participants may only answer their own balls (#30968)`
        : `tribe:dispatcher: ${TRIBE_PARTICIPANT_SEATS_ENV}=${[...PARTICIPANT_NAMED_SEATS].join(",")}: the seats a participant may send to (#30968)`,
    )
    /** The calls that read or write the participant's mailbox: each re-verifies its token (ruling 4). */
    const PARTICIPANT_PROTECTED_METHODS: ReadonlySet<string> = new Set([
      TRIBE_COORD_METHODS.send,
      TRIBE_COORD_METHODS.fetch,
      TRIBE_COORD_METHODS.pending,
      TRIBE_COORD_METHODS.inboxWait,
    ])

    /** Ruling 5's refusals and ruling 4's re-verify for one call on a participant transport; null lets it run. */
    async function participantOperationGate(
      method: string,
      p: Record<string, unknown>,
      client: ClientSession,
      id: number | string,
    ): Promise<string | null> {
      const refuseRight = (what: string): string => {
        const message =
          `${method} refused: ${client.name} is a participant, and ${what} is not one of its rights; a participant ` +
          "may send as itself, read its own mailbox and pending, and settle the balls it owns (#30968 ruling 5)"
        log.warn?.(message)
        return makeError(id, -32003, message, { kind: "unauthenticated", reason: "participant-right-refused", what })
      }
      const self = client.name
      const names = (value: unknown): boolean => typeof value === "string" && value !== self && `@${value}` !== self
      /** The send allowlist (#30968 @cto fe467bec): the right a send lacks, or null when the grant names it. */
      function participantSendRefusal(args: Record<string, unknown>): string | null {
        if (args.incident !== undefined) return "incident raise or clear"
        const type = typeof args.type === "string" ? args.type : "notify"
        if (!PARTICIPANT_SEND_TYPES.has(type)) return `sending ${type} (a participant sends request or response only)`
        const targets = sendTargets(args, self)
        if (targets.length === 0 || targets.some((target) => typeof target !== "string" || target.length === 0)) {
          return "sending to an unnamed address"
        }
        if (targets.includes("*")) return "broadcast"
        const ungranted = (targets as string[]).filter((target) => !PARTICIPANT_NAMED_SEATS.has(target))
        if (ungranted.length === 0) return null
        if (type === "response" && targets.length === 1 && repliesToOwnBall(args.reply, self, targets[0] as string)) {
          return null
        }
        if (PARTICIPANT_NAMED_SEATS.size === 0) {
          return `sending to ${ungranted.join(", ")} (no participant seats declared: ${TRIBE_PARTICIPANT_SEATS_ENV} is unset, so a participant may only answer its own balls)`
        }
        return `sending to ${ungranted.join(", ")} (a participant reaches only ${[...PARTICIPANT_NAMED_SEATS].join(", ")}, or the requester of a ball it owns)`
      }
      /** The argument forms of a permitted method that reach past the participant's own mailbox; null when none does. */
      function participantRightRefusal(name: string, args: Record<string, unknown>): string | null {
        if (name === TRIBE_COORD_METHODS.join && names(args.name)) return "join as another name"
        if (name === TRIBE_COORD_METHODS.send) return participantSendRefusal(args)
        if (name === TRIBE_COORD_METHODS.pending) {
          if (args.all === true) return "fleet pending (--all)"
          if (args.claim !== undefined || args.unclaim !== undefined) return "claiming solicitations"
          if (args.prune !== undefined) return "pruning pending balls"
          if (args.emitter !== undefined) return "incident pending reads"
          if (names(args.owner)) return "another identity's pending"
        }
        if ((name === TRIBE_COORD_METHODS.inboxWait || name === TRIBE_COORD_METHODS.fetch) && names(args.session)) {
          return "another identity's inbox"
        }
        // fetch's history and snapshot reads (ids, with, from, to, since, before, topics) are journal-wide, never
        // scoped to the caller (handlers.ts ids lookup and querySnapshotRows), so a participant keeps the default
        // attention fetch only (#30968 peer read f9d8f3a9).
        if (name === TRIBE_COORD_METHODS.fetch) {
          const journalWide = PARTICIPANT_JOURNAL_WIDE_FETCH_KEYS.filter((key) => args[key] !== undefined)
          if (journalWide.length > 0) return `journal-wide fetch (${journalWide.join(", ")})`
        }
        return null
      }
      // An MCP tools/call names its own method: gate that method and its arguments here, at the outer call, so a tool
      // the registry runs directly (with-mcp-server path 2, the recall tools) holds the same rights as one the
      // dispatcher re-enters (#30968 peer read f9d8f3a9). The inner dispatcher call re-verifies a protected method.
      if (method === "tools/call") {
        const inner = typeof p.name === "string" ? p.name : ""
        if (inner === "tools/call" || !PARTICIPANT_PERMITTED_METHODS.has(inner)) {
          return refuseRight(inner || "tools/call")
        }
        const args =
          typeof p.arguments === "object" && p.arguments !== null ? (p.arguments as Record<string, unknown>) : {}
        const refusedInner = participantRightRefusal(inner, args)
        return refusedInner === null ? null : refuseRight(refusedInner)
      }
      if (!PARTICIPANT_PERMITTED_METHODS.has(method)) {
        return refuseRight(
          method === TRIBE_COORD_METHODS.rename
            ? "rename"
            : method === TRIBE_COORD_METHODS.lifecyclePublish
              ? "lifecycle publish"
              : `${method}`,
        )
      }
      const refused = participantRightRefusal(method, p)
      if (refused !== null) return refuseRight(refused)
      if (!PARTICIPANT_PROTECTED_METHODS.has(method)) return null
      return reverifyParticipant(client, method, id)
    }

    /**
     * True when `reply` names an open ball `self` owns whose requester is `target`: the own-ball exception the
     * participant gate grants (#30968 ruling 5) and the claimed gate keeps as its one send right (#37676 ruling 2).
     */
    function sendTargets(args: Record<string, unknown>, self: string): unknown[] {
      if (args.to === undefined && args.type === "response" && typeof args.reply === "string") {
        const row = db
          .prepare("SELECT sender FROM pending_request WHERE request_id = ? AND recipient = ? LIMIT 1")
          .get(args.reply, self) as { sender: string } | null
        if (row !== null) return [row.sender]
      }
      return Array.isArray(args.to) ? args.to : [args.to]
    }

    function repliesToOwnBall(reply: unknown, self: string, target: string): boolean {
      if (typeof reply !== "string" || reply.length === 0) return false
      const row = db
        .prepare("SELECT 1 AS hit FROM pending_request WHERE request_id = ? AND recipient = ? AND sender = ? LIMIT 1")
        .get(reply, self, target) as { hit: number } | null
      return row !== null
    }

    /** The right a claimed session's send lacks, or null when it is the own-ball response it keeps (#37676). */
    function claimedSendRefusal(self: string, args: Record<string, unknown>): string | null {
      if (args.incident !== undefined) return "incident raise or clear"
      const type = typeof args.type === "string" ? args.type : "notify"
      const targets = sendTargets(args, self)
      if (targets.length === 0 || targets.some((target) => typeof target !== "string" || target.length === 0)) {
        return "sending to an unnamed address"
      }
      if (targets.includes("*")) return "broadcast"
      if (type !== "response") return `sending ${type} (an unverified session sends no such message)`
      if (targets.length !== 1) return `sending to ${targets.length} recipients`
      return repliesToOwnBall(args.reply, self, targets[0] as string)
        ? null
        : "a response that settles no open ball of its own"
    }

    /**
     * #38022 (@cto 66dbe7c4 ruling a): a pre-registration `pending-<connId>` socket has no session to attribute a
     * message to, so it keeps only the one right the rail depends on — a notify or verdict addressed to a single
     * non-seat mailbox (#28294; the real canary sends from one socket to a mailbox another socket registered,
     * read.ts probeDoctorRail, and `tribe send --anonymous` is a shipped CLI right). The bound is no broadcast,
     * no seat recipient, and no ball-opening type: request/assign/response stay out of reach.
     */
    function pendingSocketSendRefusal(args: Record<string, unknown>): string | null {
      const targets: unknown[] = Array.isArray(args.to) ? args.to : [args.to]
      if (targets.length === 0 || targets.some((target) => typeof target !== "string" || target.length === 0)) {
        return "sending to an unnamed address"
      }
      if (targets.includes("*")) return "broadcast"
      if (args.incident !== undefined) {
        return "raising or clearing an incident"
      }
      const type = typeof args.type === "string" ? args.type : "notify"
      if (targets.length !== 1) return `sending a ${type} to ${targets.length} recipients`
      const target = targets[0] as string
      // The bound is "no seat recipient": a message may reach a mailbox or another pending socket, never a
      // seat name, which is the '@'-prefixed roster spelling.
      if (target.startsWith("@")) return `sending ${type} to the seat ${target}`
      if (type === "notify" || type === "verdict") return null
      return `sending ${type} (an unidentified socket opens or settles no ball)`
    }

    /** #38022: the pending-socket bound, applied at the same seam as the claimed gate (#37676) and skipped for a call
     *  that presents an `idToken`, whose own verdict path decides it. */
    function pendingSocketGate(
      method: string,
      p: Record<string, unknown>,
      client: ClientSession,
      id: number | string,
    ): string | null {
      const inner = method === "tools/call" ? (typeof p.name === "string" ? p.name : "") : method
      if (inner !== TRIBE_COORD_METHODS.send) return null
      const args =
        method === "tools/call" && typeof p.arguments === "object" && p.arguments !== null
          ? (p.arguments as Record<string, unknown>)
          : p
      const refusal = pendingSocketSendRefusal(args)
      if (refusal === null) return null
      const message =
        `${inner} refused: ${client.name} is an unidentified socket, and ${refusal} is not one of its rights; an ` +
        "unidentified socket may only send a notify or verdict to a non-seat mailbox (#38022, @cto 66dbe7c4)"
      log.warn?.(message)
      return makeError(id, -32003, message, {
        kind: "unauthenticated",
        reason: "unidentified-socket-send-refused",
        what: refusal,
      })
    }

    /**
     * #37676 (@cto 9581cc76): a claimed session — no verified identity token, whether it registered a seat name or
     * arrived as `unknown-<rand>` — may neither broadcast nor open a ball. It keeps exactly one send right: a response
     * settling a ball it already owns. Registration, rename, members, health and its own mailbox stay available.
     *
     * Two neighbours are deliberately out of its reach: a call that presents an `idToken` has its own verdict path
     * (a one-shot participant's refusal, or a late checked verdict), and a pre-registration `pending-<connId>` socket
     * has no session to attribute a message to — its sends name the socket, never a seat (#28294, 26899).
     */
    function claimedOperationGate(
      method: string,
      p: Record<string, unknown>,
      client: ClientSession,
      id: number | string,
    ): string | null {
      const inner = method === "tools/call" ? (typeof p.name === "string" ? p.name : "") : method
      if (inner !== TRIBE_COORD_METHODS.send) return null
      const args =
        method === "tools/call" && typeof p.arguments === "object" && p.arguments !== null
          ? (p.arguments as Record<string, unknown>)
          : p
      const refusal = claimedSendRefusal(client.name, args)
      if (refusal === null) return null
      // #41051 (@cto 304459f5): the sender relays this word for word, so it says first that nothing was delivered,
      // then where the message can go instead, then which right was missing.
      const named = (Array.isArray(args.to) ? args.to : [args.to]).filter(
        (target): target is string => typeof target === "string" && target.length > 0,
      )
      const to = named.length === 0 ? "anyone" : named.includes("*") ? "everyone" : named.join(", ")
      const route = t.config.unverifiedSendRoute
      const message =
        `This session (${client.name}) isn't a verified Wire member, so nothing was delivered to ${to}. ` +
        `${route === undefined ? "No other route to a seat is declared on this Wire (TRIBE_UNVERIFIED_SEND_ROUTE is unset)." : route.replaceAll("{to}", to)} ` +
        `(${inner} refused: ${refusal} is not one of an unverified session's rights; it may only answer a ball it ` +
        "already owns, #37676.)"
      log.warn?.(message)
      return makeError(id, -32003, message, {
        kind: "unauthenticated",
        reason: "unverified-session-send-refused",
        what: refusal,
      })
    }

    function holderIdentity(sessionId: string): {
      authority: SessionAuthority
      sid: string | null
      gen: number | null
      birth: string | null
    } {
      const row = db
        .prepare("SELECT identity_sid, identity_gen, launch_parent_start_time FROM sessions WHERE id = ?")
        .get(sessionId) as {
        identity_sid: string | null
        identity_gen: number | null
        launch_parent_start_time: string | null
      } | null
      return row === null
        ? { authority: "claimed", sid: null, gen: null, birth: null }
        : {
            authority: sessionAuthority(row),
            sid: row.identity_sid,
            gen: row.identity_gen,
            birth: row.launch_parent_start_time,
          }
    }

    function findSamePidNameHolder(name: string, clientPid: number, connId: string): ClientSession | null {
      if (!clientPid || clientPid <= 0) return null
      return Array.from(clients.values()).find((c) => c.id !== connId && c.name === name && c.pid === clientPid) ?? null
    }

    /** The newest non-tombstoned durable row a presented name belongs to: 29686 (@cto ruling 5) keeps the key the
     *  impersonation record has always used, the claimed name as presented, never the transport. */
    function newestDurableRowId(claimed: string): string | undefined {
      const rows = db
        .prepare("SELECT id, name FROM sessions WHERE name = $name ORDER BY updated_at DESC")
        .all({ $name: claimed }) as Array<{ id: string; name: string }>
      return rows.find((row) => !isTombstonedSessionName(row.name))?.id
    }

    /** The daemon's single record, written: one entry per session, the newest refusal replacing the previous one
     *  (@cto ruling 1). A foreign refusal is recorded against the seat whose authority was carried (ruling 5). */
    function recordRegisterRefusal(
      targetId: string | undefined,
      refusal: { kind: string; claimed: string; reason?: string; launch_id: string | null; pid: number },
    ): void {
      if (targetId === undefined) return
      registry.recordRegisterRefusal(targetId, {
        kind: refusal.kind,
        claimed: refusal.claimed,
        ...(refusal.reason === undefined ? {} : { reason: refusal.reason }),
        launch_id: refusal.launch_id,
        pid: refusal.pid,
        refused_at: new Date().toISOString(),
      })
    }

    /** The unit instance id this register can PROVE, or the one spelling's OWN reason for refusing the pair. ONE
     *  spelling only, `<sid>@<gen>` through tribe-wire's `formatInstanceId`; a client-sent launch id is never recorded
     *  as the current instance because it may be a bare sid or a persona key, and no instance id ever equals a bare sid
     *  (@cto ruling 4 of 43f630c5). A sid or a generation the verifier did not SUPPLY is unproven, and named as absent
     *  rather than guessed. `formatInstanceId`'s throw IS reachable from a verdict — `checkedVerdict` accepts any
     *  non-empty sid, and the one spelling refuses a sid carrying whitespace, `#` or `@`, and a generation that is not
     *  a non-negative safe integer — so it is caught below and read as a defect a caller can act on, never as a throw
     *  out of the register path (@cto c81bc71d fold; B3 of the combined REVISE: the defect is `formatInstanceId`'s own
     *  cause, because the `@`-only test it replaces called a whitespace-bearing sid a bad GENERATION). */
    function proveInstanceId(
      sid: string | null | undefined,
      gen: number | null | undefined,
    ): { readonly launch_id: string } | { readonly defect: string } {
      if (typeof sid !== "string" || sid.length === 0) {
        return { defect: `no session id was proved (sid=${String(sid)})` }
      }
      if (typeof gen !== "number") return { defect: `carries no usable gen (gen=${String(gen)})` }
      try {
        return { launch_id: formatInstanceId(sid, gen) }
      } catch (error) {
        return { defect: error instanceof Error ? error.message : String(error) }
      }
    }

    /** The proved instance id, or null when the pair proves none — the ONE predicate, in the one spelling. */
    function provenInstanceId(sid: string | null | undefined, gen: number | null | undefined): string | null {
      const proof = proveInstanceId(sid, gen)
      return "launch_id" in proof ? proof.launch_id : null
    }

    /** 29686 (@cto ruling 2): ONE write path for the register path's refusals. It resolves the row the presented
     *  name belongs to, records the last refusal there, then returns the error, so a register refusal cannot reach
     *  a caller without leaving the record a reader needs. For an impersonation the recorded `claimed` is the
     *  identity the refused transport presented, which is what `foreign_transport.name` has always published. B2 of
     *  the combined REVISE (@cto 2026-10-17): `launch_id` and `pid` are REQUIRED, with no defaults, so no caller can
     *  silently record a launch it never proved, or a pid of 0 for a transport that reported one. */
    function refuseRegister(
      id: number | string,
      presented: string,
      refusal: { message: string; data: { kind: string } & Record<string, unknown> },
      identity: { target?: string | undefined; launch_id: string | null; pid: number },
    ): string {
      const reason = typeof refusal.data.reason === "string" ? refusal.data.reason : undefined
      const foreignActor =
        refusal.data.kind === "identity-name-mismatch" && typeof refusal.data.actor === "string"
          ? refusal.data.actor
          : undefined
      const rule = typeof refusal.data.rule === "string" ? refusal.data.rule : undefined
      registrationRefusals.note(
        presented,
        refusal.data.kind,
        { pid: identity.pid, launchId: identity.launch_id },
        { ...(rule === undefined ? {} : { rule }), ...(reason === undefined ? {} : { reason }) },
      )
      recordRegisterRefusal(identity.target ?? newestDurableRowId(presented), {
        kind: refusal.data.kind,
        claimed: foreignActor ?? presented,
        ...(reason === undefined ? {} : { reason }),
        launch_id: identity.launch_id,
        pid: identity.pid,
      })
      return makeError(id, -32003, refusal.message, refusal.data)
    }

    type LaunchIdentity = { id: string; parentPid: number }

    function claimLaunchTakeover(name: string, launch: LaunchIdentity, connId: string): boolean {
      const result = stmts.claimDedup.run({
        $key: `launch-takeover:${JSON.stringify([name, launch.id, launch.parentPid])}`,
        $session_id: connId,
        $ts: Date.now(),
      })
      return result.changes > 0
    }

    // The verifier supplies promotion authority. Callers select the same resolved name before this check.
    function canPromoteFallbackLaunch(
      verifiedSid: string | null,
      target: LaunchIdentity | null,
      source: LaunchIdentity | null,
      authority: SessionAuthority,
      birth: string | null,
    ): boolean {
      if (verifiedSid === null || target === null) return false
      if (authority !== "claimed" || source === null) return false
      if (providerLaunchIdOf(source.id) !== verifiedSid || source.parentPid !== target.parentPid) return false
      // Existing live fan-in has only its matching parent tuple when an old row has no birth.
      return birth === null || judgeLaunchParent(source.parentPid, birth).alive
    }

    function findLaunchFanIn(
      name: string,
      clientPid: number,
      launchIdentity: LaunchIdentity | null,
      connId: string,
      tokenSid: string | null = null,
    ): {
      holder: ClientSession
      launch: LaunchIdentity
      transportClass: string
      promotedFrom?: LaunchIdentity
    } | null {
      for (const holder of clients.values()) {
        if (holder.id === connId || holder.name !== name) continue

        const holderLaunch =
          holder.launchId !== null && holder.launchParentPid !== null
            ? { id: holder.launchId, parentPid: holder.launchParentPid }
            : null
        if (
          launchIdentity !== null &&
          holderLaunch !== null &&
          holderLaunch.id === launchIdentity.id &&
          holderLaunch.parentPid === launchIdentity.parentPid
        ) {
          return { holder, launch: launchIdentity, transportClass: "same-launch-fan-in" }
        }

        // 25074 3c-2b (@cto def441bf): a token-keyed register fans into its own seat's bootstrap that fell back to
        // bearer under the launch id, whose provider part IS the token's sid, from the same launcher pid. The holder is
        // promoted in place to `<sid>@<gen>`. Another launcher pid is a previous generation and is not fanned into; a
        // verified holder is 3c-2a's fence's to judge.
        const held = holderIdentity(holder.ctx.sessionId)
        if (
          launchIdentity !== null &&
          holderLaunch !== null &&
          canPromoteFallbackLaunch(tokenSid, launchIdentity, holderLaunch, held.authority, held.birth)
        ) {
          return {
            holder,
            launch: launchIdentity,
            transportClass: "bootstrap-fallback-promoted",
            promotedFrom: holderLaunch,
          }
        }

        const launchChildFoundLegacyParent =
          launchIdentity !== null && holderLaunch === null && holder.pid === launchIdentity.parentPid
        if (launchChildFoundLegacyParent) {
          return { holder, launch: launchIdentity, transportClass: "provider-parent-fan-in" }
        }

        const legacyParentFoundLaunchChild = launchIdentity === null && clientPid === holderLaunch?.parentPid
        if (legacyParentFoundLaunchChild) {
          return { holder, launch: holderLaunch, transportClass: "provider-parent-fan-in" }
        }
      }
      return null
    }

    function promoteSessionLaunchIdentity(
      sessionId: string,
      launch: LaunchIdentity,
      identityToken: string | null,
    ): void {
      const result = stmts.promoteSessionLaunchIdentity.run({
        $id: sessionId,
        $identity_token: identityToken,
        $launch_id: launch.id,
        $launch_parent_pid: launch.parentPid,
        $now: Date.now(),
      })
      if (result.changes !== 1) {
        throw new Error(`refusing launch fan-in for ${sessionId}: persisted launch identity disagrees`)
      }
      for (const sibling of clients.values()) {
        if (sibling.ctx.sessionId !== sessionId) continue
        sibling.launchId = launch.id
        sibling.launchParentPid = launch.parentPid
      }
    }

    /**
     * 25074 3c-2b — a bootstrap that fell back to bearer is re-keyed from its launch id to its seat token's
     * `<sid>@<gen>`, guarded on the launch it held, and the promotion is its own journal row so a fallback that was
     * later promoted stays visible (@cto def441bf).
     */
    function rekeyPromotedFallbackLaunch(
      holder: Pick<ClientSession, "name" | "ctx">,
      from: LaunchIdentity,
      to: LaunchIdentity,
      token: { readonly sid: string; readonly gen: number },
    ): void {
      const result = db
        .prepare(
          // 24604 (a): the stored start time belongs to the old parent pid, so a new pid drops it (pid-only).
          `UPDATE sessions SET launch_id = ?, launch_parent_pid = ?,
             launch_parent_start_time = CASE WHEN launch_parent_pid IS ? THEN launch_parent_start_time ELSE NULL END,
             updated_at = ?
           WHERE id = ? AND launch_id = ? AND launch_parent_pid = ?`,
        )
        .run(to.id, to.parentPid, to.parentPid, Date.now(), holder.ctx.sessionId, from.id, from.parentPid)
      if (result.changes !== 1) {
        throw new Error(`refusing bootstrap-fallback promotion for ${holder.ctx.sessionId}: its launch moved`)
      }
      for (const sibling of clients.values()) {
        if (sibling.ctx.sessionId !== holder.ctx.sessionId) continue
        sibling.launchId = to.id
        sibling.launchParentPid = to.parentPid
      }
      log.info?.(
        `identity promotion: ${holder.name}'s bearer bootstrap (launch ${from.id}) is promoted in place to ${to.id}`,
      )
      logEvent(holder.ctx, "session.identity-promoted", undefined, {
        name: holder.name,
        session_id: holder.ctx.sessionId,
        sid: token.sid,
        gen: token.gen,
        parent_pid: to.parentPid,
        from_launch_id: from.id,
        transport_class: "bootstrap-fallback-promoted",
      })
    }

    function retireReplacedClient(client: ClientSession, reason: TransportRetirementReason): void {
      log.debug?.("transport.retired", {
        ...identityLogFields(client),
        reason,
      })
      broadcast.flushConnection(client.id)
      broadcast.discardConnection(client.id)
      channelJoinAnnounced.delete(client.id)
      registry.removeTransport(client.id)
      socketToClient.delete(client.socket)
      if (recallHandlers) recallHandlers.dropConn(client.recall.sessionId)
      client.socket.destroy()
    }

    function applyClient(
      connId: string,
      fields: {
        name: string
        role: TribeRole
        domains: string[]
        principalClass: "agent" | "service" | "participant"
        project: string
        projectName: string
        projectId: string
        pid: number
        launchId: string | null
        launchParentPid: number | null
        verifiedHabitatRoot?: string
        verifiedName?: string
        claudeSessionId: string | null
        peerSocket: string | null
        ctx: TribeContext
        protocolVersion: number | null
        delivery: "push" | "pull"
        showsText: boolean
        adapterExitRecord: string | null
        /** #30968: a participant transport's registered grant; absent for every other class. */
        participant?: ClientSession["participant"]
      },
    ): ClientSession {
      const existing = clients.get(connId)
      if (existing === undefined) throw new Error(`cannot apply unknown client ${connId}`)
      if (fields.adapterExitRecord !== null) {
        db.prepare("UPDATE sessions SET adapter_exit_record = ? WHERE id = ?").run(
          fields.adapterExitRecord,
          fields.ctx.sessionId,
        )
      }
      const client: ClientSession = {
        socket: existing.socket,
        id: connId,
        name: fields.name,
        role: fields.role,
        domains: fields.domains,
        principalClass: fields.principalClass,
        project: fields.project,
        projectName: fields.projectName,
        projectId: fields.projectId,
        pid: fields.pid,
        launchId: fields.launchId,
        launchParentPid: fields.launchParentPid,
        verifiedHabitatRoot: fields.verifiedHabitatRoot,
        verifiedName: fields.verifiedName,
        claudeSessionId: fields.claudeSessionId,
        peerSocket: fields.peerSocket,
        conn: relPath(socket.socketPath),
        ctx: fields.ctx,
        registeredAt: Date.now(),
        lastActivityAt: Date.now(),
        recall: existing.recall,
        protocolVersion: fields.protocolVersion,
        delivery: fields.delivery,
        showsText: fields.showsText,
        ...(fields.participant === undefined ? {} : { participant: fields.participant }),
      }
      registry.attachTransport(connId, client)
      onActiveClient()
      return client
    }

    function resetOffsetsToTail(client: ClientSession): void {
      const latest = stmts.getMessageTailSeq.get() as { seq: number } | null
      const tailSeq = latest?.seq ?? 0
      stmts.resetSessionDeliveryOffsets.run({ $id: client.ctx.sessionId, $ts: Date.now(), $seq: tailSeq })
    }

    function announceJoin(client: ClientSession): void {
      const now = Date.now()
      const gateOpen = sessionAnnounceGate(client.name, now)
      if (now - socket.startedAt <= suppressWindowMs || !gateOpen) return
      let parentName: string | null = null
      if (client.claudeSessionId) {
        for (const [cid, c] of clients) {
          if (cid !== client.id && c.claudeSessionId === client.claudeSessionId) {
            parentName = c.name
            break
          }
        }
      }
      const shortProject = client.project.replace(process.env.HOME ?? "", "~")
      const suffix = parentName ? ` (sub-agent of ${parentName})` : ""
      logActivity("session", `${client.name} joined (${client.role}) pid=${client.pid} ${shortProject}${suffix}`)
      channelJoinAnnounced.add(client.id)
    }

    /**
     * Times every request and names the slow ones, then delegates. This wraps
     * the router rather than sitting at a call site because there are two
     * entry points: the socket line-parser below, and `tools/call` from the
     * MCP surface, which reaches the same router directly (daemon.ts). Timing
     * only the socket path left MCP untimed — and MCP `members` was one of the
     * calls observed timing out, so the transport whose slowness was reported
     * was the one the log could not see.
     */
    async function handleRequest(
      req: JsonRpcRequest,
      connId: string,
      /** 39440 — the socket path's delivery queue: acknowledgements queued by a
       * handler run only after the response was accepted by that socket. */
      deliverOnWrite?: Array<() => void>,
    ): Promise<string> {
      const startedAt = Date.now()
      try {
        return await dispatchRequest(req, connId, deliverOnWrite)
      } finally {
        // Clients give up on a fixed 10s timer (wire client.ts) and can report
        // only that the call did not return, so from the outside every wedge
        // looks alike. A stack walk cannot settle it either — yama
        // ptrace_scope blocks strace/perf on this host — which leaves the
        // daemon's own log as the evidence that survives.
        const elapsed = Date.now() - startedAt
        if (shouldLogSlowRequest(req.method, elapsed)) {
          log.warn?.("operation.slow", {
            ...connectionLogIdentity(clients.get(connId), connId),
            operation: operationLogName(req.method),
            duration_ms: elapsed,
          })
        }
      }
    }

    async function dispatchRequest(
      req: JsonRpcRequest,
      connId: string,
      deliverOnWrite?: Array<() => void>,
    ): Promise<string> {
      const { method, params, id } = req
      const p = (params ?? {}) as Record<string, unknown>
      // #43790 — once shutdown has begun the db is about to close; refuse at the gate so a client still redialling
      // the dying daemon is told to reconnect instead of dispatching into a closed database.
      if (shuttingDown) {
        return makeError(id, -32003, "daemon is shutting down; reconnect")
      }
      const callerSocket = captureCallerTransport(connId)
      // 39440 — a mailbox acknowledgement whose rows the caller must receive.
      // With a socket-backed caller it runs after the response write; MCP
      // `tools/call` and identity-only calls have no socket here and keep the
      // immediate behaviour.
      const onDelivered =
        deliverOnWrite === undefined
          ? undefined
          : (acknowledge: () => void): void => {
              deliverOnWrite.push(acknowledge)
            }
      /** 39440 — run a mailbox acknowledgement now (no socket / MCP) or after
       * the response write (socket-backed caller). */
      const deliverAck = (acknowledge: () => void): void => {
        if (onDelivered === undefined) acknowledge()
        else onDelivered(acknowledge)
      }

      // Touch lastActivityAt for THIS client on every inbound request —
      // drives the idle column in `tribe sessions` / `tribe health`.
      // Spec: @km/tribe/15588-tribe-list-sessions.
      const liveClient = clients.get(connId)
      if (liveClient) liveClient.lastActivityAt = Date.now()
      const operation = operationLogName(method)
      const receiptLevel = operation === "<invalid>" || QUIET_RECEIPT_METHODS.has(method) ? "debug" : "info"
      log[receiptLevel]?.("operation.received", {
        ...connectionLogIdentity(liveClient, connId),
        direction: "inbound",
        operation,
      })

      try {
        if (
          method !== "register" &&
          liveClient?.launchId &&
          !hasLaunchAuthority({
            id: liveClient.ctx.sessionId,
            name: liveClient.name,
            principal_class: liveClient.principalClass ?? "agent",
            launch_id: liveClient.launchId,
            launch_parent_pid: liveClient.launchParentPid,
          })
        ) {
          return makeError(
            id,
            -32003,
            `launch authority for ${liveClient.name} is unavailable; its service owner is disconnected`,
          )
        }
        // #30968 rulings 4-5: a participant transport's rights, and its token re-verified at each protected call.
        if (method !== "register" && liveClient?.principalClass === "participant") {
          const refused = await participantOperationGate(method, p, liveClient, id)
          if (refused !== null) return refused
        }
        // #37676 (@cto 9581cc76): the participant gate's send clause, extended to claimed authority, so a session
        // with no verified token can neither broadcast nor open a ball on a seat.
        if (
          method !== "register" &&
          liveClient !== undefined &&
          liveClient.principalClass !== "participant" &&
          p.idToken === undefined
        ) {
          if (liveClient.name.startsWith("pending-")) {
            const refused = pendingSocketGate(method, p, liveClient, id)
            if (refused !== null) return refused
          } else if (holderIdentity(liveClient.ctx.sessionId).authority === "claimed") {
            const refused = claimedOperationGate(method, p, liveClient, id)
            if (refused !== null) return refused
          }
        }
        switch (method) {
          case "register": {
            const delivery = p.delivery === undefined ? "push" : p.delivery
            if (delivery !== "push" && delivery !== "pull") {
              return makeError(id, -32602, "register delivery must be push or pull")
            }
            // A client that says nothing shows nothing, so its agent's rows stay unread until the agent fetches them.
            const showsText = p.showsText ?? false
            if (typeof showsText !== "boolean") {
              return makeError(id, -32602, "register showsText must be a boolean")
            }
            // 24604 (a): the holders this registration displaced by its own authority (takeover, identity precedence,
            // same-pid replacement). registerSession may replace their rows; any other live durable launch keeps its name.
            const displacedSessionIds = new Set<string>()
            const displaceClient = (client: ClientSession, reason: TransportRetirementReason): void => {
              displacedSessionIds.add(client.ctx.sessionId)
              retireReplacedClient(client, reason)
            }
            const clientProtocolVersion = p.protocolVersion === undefined ? undefined : Number(p.protocolVersion)
            const clientProtocolVersions = supportedProtocolVersionsFromAdvertisement(
              p.supportedProtocolVersions,
              clientProtocolVersion,
            )
            const negotiatedProtocolVersion =
              clientProtocolVersion === undefined && p.supportedProtocolVersions === undefined
                ? undefined
                : negotiateProtocolVersion(clientProtocolVersions)
            if (negotiatedProtocolVersion === null) {
              return makeError(
                id,
                -32006,
                protocolVersionMismatchMessage(clientProtocolVersions, TRIBE_SUPPORTED_PROTOCOL_VERSIONS),
              )
            }
            const filterMode = p.filterMode
            if (filterMode !== undefined && !isSessionFilterMode(filterMode)) {
              return makeError(id, -32602, "register filterMode must be one of focus|normal|ambient")
            }
            const claudeSessionName = (p.claudeSessionName as string) ?? null
            const claudeSessionId = (p.claudeSessionId as string) ?? null
            const identityToken = (p.identityToken as string) ?? null
            // 25074 3d-3 (@cto 657011c8 rider 1): an adapter from before the cut may still send mailboxAuthorityHash,
            // the launcher-minted bearer's hash. It is ignored, never refused: the register stands on its token or its
            // claimed name alone.
            const adapterExitRecord =
              typeof p.adapterExitRecord === "string" && isAbsolute(p.adapterExitRecord) ? p.adapterExitRecord : null
            if (p.adapterExitRecord !== undefined && adapterExitRecord === null) {
              return makeError(id, -32602, "register adapterExitRecord must be an absolute file path")
            }
            if (
              p.principalClass !== undefined &&
              p.principalClass !== "agent" &&
              p.principalClass !== "service" &&
              p.principalClass !== "participant"
            ) {
              return makeError(id, -32602, "register principalClass must be agent, service or participant")
            }
            if (p.idToken !== undefined && (typeof p.idToken !== "string" || p.idToken.length === 0)) {
              return makeError(
                id,
                -32602,
                "register idToken must be a non-empty string; omit it when the launch has none",
              )
            }
            const identity = await verifyRegistrationIdentity(typeof p.idToken === "string" ? p.idToken : null, p.name)
            // A verifier fault stays a refusal whatever launch id the register carries (@cto ab05bc5c): the adapter
            // retries until its token verifies (P2-A), and a bootstrap has 3c-1's client-side fallback.
            if ("refusal" in identity) {
              // #43790 level row 4: a token from ANOTHER habitat (a probe presenting a garage token) is the
              // isolation check WORKING, not this habitat's member failing. INFO, with the attempt tally so a
              // genuine spike is still visible.
              if (identity.refusal.data.rule === FOREIGN_HABITAT_RULE) {
                const presented = typeof p.name === "string" ? p.name : "(no name)"
                const attempts = (registrationRefusals.episode(presented, true)?.attempts ?? 0) + 1
                log.info?.(
                  `${identity.refusal.message} (foreign-habitat probe refusal #${attempts}; the isolation check is working)`,
                )
              } else {
                log.warn?.(identity.refusal.message)
              }
              // A transport carrying seat B's token as seat A is a foreign transport on A (24767): A's owner reads
              // the roster, not this log, so A's newest session row carries it (@cto eabd0565, kept through 3d-3).
              // 29686 (@cto ruling 2): every kind, the impersonation case included, now leaves through the one
              // write path. The impersonation record lands on the presented name's newest durable row and carries
              // the impersonating identity as `claimed`, so `foreign_transport` derives exactly as it always did.
              // 29686 (@cto B1 of the combined REVISE): the recorded launch is NULL BY NAME, not a producer call over
              // values that are not there. The sid and gen a verdict carries belong to the seat its TOKEN names, while
              // this record lands on the PRESENTED seat's newest row, so publishing them would name another seat's
              // instance as this one's. And no kind that reaches this branch carries either value at all
              // (identity-verifier-fault, identity-name-mismatch, identity-contradicted, identity-undecided,
              // identity-token-missing — see verifyRegistrationIdentity), so reading them here was a branch that could
              // never produce a value. `launchIdentity.id` is proven only on the token-keyed path below, and a
              // client-sent launch id may be a bare sid or a persona key and never equals an instance id (@cto ruling
              // 4 of 43f630c5).
              return refuseRegister(id, typeof p.name === "string" ? p.name : "(no name)", identity.refusal, {
                launch_id: null,
                pid: Number(p.pid ?? 0),
              })
            }
            const verifiedSid = identity.sid
            const verifiedGen = identity.gen
            const hasLaunchId = p.launchId !== undefined && p.launchId !== null
            // The token itself is kept beside the sid. Its one reader, the bearer's holder-liveness arm, went with the
            // bearer (3d-3); the column is dropped with mailbox_authority_hash in 25968 (drop the dead bearer columns).
            const verifiedToken = verifiedSid === null ? null : (p.idToken as string)
            const claimantAuthority: SessionAuthority = verifiedSid !== null ? "verified" : "claimed"
            const hasLaunchParentPid = p.launchParentPid !== undefined && p.launchParentPid !== null
            // 25074 3c-2b forward fix (@cto 95c2be2d (a)): a verified token keys the session `<sid>@<gen>` whether or not
            // the client also sent its launch id, and a launch id it did send must be that token's seat: its provider
            // part is the token's sid, or the register is refused by name. A verdict without gen keys by the launch id
            // it was sent (3c-2a), and with none it cannot key the session and refuses by name.
            if (hasLaunchId && verifiedSid !== null && providerLaunchIdOf(String(p.launchId).trim()) !== verifiedSid) {
              const message =
                `register refused: ${String(p.name)}'s token verifies as sid ${verifiedSid}, ` +
                `but it was sent with launch ${String(p.launchId)}, which belongs to another launch`
              log.warn?.(message)
              return refuseRegister(
                id,
                typeof p.name === "string" ? p.name : "(no name)",
                {
                  message,
                  data: { kind: "identity-mismatch", claimed: p.name, launch_id: String(p.launchId), sid: verifiedSid },
                },
                // The record names the instance the TOKEN proved, in the one spelling; the presented launch id stays
                // in the refusal's own `data`, where it names what the transport claimed rather than what it is.
                { launch_id: provenInstanceId(verifiedSid, verifiedGen), pid: Number(p.pid ?? 0) },
              )
            }
            // #30968 ruling 3: the participant class is the verified token's kind, never the caller's word. A declared
            // class that disagrees with the token is refused by name, either way round.
            if (
              p.principalClass !== undefined &&
              (p.principalClass === "participant") !== (identity.kind === "participant")
            ) {
              const message =
                `register refused: ${String(p.name)} declared principalClass ${String(p.principalClass)}, but its ` +
                `identity token verifies kind ${identity.kind ?? (verifiedSid === null ? "(no verified token)" : "agent")}`
              log.warn?.(message)
              return refuseRegister(
                id,
                typeof p.name === "string" ? p.name : "(no name)",
                { message, data: { kind: "principal-class-mismatch", claimed: p.name } },
                { launch_id: provenInstanceId(verifiedSid, verifiedGen), pid: Number(p.pid ?? 0) },
              )
            }
            if (identity.kind === "participant") {
              return registerParticipant(id, connId, p, identity, {
                delivery,
                showsText,
                filterMode,
                claudeSessionId,
                claudeSessionName,
                identityToken,
                adapterExitRecord,
                negotiatedProtocolVersion: negotiatedProtocolVersion ?? null,
              })
            }
            const tokenKeyed = verifiedSid !== null && (verifiedGen !== null || !hasLaunchId)
            // 29686 generation half (@cto ruling 4 of 43f630c5, his cdeab187 item 2): "this verdict proved no usable
            // instance" has ONE predicate, `proveInstanceId`, so an ABSENT gen and a present-but-unusable pair take
            // the same loud refusal, which names the cause in the ONE spelling's own words. Testing only
            // `verifiedGen === null` let an unusable gen compose `sid-dev7@-1` at `launchIdRaw` below and REGISTER a
            // session on it; with that predicate the empty-launchId fallback is unreachable here.
            const instanceProof = proveInstanceId(verifiedSid, verifiedGen)
            if (tokenKeyed && "defect" in instanceProof) {
              const message =
                `register refused: ${String(p.name)}'s token verified, but the verifier verdict proves no usable ` +
                `instance — ${instanceProof.defect}; the daemon cannot key this session without a launch id`
              log.warn?.(message)
              return refuseRegister(
                id,
                typeof p.name === "string" ? p.name : "(no name)",
                {
                  message,
                  data: { kind: "identity-verdict-without-gen", claimed: p.name },
                },
                // This branch fires only when the proof above found no instance, so the record carries NO launch by
                // name rather than recomposing a pair the one predicate just refused.
                { launch_id: null, pid: Number(p.pid ?? 0) },
              )
            }
            if (tokenKeyed ? !hasLaunchParentPid : hasLaunchId !== hasLaunchParentPid) {
              return makeError(
                id,
                -32602,
                tokenKeyed
                  ? "a register keyed by its identity token still requires launchParentPid"
                  : "register requires launchId and launchParentPid together; omit both for legacy transport registration",
              )
            }
            const launchIdRaw = tokenKeyed
              ? (provenInstanceId(verifiedSid, verifiedGen) ?? "")
              : typeof p.launchId === "string"
                ? p.launchId.trim()
                : ""
            const launchParentPidRaw = Number(p.launchParentPid ?? 0)
            const launchIdentityValid =
              launchIdRaw.length > 0 && Number.isSafeInteger(launchParentPidRaw) && launchParentPidRaw > 0
            if ((hasLaunchId || tokenKeyed) && !launchIdentityValid) {
              return makeError(
                id,
                -32602,
                "register launch identity requires a non-empty launchId and positive integer launchParentPid; omit both for legacy transport registration",
              )
            }
            // Only complete absence selects legacy per-transport semantics.
            const launchIdentity = launchIdentityValid ? { id: launchIdRaw, parentPid: launchParentPidRaw } : null

            const isServiceOwner =
              p.principalClass === "service" && launchIdentity !== null && Number(p.pid) === launchIdentity.parentPid
            if (p.principalClass === "service" && !isServiceOwner) {
              return makeError(id, -32602, "a service owner must register its own pid as launchParentPid")
            }

            let role = detectRole(db, { role: p.role as string | undefined })
            if (role === "daemon" || role === "pending") role = "member"

            const isActive = (sid: string): boolean => Array.from(clients.values()).some((c) => c.ctx.sessionId === sid)

            // 15413 — daemon-restart-reconnect adoption. When the daemon
            // SIGHUP-re-execs, the listening socket fd survives but the
            // previously-accepted client connections close on the old
            // process's exit. Adapters reconnect; without this lookup the
            // fresh accept() looks like a brand-new session and the auto-
            // namer re-issues agentN — severing the prior name + chief-claim
            // mapping. (pid, cwd) is the safe key here: same client process
            // → same OS pid + cwd. Falls back to identityToken (weaker —
            // sha256(claude_session_id|cwd|role); see the 2026-05-14
            // adoption-by-identityToken removal note in resolve-name.ts).
            const clientPid = Number(p.pid ?? 0)
            const clientCwd = String(p.project ?? "")
            // A verified token names its own launch. A different session in the same process may share pid/cwd;
            // adopting that session would silently replace the token's actor with its name.
            const pidCwdAdopted = verifiedSid === null ? adoptByPidCwd(db, clientPid, clientCwd, isActive) : null
            // #43635 (@cto d1742978): a returning launch is its registration, found by the launch tuple, never by
            // the label it presents. The adapter presents its frozen spawn-time label, and a rename edits the row's
            // label in place, so a by-label lookup missed every renamed launch. A stored parent start time must still
            // match: a reused parent pid under the same launch id never adopts a stranger's row.
            const launchTupleCandidate = launchIdentity
              ? (db
                  .prepare(
                    `SELECT id, name, role, launch_id, launch_parent_pid, launch_parent_start_time, identity_sid, identity_gen
                     FROM sessions WHERE launch_id = ? AND launch_parent_pid = ? ORDER BY updated_at DESC LIMIT 1`,
                  )
                  .get(launchIdentity.id, launchIdentity.parentPid) as
                  | (PriorSession & {
                      launch_id: string
                      launch_parent_pid: number
                      launch_parent_start_time: string | null
                      identity_sid: string | null
                      identity_gen: number | null
                    })
                  | null)
              : null
            const launchTupleRow =
              launchTupleCandidate !== null &&
              (launchTupleCandidate.launch_parent_start_time === null ||
                judgeLaunchParent(launchTupleCandidate.launch_parent_pid, launchTupleCandidate.launch_parent_start_time)
                  .alive)
                ? launchTupleCandidate
                : null
            const launchPersisted =
              launchTupleRow ??
              (launchIdentity && typeof p.name === "string"
                ? (db
                    .prepare(
                      `SELECT id, name, role, launch_id, launch_parent_pid, launch_parent_start_time, identity_sid, identity_gen
                       FROM sessions WHERE name = ? AND launch_parent_pid = ? AND launch_id IS NOT NULL LIMIT 1`,
                    )
                    .get(p.name, launchIdentity.parentPid) as
                    | (PriorSession & {
                        launch_id: string
                        launch_parent_pid: number
                        launch_parent_start_time: string | null
                        identity_sid: string | null
                        identity_gen: number | null
                      })
                    | null)
                : null)
            const inactiveLaunch = launchPersisted && !isActive(launchPersisted.id) ? launchPersisted : null
            let launchAdopted = inactiveLaunch?.launch_id === launchIdentity?.id ? inactiveLaunch : null
            let persistedPromotionFrom: LaunchIdentity | null = null
            if (inactiveLaunch !== null && launchIdentity !== null && launchAdopted === null) {
              const from = { id: inactiveLaunch.launch_id, parentPid: inactiveLaunch.launch_parent_pid }
              if (
                canPromoteFallbackLaunch(
                  verifiedSid,
                  launchIdentity,
                  from,
                  sessionAuthority(inactiveLaunch),
                  inactiveLaunch.launch_parent_start_time,
                ) &&
                judgeLaunchParent(from.parentPid, inactiveLaunch.launch_parent_start_time).alive
              ) {
                launchAdopted = inactiveLaunch
                persistedPromotionFrom = from
              }
            }
            // A validated launch identity is stronger than the legacy weak
            // identity token. Never let a new launch with different provenance
            // adopt a dead member merely because cwd/role hashed the same.
            let adopted: PriorSession | null = launchIdentity
              ? (pidCwdAdopted ?? launchAdopted)
              : (pidCwdAdopted ?? adoptIdentity(db, identityToken, isActive))
            // #41595: a bare join's weak identity token (cwd + role) proves no lineage, so it never takes a verified seat's
            // row. Adopting it renamed the seat to a flavor name and restated it claimed: the seat's sends were refused and
            // its own relaunch got a fresh row. The join is refused by name, and the seat's row is left as it was.
            if (
              adopted !== null &&
              adopted.id !== pidCwdAdopted?.id &&
              launchIdentity === null &&
              verifiedSid === null &&
              holderIdentity(adopted.id).authority === "verified"
            ) {
              const message =
                `register refused: this join from ${clientCwd || "(no cwd)"} carries no ${HAB_ID_TOKEN_ENV} and no launch ` +
                `identity, but its cwd and role match verified seat ${adopted.name}, whose row is kept; launch it through hab ` +
                "so the seat's token reaches this process, or join from another directory"
              log.warn?.(message)
              broadcast.log(`tribe:dispatcher: ${message}`, "health:identity-token-missing")
              return refuseRegister(
                id,
                typeof p.name === "string" ? p.name : "(no name)",
                { message, data: { kind: "identity-token-missing", reason: "missing", seat: adopted.name } },
                { launch_id: null, pid: clientPid },
              )
            }

            const project = String(p.project ?? process.cwd())
            const projectName = String(p.projectName ?? project.split("/").pop() ?? "unknown")
            const projectId = String(p.projectId ?? resolveProjectId(project))
            const domains = (p.domains as string[]) ?? []
            const peerSocket = (p.peerSocket as string) ?? null

            // Names currently held by live (connected) clients — flavor
            // auto-numbering picks the lowest free integer among these.
            // Counting connected sessions (not DB rows) means a disconnected
            // codex frees `codex1` for the next spawn.
            const takenNames = new Set(Array.from(clients.values()).map((c) => c.name))
            // 15413 — when we adopted via (pid, cwd), inject the prior name
            // into resolveName's param so its existing "p.name set → return
            // verbatim" path picks it up. This is intentionally NOT done for
            // identityToken-only matches (the 2026-05-14 ban on adoption-by-
            // identityToken still stands — only the strictly-stable (pid,
            // cwd) form gets to override the name).
            const pForResolve = pidCwdAdopted ? { ...p, name: pidCwdAdopted.name } : p
            const nameChoice = resolveName({
              p: pForResolve,
              claudeSessionName,
              takenNames,
            })
            // #41597 (@cto ruling (b) at its source): a join that presents the launcher fabricated default
            // name (<flavor>-<ppid>-<pid>) has no seat identity. Naming it codexN hid an upstream ordering bug
            // behind a plausible member; refuse it by name, carrying the launch id, cwd and pid so the cause
            // is fixable from the refusal alone.
            if (nameChoice.kind === "name-missing") {
              const launchId = launchIdentity?.id ?? null
              const message =
                "register refused: this join presents the fabricated default name " +
                JSON.stringify(nameChoice.presented) +
                " instead of a seat name, so it would register an unnamed member; launch it through hab so TRIBE_NAME " +
                "reaches this process (launch " +
                (launchId ?? "(none)") +
                ", cwd " +
                (clientCwd || "(no cwd)") +
                ", pid " +
                String(clientPid) +
                ")"
              log.warn?.(message)
              broadcast.log("tribe:dispatcher: " + message, "health:identity-name-missing")
              return refuseRegister(
                id,
                nameChoice.presented,
                {
                  message,
                  data: {
                    kind: "identity-name-missing",
                    presented: nameChoice.presented,
                    launch_id: launchId,
                    cwd: clientCwd,
                    pid: clientPid,
                  },
                },
                { launch_id: launchId, pid: clientPid },
              )
            }
            let resolvedName = nameChoice.name
            // 21454, #43635 — keep the launch's own label. tribe.rename and explicit tribe.join edit the row's name
            // in place; the adapter's register params still carry the frozen SPAWN-TIME name, so without this a
            // reconnect or daemon-restart re-register silently reverts the identity (three chief-rename losses,
            // 2026-07-17). Guard: never adopt a name held by a LIVE session of a DIFFERENT launch — a demoted
            // predecessor reconnecting must not displace the current legitimate holder.
            if (launchIdentity) {
              // A tombstoned label was reclaimed by another session (rename/join tombstone a non-active holder): the
              // launch no longer owns it, so it registers under the presented name, said out loud.
              const reclaimed = launchTupleRow !== null && isTombstonedSessionName(launchTupleRow.name)
              if (reclaimed) {
                log.warn?.(
                  `stored label "${launchTupleRow.name}" for launch ${launchIdentity.id} was reclaimed by another session; registering as "${resolvedName}"`,
                )
              }
              const persistedRename = launchTupleRow === null || reclaimed ? null : { name: launchTupleRow.name }
              if (persistedRename && persistedRename.name !== resolvedName) {
                if (
                  hooks.identityVerifier &&
                  verifiedSid === null &&
                  isExplicitTribePersonaName(persistedRename.name)
                ) {
                  log.warn?.(
                    `skipped persisted persona rename "${persistedRename.name}" for launch ${launchIdentity.id}: ${HAB_ID_TOKEN_ENV} did not verify; registering as "${resolvedName}"`,
                  )
                } else if (
                  identity.actor !== undefined &&
                  !namesHeldByVerifiedPersona(identity.actor).includes(persistedRename.name)
                ) {
                  // wire-rename-refuse (@cto 71cf50a5 condition 3, 5d2291ef item 3): a verified session answers only to
                  // the two names its persona may hold, so a stored label to any other name is stale. Re-applying it
                  // would bring back the fault the join/rename refusal closes; the register restates the row under the
                  // presented name, so no later reconnect reads it again. An exempt label (a successor's claimed
                  // <base>) falls through and is honoured.
                  log.warn?.(
                    `skipped saved rename "${persistedRename.name}" for launch ${launchIdentity.id}: its ${HAB_ID_TOKEN_ENV} verifies "${identity.actor}"; registering as "${resolvedName}" and the row takes that name`,
                  )
                } else {
                  const liveHolder = Array.from(clients.values()).find(
                    (client) => client.id !== connId && client.name === persistedRename.name,
                  )
                  const differentLaunchHolder =
                    liveHolder !== undefined &&
                    !(
                      liveHolder.launchId === launchIdentity.id &&
                      liveHolder.launchParentPid === launchIdentity.parentPid
                    )
                  if (differentLaunchHolder) {
                    log.warn?.(
                      `persisted rename "${persistedRename.name}" for launch ${launchIdentity.id} is held by a live different-launch session; registering as "${resolvedName}"`,
                    )
                  } else {
                    log.info?.(
                      `re-applied persisted runtime rename: ${resolvedName} → ${persistedRename.name} (launch ${launchIdentity.id})`,
                    )
                    resolvedName = persistedRename.name
                  }
                }
              }
            }
            // A bare request may resolve to a persona through pid/cwd adoption, the
            // harness's `claudeSessionName`, or the persisted runtime rename re-applied
            // above. Judge the effective name before any row is reused.
            if (hooks.identityVerifier && identity.personaTokenDefect && isExplicitTribePersonaName(resolvedName)) {
              const refusal = missingPersonaTokenRefusal(resolvedName, identity.personaTokenDefect, "register")
              return refuseRegister(id, resolvedName, refusal, {
                launch_id: provenInstanceId(verifiedSid, verifiedGen),
                pid: Number(p.pid ?? 0),
              })
            }
            // Class belongs to the resolved identity, not the optional caller
            // name. PID/cwd adoption and persisted renames must not turn an
            // expired service into an agent with disconnected recovery rights.
            const priorServices = db
              .prepare(
                `SELECT id, name, principal_class, launch_id, launch_parent_pid FROM sessions
               WHERE principal_class = 'service' AND
                 (name = ? OR id = ? OR (launch_id = ? AND launch_parent_pid = ?))`,
              )
              .all(
                resolvedName,
                adopted?.id ?? null,
                launchIdentity?.id ?? null,
                launchIdentity?.parentPid ?? null,
              ) as LaunchAuthorityRow[]
            if (priorServices.length > 0 && p.principalClass === "agent") {
              return makeError(id, -32602, "register cannot change a service launch into an agent launch")
            }
            const principalClass = p.principalClass === "service" || priorServices.length > 0 ? "service" : "agent"
            if (principalClass === "service" && !isServiceOwner) {
              const authorized = priorServices.some(
                (prior) =>
                  prior.launch_id === launchIdentity?.id &&
                  prior.launch_parent_pid === launchIdentity?.parentPid &&
                  hasLaunchAuthority(prior),
              )
              if (!authorized) {
                return refuseRegister(
                  id,
                  resolvedName,
                  {
                    message:
                      `launch authority for ${resolvedName} is unavailable; its service owner is disconnected or ` +
                      "the current launch tuple was not supplied",
                    data: { kind: "launch-authority-unavailable", reason: "owner-transport-disconnected" },
                  },
                  { launch_id: provenInstanceId(verifiedSid, verifiedGen), pid: Number(p.pid ?? 0) },
                )
              }
            }
            const launchFanIn = findLaunchFanIn(
              resolvedName,
              clientPid,
              launchIdentity,
              connId,
              tokenKeyed ? verifiedSid : null,
            )
            if (launchFanIn) {
              const { holder, launch, transportClass, promotedFrom } = launchFanIn
              // The holder's role describes its already attached transport.
              // This registration adds a separate transport with its own role:
              // a push watch must not turn the pull member into a watch, and a
              // later member must not inherit the watch's role.
              const holderTransportRole = holder.role
              const attachingTransportRole = role
              if (attachingTransportRole === "member" && holder.ctx.getRole() !== "member") {
                holder.ctx.setRole("member")
                db.prepare("UPDATE sessions SET role = 'member' WHERE id = ?").run(holder.ctx.sessionId)
              }
              // Backfill the durable one-shot fence when multiple transports
              // from a launch fan in before any cross-launch contention.
              if (p.takeover === true && typeof p.name === "string") {
                claimLaunchTakeover(resolvedName, launch, connId)
              }
              if (promotedFrom === undefined) {
                promoteSessionLaunchIdentity(holder.ctx.sessionId, launch, identityToken)
              } else {
                // findLaunchFanIn promotes only for a token-keyed register, which carries both.
                rekeyPromotedFallbackLaunch(holder, promotedFrom, launch, {
                  sid: verifiedSid as string,
                  gen: verifiedGen as number,
                })
              }
              if (verifiedSid !== null) {
                db.prepare(
                  "UPDATE sessions SET identity_sid = ?, verified_id_token = ?, identity_gen = ? WHERE id = ?",
                ).run(verifiedSid, verifiedToken, verifiedGen, holder.ctx.sessionId)
              }
              if (filterMode !== undefined) applyLaunchDeclaredFilter(holder.ctx, filterMode)
              const client = applyClient(connId, {
                name: holder.name,
                role: attachingTransportRole,
                domains: holder.domains,
                principalClass: holder.principalClass ?? "agent",
                project,
                projectName,
                projectId,
                pid: clientPid,
                launchId: launch.id,
                launchParentPid: launch.parentPid,
                verifiedHabitatRoot: identity.habitatRoot,
                verifiedName: identity.actor,
                claudeSessionId,
                peerSocket,
                ctx: holder.ctx,
                protocolVersion: negotiatedProtocolVersion ?? null,
                delivery,
                showsText,
                adapterExitRecord,
              })
              registry.markTransportConnected(client.ctx.sessionId)
              log.debug?.("transport.attached", {
                ...identityLogFields(client),
                operation: "register",
                transport_class: transportClass,
                holder_transport_role: holderTransportRole,
                attaching_transport_role: attachingTransportRole,
              })
              if (client.delivery === "push" && countUnackedAttention(client.ctx, client.name) > 0) {
                setImmediate(() => {
                  notifyWakeupForReplay(client.ctx.sessionId, client.name, connId)
                })
              }
              const coordState = db
                .prepare("SELECT key, value FROM coordination WHERE project_id = ?")
                .all(projectId) as Array<{ key: string; value: string | null }>
              return makeResponse(id, {
                sessionId: client.ctx.sessionId,
                // 25074 3c-2b (@cto b58e4715): the launch identity this register was keyed under, which the client
                // certifies its members row against; for a token register only the daemon knows it (`<sid>@<gen>`).
                launchId: client.launchId,
                launchParentPid: client.launchParentPid,
                name: client.name,
                role: client.role,
                principalClass: client.principalClass,
                // #44809: the socket this reply certifies is identified, never a `pending-*` transport.
                identified: client.role !== "pending",
                transportDelivery: client.delivery,
                delivery: registry.getSessionDelivery(client.ctx.sessionId),
                protocolVersion: negotiatedProtocolVersion ?? TRIBE_PROTOCOL_VERSION,
                supportedProtocolVersions: [...TRIBE_SUPPORTED_PROTOCOL_VERSIONS],
                coordinationState: coordState,
                daemon: { pid: process.pid, uptime: Math.floor((Date.now() - socket.startedAt) / 1000) },
              })
            }
            // A managed successor does not take the older generation's name by closing its socket. The verifier
            // already decided that the new token is live; its optional kernel observation decides whether this is
            // the exact Ag incarnation we may ask the old launch to yield. Both outcomes refuse this competing
            // register, leaving the incumbent and its pull bootstrap attached. The habitat selects the incident
            // owner and the observation/actuation phase; standalone Tribe keeps its existing takeover semantics.
            if (t.config.duplicateIncidentOwner && verifiedSid !== null && verifiedGen !== null) {
              const predecessors = Array.from(clients.values()).filter((candidate) => {
                if (candidate.id === connId || candidate.name !== resolvedName) return false
                const held = holderIdentity(candidate.ctx.sessionId)
                return (
                  held.authority === "verified" &&
                  held.sid === verifiedSid &&
                  held.gen !== null &&
                  held.gen < verifiedGen
                )
              })
              if (predecessors.length > 0) {
                const predecessorSessions = new Set(predecessors.map((candidate) => candidate.ctx.sessionId))
                const predecessor = predecessors[0]
                if (predecessor === undefined) throw new Error("duplicate predecessor vanished after nonempty check")
                const held = holderIdentity(predecessor.ctx.sessionId)
                if (held.gen === null) throw new Error("verified duplicate predecessor has no generation")
                const stored = db
                  .prepare("SELECT launch_parent_pid, launch_parent_start_time FROM sessions WHERE id = ?")
                  .get(predecessor.ctx.sessionId) as {
                  launch_parent_pid: number | null
                  launch_parent_start_time: string | null
                } | null
                const oldPid = stored?.launch_parent_pid ?? null
                const oldBirth = stored?.launch_parent_start_time ?? null
                const newPid = identity.observedAgPid ?? null
                const newBirth = identity.observedAgStartTime ?? null
                const oldObserved = oldPid === null ? null : readProcessStartTime(oldPid)
                const newObserved = newPid === null ? null : readProcessStartTime(newPid)
                const watch = predecessors.find(
                  (candidate) =>
                    candidate.role === "watch" &&
                    candidate.ctx.sessionId === predecessor.ctx.sessionId &&
                    candidate.pid === oldPid &&
                    candidate.launchParentPid === oldPid &&
                    !candidate.socket.destroyed &&
                    candidate.socket.writable,
                )
                const proofGap =
                  predecessorSessions.size !== 1
                    ? "multiple incumbent sessions"
                    : identity.habitatRoot === undefined ||
                        predecessor.verifiedHabitatRoot === undefined ||
                        identity.habitatRoot !== predecessor.verifiedHabitatRoot
                      ? "successor and incumbent verified habitats are absent or different"
                      : oldPid === null || oldBirth === null || oldObserved !== oldBirth
                        ? "incumbent Ag PID/birth is absent, unreadable or changed"
                        : newPid === null ||
                            newBirth === null ||
                            launchIdentity?.parentPid !== newPid ||
                            newObserved !== newBirth ||
                            newPid === oldPid
                          ? "successor Ag PID/birth is absent, unreadable or differs from its launch parent"
                          : null
                const subject = `duplicate-join-${encodeURIComponent(resolvedName)}`
                // 34667: what the owner needs to tell a dead record from a second live process — both Ag incarnations as
                // recorded and as observed now, which proof branch fired, and the incumbent's transport and socket state.
                const incarnations = {
                  incumbent: {
                    generation: held.gen,
                    agPid: oldPid,
                    agBirth: oldBirth,
                    agObservedBirth: oldObserved,
                    transportPid: predecessor.pid,
                    transportAlive: predecessor.pid > 0 && readProcessStartTime(predecessor.pid) !== null,
                    socketDestroyed: predecessor.socket.destroyed,
                    socketWritable: predecessor.socket.writable,
                    connectedForMs: Date.now() - predecessor.registeredAt,
                  },
                  successor: {
                    generation: verifiedGen,
                    agPid: newPid,
                    agBirth: newBirth,
                    agObservedBirth: newObserved,
                    launchParentPid: launchIdentity?.parentPid ?? null,
                    transportPid: clientPid,
                  },
                }
                const summary =
                  proofGap === null
                    ? `${resolvedName}: verified live generation ${verifiedGen} (Ag ${newPid}/${newBirth}) ` +
                      `competes with generation ${held.gen} (Ag ${oldPid}/${oldBirth}); ` +
                      `${t.config.duplicateYieldMode === "act" ? "yield notice armed" : "would request yield"}; ` +
                      `${watch ? "authenticated watch attached" : "old Ag watch absent"}`
                    : `${resolvedName}: verified generation ${verifiedGen} competes with generation ${held.gen}, ` +
                      `but exact incarnation proof is unavailable: ${proofGap}; no yield notice`
                const duplicateIncident = { emitter: "wire", subject, condition: "conflict" } as const
                activeDuplicateJoins.add(subject)
                dispatcherEdgeAlerts.emit({
                  emitter: duplicateIncident.emitter,
                  subject: duplicateIncident.subject,
                  condition: duplicateIncident.condition,
                  state: "firing",
                  owner: t.config.duplicateIncidentOwner,
                  summary,
                  extra: { reason: proofGap, ...incarnations },
                })
                log.warn?.(summary)
                if (proofGap === null && t.config.duplicateYieldMode === "act") {
                  if (watch === undefined) {
                    log.error?.(`${resolvedName}: successor yield notice could not be sent: old Ag watch absent`)
                  } else {
                    try {
                      // A successful write queues a notice; only old Ag's later stop/exit observation proves yield.
                      watch.socket.write(
                        makeNotification("successor_yield", {
                          seat: resolvedName,
                          habitatRoot: identity.habitatRoot,
                          sid: verifiedSid,
                          incumbentGeneration: held.gen,
                          incumbentAgPid: oldPid,
                          incumbentAgStartTime: oldBirth,
                          successorGeneration: verifiedGen,
                          successorAgPid: newPid,
                          successorAgStartTime: newBirth,
                        }),
                      )
                      let notified = notifiedSuccessorYields.get(watch)
                      if (notified === undefined) {
                        notified = new Set<string>()
                        notifiedSuccessorYields.set(watch, notified)
                      }
                      notified.add(`${held.gen}:${verifiedGen}`)
                    } catch (error) {
                      log.error?.(`${resolvedName}: successor yield notice write failed: ${String(error)}`)
                    }
                  }
                }
                return refuseRegister(
                  id,
                  resolvedName,
                  {
                    message: `register refused: ${summary}`,
                    data: {
                      kind: "verified-duplicate-join",
                      reason: proofGap ?? "incumbent-yield-pending",
                      incumbentGeneration: held.gen,
                      successorGeneration: verifiedGen,
                      ...incarnations,
                    },
                  },
                  // 29686 (@cto B1 of c81bc71d): the record names the instance the VERIFIER proved, the successor's
                  // own sid@gen, through the one producer. WATCH reads this kind as indeterminate (@cto ef17a16d): a
                  // handoff state the successor's own retry resolves, so the value is the reader's evidence, not a
                  // current-process match.
                  { launch_id: provenInstanceId(verifiedSid, verifiedGen), pid: clientPid },
                )
              }
            }
            const samePidHolder = findSamePidNameHolder(resolvedName, clientPid, connId)
            if (samePidHolder) {
              adopted = { id: samePidHolder.ctx.sessionId, name: samePidHolder.name, role: samePidHolder.role }
              if (!p.role && samePidHolder.role === "member") {
                role = samePidHolder.role
              }
              log.info?.(`Replacing live self-registration for ${resolvedName} pid=${clientPid}`)
              displaceClient(samePidHolder, "self-registration-replaced")
            }

            // 25074 3b/3c — authority precedence on a name (displacementRule, @cto §10). A registration the rule bars
            // from displacing a connected holder (takeover, or 21052's token displacement, below) is refused as a
            // foreign identity (24767), and the holder's session and inbox are untouched. A verified registration
            // displaces a holder that only claimed the name, and the holder's journal says why.
            const precedenceRefusal = (holder: ClientSession): string | null => {
              const held = holderIdentity(holder.ctx.sessionId)
              const holderAuthority = held.authority
              // 25074 3c-2a — the fence is generation-aware between two verified instances of one session: a higher
              // gen is the successor's takeover (the holder is told), a lower one is stale and refused by name.
              // The same gen fanned in above; reaching here with it is a second instance claiming one generation.
              if (
                claimantAuthority === "verified" &&
                holderAuthority === "verified" &&
                held.sid === verifiedSid &&
                held.gen !== null &&
                verifiedGen !== null &&
                verifiedGen <= held.gen
              ) {
                const stale = verifiedGen < held.gen
                const holderParent =
                  holder.launchParentPid === null ? "no launch parent" : `launch parent ${holder.launchParentPid}`
                const message = stale
                  ? `register refused: ${resolvedName} generation ${verifiedGen} is older than the live ` +
                    `holder's generation ${held.gen} (pid ${holder.pid}); a stale instance never displaces its successor`
                  : `register refused: ${resolvedName} generation ${verifiedGen} is already held by a live instance ` +
                    `(pid ${holder.pid}, ${holderParent}) under another launch parent`
                // #42100 (@cto 18d07792): a duplicate clears when its holder leaves, and its claimant retries until
                // then, so it is said at the episode's first refusal and every DUPLICATE_STILL_SAID_EVERY_MS after,
                // never once per retry. A stale generation is terminal: its claimant does not retry, so it is said each time.
                const episode = stale ? undefined : registrationRefusals.episode(resolvedName)
                if (stale || registrationRefusals.sayDue(resolvedName, Date.now(), DUPLICATE_STILL_SAID_EVERY_MS)) {
                  log.warn?.(
                    episode === undefined
                      ? message
                      : `${message}; still refused after ${episode.attempts + 1} attempts over ${Math.round((Date.now() - episode.since) / 60_000)} min`,
                  )
                }
                return refuseRegister(
                  id,
                  resolvedName,
                  {
                    message,
                    data: {
                      kind: "foreign-identity-transport",
                      reason: stale ? "identity-generation-stale" : "identity-generation-duplicate",
                      transport: { name: resolvedName, gen: verifiedGen },
                      holder: {
                        name: holder.name,
                        gen: held.gen,
                        pid: holder.pid,
                        launchParentPid: holder.launchParentPid,
                      },
                    },
                  },
                  // 29686 (@cto B1 of c81bc71d): the one producer, never `launchIdentity.id`. This arm is reachable
                  // only for two VERIFIED instances of one session, so the value it records is the instance the token
                  // proved, unchanged from what the launch identity named here.
                  {
                    target: holder.ctx.sessionId,
                    launch_id: provenInstanceId(verifiedSid, verifiedGen),
                    pid: clientPid,
                  },
                )
              }
              if (displacementRule(holderAuthority, claimantAuthority) === "allowed") return null
              const message =
                `register refused: this transport claims ${resolvedName} with ${claimantAuthority} authority, ` +
                `but a live ${holderAuthority} session holds it (pid ${holder.pid}), and it never displaces a live ` +
                "session that outranks it; start this transport from the seat's own managed launch."
              log.warn?.(message)
              return refuseRegister(
                id,
                resolvedName,
                {
                  message,
                  data: {
                    kind: "foreign-identity-transport",
                    reason: "identity-precedence",
                    transport: { name: resolvedName, authority: claimantAuthority },
                    holder: { name: holder.name, authority: holderAuthority },
                  },
                },
                // 29686 (@cto B1 of c81bc71d): the one producer, never `launchIdentity.id`. Here it answers NULL: this
                // arm refuses a CLAIMED claimant (identity-verifier.ts's claimed arm), so no verdict proved a sid or a
                // gen and there is no instance to record — the row pins that, and a literal null would pin nothing.
                { target: holder.ctx.sessionId, launch_id: provenInstanceId(verifiedSid, verifiedGen), pid: clientPid },
              )
            }
            if (claimantAuthority === "verified") {
              for (const holder of Array.from(clients.values())) {
                if (holder.id === connId || holder.name !== resolvedName) continue
                if (holderIdentity(holder.ctx.sessionId).authority !== "claimed") continue
                log.warn?.(
                  `identity displacement: a verified registration supersedes the claimed holder of "${resolvedName}" (old pid ${holder.pid}, old session ${holder.ctx.sessionId}, new pid ${clientPid})`,
                )
                logEvent(holder.ctx, "session.superseded", undefined, {
                  name: resolvedName,
                  old_pid: holder.pid,
                  new_pid: clientPid,
                  reason: "a verified identity displaced a claimed holder (25074)",
                })
                displaceClient(holder, "identity-displacement")
              }
            }

            // 20703 — explicit-persona takeover. A managed respawn (adapter sends
            // takeover=true only for explicit @persona launch names) supersedes a
            // LIVE holder of the same name instead of failing loud: a stale MCP
            // child from a replaced/ad-hoc parent session must not squat a numbered
            // worker identity until a human kills it. The retired holder's socket is
            // destroyed; when that stale child reconnects and re-registers, it hits
            // the normal conflict path below and exits nonzero (c0b8caf) — the
            // squatter dies cleanly. Non-takeover registrations keep fail-loud
            // semantics via deduplicateName. Guarded on an explicit requested name
            // so auto-named sessions can never steal.
            if (p.takeover === true && typeof p.name === "string") {
              // TRIBE_TAKEOVER is inherited by every MCP adapter in one
              // provider launch. Treat it as a launch-scoped, durable
              // capability: the first registration consumes it, including a
              // no-contention registration. Otherwise a fresh adapter from a
              // displaced launch can replay the env bit and steal the persona
              // back from its deliberate successor (21049).
              const holders = Array.from(clients.values()).filter(
                (client) => client.id !== connId && client.name === resolvedName,
              )
              const holder = holders[0]
              // #42100 (@cto 18d07792): the precedence fence runs BEFORE the launch's takeover is spent. A claimant it
              // refuses took nothing, so its capability stays unspent; spending it first made every retry of a live
              // duplicate a "takeover replay" name conflict, and the duplicate never cleared once its holder left.
              for (const displaced of holders) {
                const refusal = precedenceRefusal(displaced)
                if (refusal !== null) return refusal
              }
              const takeoverAuthorized = !launchIdentity || claimLaunchTakeover(resolvedName, launchIdentity, connId)
              if (holder && takeoverAuthorized) {
                const oldPids = [...new Set(holders.map((client) => client.pid))]
                log.warn?.(
                  `takeover: superseding live holder of "${resolvedName}" (old pid ${holder.pid}, old pids ${oldPids.join(",")}, old session ${holder.ctx.sessionId}, new pid ${clientPid})`,
                )
                logEvent(holder.ctx, "session.superseded", undefined, {
                  name: resolvedName,
                  old_pid: holder.pid,
                  old_pids: oldPids,
                  new_pid: clientPid,
                  reason: "explicit-persona takeover (20703)",
                })
                for (const replaced of holders) displaceClient(replaced, "explicit-takeover")
              } else if (holder) {
                log.warn?.(
                  `takeover replay refused for "${resolvedName}" (launch ${launchIdentity?.id ?? "legacy"}, holder pid ${holder.pid}, claimant pid ${clientPid})`,
                )
              }
            }

            // 21052 — asymmetric identity displacement. A token-BEARING explicit-
            // persona claim supersedes a token-LESS live holder WITHOUT takeover:
            // unmanaged carriers (CLI drains register with no identityToken) can
            // grab a persona name across a daemon restart and then the managed
            // adapter's re-register conflict exit — 20703's squatter cleanup,
            // correct for adapter-vs-adapter — permanently kills the wrong party
            // (the 19442 agent/4 adapter death). One-directional by construction:
            // a token-less claimant never displaces anyone, and token-vs-token
            // keeps fail-loud semantics, so 21049's mutual-eviction loop stays
            // impossible.
            if (typeof p.name === "string" && identityToken) {
              const holder = Array.from(clients.values()).find((c) => c.id !== connId && c.name === resolvedName)
              if (holder) {
                const holderRow = db
                  .prepare("SELECT identity_token FROM sessions WHERE id = ?")
                  .get(holder.ctx.sessionId) as { identity_token: string | null } | null
                if (!holderRow?.identity_token) {
                  const refusal = precedenceRefusal(holder)
                  if (refusal !== null) return refusal
                  log.warn?.(
                    `identity displacement: superseding token-less holder of "${resolvedName}" (old pid ${holder.pid}, old session ${holder.ctx.sessionId}, new pid ${clientPid})`,
                  )
                  logEvent(holder.ctx, "session.superseded", undefined, {
                    name: resolvedName,
                    old_pid: holder.pid,
                    new_pid: clientPid,
                    reason: "identity displacement of token-less holder (21052)",
                  })
                  displaceClient(holder, "identity-displacement")
                }
              }
            }

            const name = deduplicateName(resolvedName)
            const pid = Number(p.pid ?? 0)

            const clientCtx = createTribeContext({
              db,
              stmts,
              sessionId: adopted?.id ?? randomUUID(),
              sessionRole: role,
              initialName: name,
              domains,
              claudeSessionId,
              claudeSessionName,
              onMessageInserted,
            })

            // @km/infra/15641 Phase 1 — per-session account/provider label
            // sourced from `ag` (which sets TRIBE_ACCOUNT/TRIBE_PROVIDER env
            // vars at backend-launch time). Tribe just stores the label so
            // tribe.members can answer "which account is each session on?";
            // quota poll + threshold logic live in ag, not tribe.
            const account = typeof p.account === "string" ? p.account : null
            const provider = typeof p.provider === "string" ? p.provider : null
            // 25688 (@cto 7b5b85c7): a token-less register that adopts a verified row of its OWN launch (same launch id,
            // same parent) is that launch reconnecting, so the row keeps its verification. Read before registerSession
            // restates the row; any other token-less register still reads as unverified.
            const ownLaunchVerification =
              verifiedSid === null && launchIdentity !== null
                ? (db
                    .prepare(
                      `SELECT identity_sid, verified_id_token, identity_gen FROM sessions
                       WHERE id = ? AND launch_id = ? AND launch_parent_pid = ? AND identity_sid IS NOT NULL`,
                    )
                    .get(clientCtx.sessionId, launchIdentity.id, launchIdentity.parentPid) as {
                    identity_sid: string
                    verified_id_token: string | null
                    identity_gen: number | null
                  } | null)
                : null
            if (
              persistedPromotionFrom !== null &&
              launchIdentity !== null &&
              verifiedSid !== null &&
              verifiedGen !== null
            ) {
              rekeyPromotedFallbackLaunch({ name, ctx: clientCtx }, persistedPromotionFrom, launchIdentity, {
                sid: verifiedSid,
                gen: verifiedGen,
              })
            }
            registerSession(
              clientCtx,
              projectId,
              (sid) => registry.hasActiveTransport(sid),
              identityToken,
              pid,
              delivery,
              project,
              account,
              provider,
              launchIdentity?.id ?? null,
              launchIdentity?.parentPid ?? null,
              displacedSessionIds,
              verifiedSid !== null && verifiedGen !== null ? { sid: verifiedSid, gen: verifiedGen } : null,
            )
            db.prepare("UPDATE sessions SET principal_class = ? WHERE id = ?").run(principalClass, clientCtx.sessionId)
            // Every register restates the session's verification: an adopted session re-registering without a token
            // it can verify is no longer served as verified, unless it is its own launch reconnecting (25688).
            const restated = ownLaunchVerification ?? {
              identity_sid: verifiedSid,
              verified_id_token: verifiedToken,
              identity_gen: verifiedSid === null ? null : verifiedGen,
            }
            db.prepare(
              "UPDATE sessions SET identity_sid = ?, verified_id_token = ?, identity_gen = ? WHERE id = ?",
            ).run(restated.identity_sid, restated.verified_id_token, restated.identity_gen, clientCtx.sessionId)
            // G9 P0 row 7 — the launch's adapter-exit record, named by the plugin
            // supervisor that appends to it. Omission keeps a reconnecting
            // session's stored path, as it does for account and provider.
            // Apply launch-declared admission before applyClient makes this
            // session visible to the broadcast fanout. Omission preserves a
            // reconnecting session's stored preference; an explicit mode is
            // authoritative and clears stale time/topic dimensions.
            if (filterMode !== undefined) applyLaunchDeclaredFilter(clientCtx, filterMode)

            const client = applyClient(connId, {
              name,
              role,
              domains,
              principalClass,
              project,
              projectName,
              projectId,
              pid,
              launchId: launchIdentity?.id ?? null,
              launchParentPid: launchIdentity?.parentPid ?? null,
              verifiedHabitatRoot: identity.habitatRoot,
              verifiedName: identity.actor,
              claudeSessionId,
              peerSocket,
              ctx: clientCtx,
              protocolVersion: negotiatedProtocolVersion ?? null,
              delivery,
              showsText,
              adapterExitRecord,
            })
            registry.markTransportConnected(client.ctx.sessionId)
            clearEndedDuplicateJoin(client, verifiedSid, verifiedGen)

            resetOffsetsToTail(client)
            announceJoin(client)
            log.info?.("session.identified", {
              ...identityLogFields(client),
              operation: "register",
            })
            if (client.delivery === "push" && countUnackedAttention(client.ctx, client.name) > 0) {
              setImmediate(() => {
                notifyWakeupForReplay(client.ctx.sessionId, client.name, connId)
              })
            }

            const coordState = db
              .prepare("SELECT key, value FROM coordination WHERE project_id = ?")
              .all(projectId) as Array<{ key: string; value: string | null }>

            const cleared = registrationRefusals.registered(name)
            if (cleared !== undefined && cleared.attempts > 1) {
              log.info?.(
                `${name}: registered after ${cleared.attempts} refused attempts (${cleared.kind}) over ${Math.round((Date.now() - cleared.since) / 1000)} s`,
              )
            }
            return makeResponse(id, {
              sessionId: clientCtx.sessionId,
              // 25074 3c-2b (@cto b58e4715): the launch identity this register was keyed under (null for a legacy
              // per-transport register), which the client certifies its members row against.
              launchId: client.launchId,
              launchParentPid: client.launchParentPid,
              name,
              role,
              principalClass,
              protocolVersion: negotiatedProtocolVersion ?? TRIBE_PROTOCOL_VERSION,
              // #44809: the socket this reply certifies is identified, never a `pending-*` transport.
              identified: client.role !== "pending",
              transportDelivery: client.delivery,
              delivery: registry.getSessionDelivery(client.ctx.sessionId),
              supportedProtocolVersions: [...TRIBE_SUPPORTED_PROTOCOL_VERSIONS],
              coordinationState: coordState,
              daemon: { pid: process.pid, uptime: Math.floor((Date.now() - socket.startedAt) / 1000) },
            })
          }

          case "successor_yield_outcome": {
            const client = clients.get(connId)
            if (
              t.config.duplicateYieldMode !== "act" ||
              !t.config.duplicateIncidentOwner ||
              client?.role !== "watch" ||
              client.launchId === null ||
              client.launchParentPid === null ||
              client.verifiedHabitatRoot === undefined
            ) {
              return makeError(id, -32003, "successor yield outcome requires an authenticated managed launch watch")
            }
            const allowed = new Set(["outcome", "reason", "incumbentGeneration", "successorGeneration"])
            if (Object.keys(p).length !== allowed.size || Object.keys(p).some((key) => !allowed.has(key))) {
              return makeError(id, -32602, "successor yield outcome accepts only outcome, reason and generation pair")
            }
            const outcome = p.outcome
            const reason = p.reason
            const incumbentGeneration = p.incumbentGeneration
            const successorGeneration = p.successorGeneration
            if (
              (outcome !== "refused" && outcome !== "no-effect" && outcome !== "unknown-after-write") ||
              typeof reason !== "string" ||
              reason.trim().length === 0 ||
              reason.length > 512 ||
              !Number.isSafeInteger(incumbentGeneration) ||
              !Number.isSafeInteger(successorGeneration) ||
              (successorGeneration as number) <= (incumbentGeneration as number) ||
              holderIdentity(client.ctx.sessionId).gen !== incumbentGeneration
            ) {
              return makeError(
                id,
                -32602,
                "successor yield outcome has invalid result, bounded reason or generation pair",
              )
            }
            const notified = notifiedSuccessorYields.get(client)
            if (!notified?.has(`${incumbentGeneration as number}:${successorGeneration as number}`)) {
              return makeError(
                id,
                -32003,
                "successor yield outcome does not match this watch's notified generation pair",
              )
            }
            const duplicateSubject = `duplicate-join-${encodeURIComponent(client.name)}`
            // Admitted against in-memory activeDuplicateJoins: after a Wire restart a yield outcome for a pre-restart
            // duplicate is refused (-32003, loud) until the duplicate is re-detected (@cto f3e97575).
            if (!activeDuplicateJoins.has(duplicateSubject)) {
              return makeError(id, -32003, `${client.name}: no open duplicate incident for successor yield outcome`)
            }
            const incumbent = incumbentGeneration as number
            const successor = successorGeneration as number
            const summary =
              `${client.name}: generation ${incumbent} yield to ${successor} ` + `stop ${outcome}: ${reason}`
            log.warn?.(summary)
            return makeResponse(id, { updated: true })
          }

          case "host_turn_started_v1": {
            const client = clients.get(connId)
            if (client?.role !== "member" || client.launchId === null || client.launchParentPid === null) {
              return makeError(id, -32003, "Turn-start receipt requires a launch-authenticated member connection")
            }
            if (
              Object.prototype.hasOwnProperty.call(p, "session") ||
              Object.prototype.hasOwnProperty.call(p, "session_name") ||
              Object.prototype.hasOwnProperty.call(p, "launch_id") ||
              Object.prototype.hasOwnProperty.call(p, "launch_parent_pid")
            ) {
              return makeError(id, -32602, "Turn-start receipt session and launch identity are daemon-derived")
            }
            const controllerSessionId = requiredNonEmptyString(p.controller_session_id)
            const providerSessionId = requiredNonEmptyString(p.provider_session_id)
            const providerTurnId = requiredNonEmptyString(p.provider_turn_id)
            const startedAt = p.started_at
            if (controllerSessionId === null || providerSessionId === null || providerTurnId === null) {
              return makeError(
                id,
                -32602,
                "Turn-start receipt requires non-empty controller_session_id, provider_session_id, and provider_turn_id",
              )
            }
            if (!Number.isSafeInteger(startedAt) || Number(startedAt) < 0) {
              return makeError(id, -32602, "Turn-start receipt started_at must be a non-negative safe integer")
            }
            const receivedAt = Date.now()
            const inserted = stmts.insertTurnStartReceipt.run({
              $session: client.name,
              $launch_id: client.launchId,
              $launch_parent_pid: client.launchParentPid,
              $controller_session_id: controllerSessionId,
              $provider_session_id: providerSessionId,
              $provider_turn_id: providerTurnId,
              $started_at: Number(startedAt),
              $received_at: receivedAt,
            })
            return makeResponse(id, {
              recorded: true,
              duplicate: inserted.changes === 0,
              session: client.name,
              launch_id: client.launchId,
              launch_parent_pid: client.launchParentPid,
              received_at: receivedAt,
            })
          }

          /**
           * #38555 slice 2 (@cto ac37d401): the caller's own turn ended. The token-verified launch row names the
           * session and launch (resolveInboxTarget refuses a caller-supplied session or parent pid), and the receipt
           * time is the daemon's clock. acted-after.ts reads the newest one as an act, so a non-ball row this push
           * seat was handed with its body before now is retired; balls, directives and pull seats are untouched.
           */
          case "cli_turn_end_receipt_by_launch_v1": {
            if (Object.prototype.hasOwnProperty.call(p, "received_at")) {
              return makeError(id, -32602, "Turn-end receipt time is daemon-stamped; received_at is not accepted")
            }
            const target = await resolveInboxTarget(p, { mode: "launch" }, connId)
            if ("errorCode" in target) return makeError(id, target.errorCode, target.errorMessage, target.errorData)
            if (target.launchId === undefined || target.launchParentPid === undefined) {
              return makeError(id, -32003, "Turn-end receipt launch authority is incomplete")
            }
            const receivedAt = Date.now()
            recordTurnEndReceipt(db, {
              session: target.sessionName,
              launchId: target.launchId,
              launchParentPid: target.launchParentPid,
              receivedAt,
            })
            return makeResponse(id, {
              recorded: true,
              session: target.sessionName,
              launch_id: target.launchId,
              launch_parent_pid: target.launchParentPid,
              received_at: receivedAt,
            })
          }

          /**
           * A turn receipt is a liveness fact without mailbox content. Any verified identity may read another
           * session's receipt by explicit name; the by-launch form remains a token-bound self-read. If receipts ever
           * contain message content, the explicit form must inherit mailbox-read authorization.
           */
          case "cli_turn_start_receipt":
          case "cli_turn_start_receipt_by_launch_v1": {
            const explicit = method === "cli_turn_start_receipt"
            const target = await resolveInboxTarget(p, explicit ? { mode: "explicit" } : { mode: "launch" }, connId)
            if ("errorCode" in target) return makeError(id, target.errorCode, target.errorMessage, target.errorData)
            if (explicit) {
              const verified = await verifyOneShotToken(undefined, p.id_token, connId)
              if (!("verdict" in verified)) {
                return makeError(id, verified.errorCode, verified.errorMessage, verified.errorData)
              }
            }
            const named = explicit
              ? (db
                  .prepare(
                    "SELECT launch_id, launch_parent_pid FROM sessions WHERE name = $name ORDER BY updated_at DESC LIMIT 1",
                  )
                  .get({ $name: target.sessionName }) as {
                  launch_id: string | null
                  launch_parent_pid: number | null
                } | null)
              : null
            const launchId = explicit ? named?.launch_id : target.launchId
            const launchParentPid = explicit ? named?.launch_parent_pid : target.launchParentPid
            if (launchId == null || launchParentPid == null) {
              return makeError(id, -32003, "Turn-start receipt launch authority is incomplete")
            }
            const receipt = stmts.getLatestTurnStartReceipt.get({
              $session: target.sessionName,
              $launch_id: launchId,
              $launch_parent_pid: launchParentPid,
            }) as Record<string, unknown> | null
            return makeResponse(id, {
              session: target.sessionName,
              launch_id: launchId,
              launch_parent_pid: launchParentPid,
              receipt_seq: receipt?.receipt_seq ?? null,
              controller_session_id: receipt?.controller_session_id ?? null,
              provider_session_id: receipt?.provider_session_id ?? null,
              provider_turn_id: receipt?.provider_turn_id ?? null,
              started_at: receipt?.started_at ?? null,
              received_at: receipt?.received_at ?? null,
            })
          }

          case TRIBE_COORD_METHODS.send:
          case TRIBE_COORD_METHODS.fetch:
          case TRIBE_COORD_METHODS.members:
          case TRIBE_COORD_METHODS.rename:
          case TRIBE_COORD_METHODS.join:
          case TRIBE_COORD_METHODS.health:
          case TRIBE_COORD_METHODS.restart:
          case TRIBE_COORD_METHODS.stop:
          case TRIBE_COORD_METHODS.retro:
          case TRIBE_COORD_METHODS.debug:
          case TRIBE_COORD_METHODS.repair:
          case TRIBE_COORD_METHODS.filter:
          case TRIBE_COORD_METHODS.lifecyclePublish:
          case TRIBE_COORD_METHODS.healthPublish:
          case TRIBE_COORD_METHODS.lifecycle:
          case TRIBE_COORD_METHODS.pending:
          case TRIBE_COORD_METHODS.highteaTurnEnd:
          case TRIBE_COORD_METHODS.highteaChatRead:
          case TRIBE_COORD_METHODS.highteaChatPost: {
            const client = clients.get(connId)
            let ctx = client?.ctx ?? daemonCtx
            const sessionlessAuth = Object.hasOwn(p, "idToken")
            const sessionlessToken = typeof p.idToken === "string" && p.idToken.length > 0 ? p.idToken : undefined
            const sessionlessSend = sessionlessAuth && method === TRIBE_COORD_METHODS.send
            let toolParams: Record<string, unknown> = p
            if (sessionlessAuth) {
              const overrideKeys = ["session", "name", "launch_id", "launch_parent_pid", "pid"] as const
              const override = overrideKeys.find((key) => Object.prototype.hasOwnProperty.call(p, key))
              if (override !== undefined) {
                return makeError(
                  id,
                  -32003,
                  `sessionless ${method} refuses ${override}: identity comes from the token only`,
                  { kind: "unauthenticated", reason: "sessionless-identity-override" },
                )
              }
              if (sessionlessSend) {
                const sendType = typeof p.type === "string" ? p.type : "notify"
                if (sendType !== "notify" && sendType !== "status") {
                  return makeError(
                    id,
                    -32003,
                    `sessionless principal cannot send type ${JSON.stringify(sendType)}: request, query, assign, verdict and response refuse by name`,
                    { kind: "unauthenticated", reason: "sessionless-type-refused" },
                  )
                }
              }
              const { idToken: _strippedToken, ...restParams } = p
              toolParams = restParams
              if (sessionlessToken === undefined) {
                return makeError(id, -32003, "sessionless call carries no identity token", {
                  kind: "unauthenticated",
                  reason: "sessionless-token-missing",
                })
              }
              const current = await verifyOneShotToken(undefined, sessionlessToken, connId)
              if (!("verdict" in current)) {
                return makeError(id, -32003, current.errorMessage, current.errorData)
              }
              const gen = current.verdict.gen
              if (typeof gen !== "number" || !Number.isSafeInteger(gen)) {
                return makeError(
                  id,
                  -32003,
                  "sessionless send requires the token's generation so the row can carry sid@gen",
                  { kind: "unauthenticated", reason: "sessionless-gen-missing" },
                )
              }
              ctx = createTribeContext({
                db,
                stmts,
                sessionId: ctx.sessionId,
                sessionRole: "pending",
                initialName: current.verdict.actor,
                domains: ["service"],
                claudeSessionId: null,
                claudeSessionName: null,
                onMessageInserted,
                sessionlessLaunch: { sid: current.verdict.sid, gen },
              })
            }
            if (
              hooks.identityVerifier &&
              client &&
              (method === TRIBE_COORD_METHODS.join || method === TRIBE_COORD_METHODS.rename)
            ) {
              const nameField = method === TRIBE_COORD_METHODS.rename ? "new_name" : "name"
              let requestedName = p[nameField]
              // wire-rename-refuse (@cto 71cf50a5 conditions 1-2, 5d2291ef): a session whose token verified at register
              // answers only to the two names that persona may hold (namesHeldByVerifiedPersona). Refused before the
              // handler runs, so the row, cursors, balls and the name others address stay as they were. A nameless
              // join lands on the saved exempt name if this launch has one (a successor that already claimed <base>),
              // else the verified name. A bare spelling of one of those names ("dev/luna5" for "@dev/luna5") is that
              // name, never a second identity: it is rewritten to the sigiled form before the check (30379).
              const verifiedName = client.verifiedName
              if (verifiedName !== undefined) {
                const allowed = namesHeldByVerifiedPersona(verifiedName)
                if (
                  typeof requestedName === "string" &&
                  !requestedName.startsWith("@") &&
                  allowed.includes(`@${requestedName}`)
                ) {
                  requestedName = `@${requestedName}`
                  toolParams = { ...toolParams, [nameField]: requestedName }
                }
                if (method === TRIBE_COORD_METHODS.join && requestedName === undefined) {
                  toolParams = { ...toolParams, name: savedExemptName(ctx.sessionId, allowed) ?? verifiedName }
                } else if (typeof requestedName === "string" && !allowed.includes(requestedName)) {
                  const message =
                    `${method} refused: requested "${requestedName}", verified "${verifiedName}" by this session's ` +
                    `${HAB_ID_TOKEN_ENV}; allowed "${allowed[0]}" or "${allowed[1]}"; ` +
                    `join as ${verifiedName} or omit the name`
                  log.warn?.(message)
                  return makeError(id, -32003, message, {
                    kind: "identity-name-mismatch",
                    claimed: requestedName,
                    actor: verifiedName,
                    allowed: [...allowed],
                  })
                }
              }
              const targetName =
                method === TRIBE_COORD_METHODS.join
                  ? resolveRuntimeJoinIdentity(ctx, toolParams, (sessionId) => registry.hasActiveTransport(sessionId))
                      .joinName
                  : typeof requestedName === "string"
                    ? requestedName
                    : null
              if (targetName !== null && isExplicitTribePersonaName(targetName)) {
                const identity = db.prepare("SELECT identity_sid FROM sessions WHERE id = ?").get(ctx.sessionId) as {
                  identity_sid: string | null
                } | null
                if (!identity?.identity_sid) {
                  const refusal = missingPersonaTokenRefusal(targetName, "missing", method)
                  return makeError(id, -32003, refusal.message, refusal.data)
                }
              }
            }
            const opts =
              client && client.role !== "pending"
                ? {
                    ...DAEMON_HANDLER_OPTS,
                    declareTransportDelivery(delivery?: "push" | "pull") {
                      const registered = clients.get(connId)
                      if (!registered || registered.role === "pending" || registered.ctx.sessionId !== ctx.sessionId) {
                        throw new Error(`tribe.join has no registered transport ${connId} for ${ctx.sessionId}`)
                      }
                      registered.name = ctx.getName()
                      registered.role = ctx.getRole()
                      const transportDelivery = delivery ?? registered.delivery ?? "push"
                      registry.setTransportDelivery(connId, transportDelivery)
                      return { transportDelivery, delivery: registry.getSessionDelivery(ctx.sessionId) }
                    },
                  }
                : {
                    ...DAEMON_HANDLER_OPTS,
                  }
            const result = await handleToolCall(ctx, method, toolParams, opts, connId)
            const current = clients.get(connId)
            if ((method === TRIBE_COORD_METHODS.join || method === TRIBE_COORD_METHODS.rename) && current) {
              current.name = ctx.getName()
              current.role = ctx.getRole()
            }
            return makeResponse(id, result)
          }

          case "cli_protocol": {
            return makeResponse(id, {
              protocol_version: TRIBE_PROTOCOL_VERSION,
              supported_protocol_versions: [...TRIBE_SUPPORTED_PROTOCOL_VERSIONS],
            })
          }

          case "cli_status": {
            const now = Date.now()
            const sessions = canonicalSessionRows(now)
            const activeMembers = registry.getActiveSessionInfo()
            const authorityIssues = projectMailboxReadIssues(
              activeMembers.map((member) => {
                const stored = stmts.selectSessionAuthority.get({ $id: member.id }) as {
                  identity_sid: string | null
                } | null
                return {
                  name: member.name,
                  launch_id: member.launchId,
                  launch_parent_pid: member.launchParentPid,
                  identity_sid: stored?.identity_sid,
                }
              }),
            )
            if (DAEMON_HANDLER_OPTS.getIdentityVerifierFault() !== null) {
              // Detailed verifier diagnostics may contain paths; the cheap service cause must not.
              authorityIssues.push("wire: the configured identity verifier reports an authority fault")
            }
            // 25663 P3 (@cto bf0417a0): the list a reloading adapter ranks itself in. The declared roster is the same
            // for every adapter whenever it reads; sessions[] holds only those rejoined so far.
            const declared = [...(hooks.getExpectedMembers?.()?.byName.keys() ?? [])].sort()
            const declaredSet = new Set(declared)
            const liveUndeclared = [...new Set(sessions.map((session) => session.name))]
              .filter((name) => !declaredSet.has(name))
              .sort()
            const registrationHealth = registrationRefusals.unresolved(now, activeMembers, (name) => {
              const member = activeMembers.find((candidate) => candidate.name === name)
              if (!member || member.pid <= 0 || member.launchParentPid === null || member.launchId === null) {
                return undefined
              }
              const holder = holderIdentity(member.id)
              if (holder.authority !== "verified" || provenInstanceId(holder.sid, holder.gen) !== member.launchId) {
                return undefined
              }
              const launch = judgeLaunchParentSafely(member.launchParentPid, holder.birth)
              return launch.state === "alive" && launch.comparison === "start-time" ? member.pid : undefined
            })
            return makeResponse(id, {
              sessions,
              authority_issues: authorityIssues,
              registration_issues: registrationHealth.issues,
              registration_notes: registrationHealth.notes,
              reload_peers: { declared, live_undeclared: liveUndeclared },
              daemon: {
                pid: process.pid,
                uptime: Math.floor((Date.now() - socket.startedAt) / 1000),
                clients: clients.size,
                dbPath: t.config.dbPath,
                socketPath: socket.socketPath,
                resources: getActivePluginNames(),
                plugins: getPluginStatus(),
                code_identity: { cert: STARTUP_SHA, root: TRIBE_SOURCE_ROOT },
                protocol_version: TRIBE_PROTOCOL_VERSION,
              },
            })
          }

          case "cli_health": {
            const health = await handleToolCall(daemonCtx, TRIBE_COORD_METHODS.health, p, DAEMON_HANDLER_OPTS)
            const { getBridgeLostArming, getHealthSampleStats, resolveHealthMachine } =
              await import("../health-monitor-plugin.ts")
            // 28196: serve the monitor's last completed sample rather than
            // re-running the census (`hab sysmon snapshot`, measured 0.62-0.70 s,
            // >5 s under load) on the single-threaded request path. The resolver
            // is synchronous and never collects, so this reply cannot queue
            // behind a census walk; `machine_sample` always carries the age and a
            // stale flag, so a wedged monitor shows instead of hiding behind an
            // old snapshot.
            const resolved = resolveHealthMachine()
            const machine: unknown = resolved.metrics
            const machineSample: {
              age_ms: number | null
              stale: boolean
              source: "monitor-sample" | "none"
              stale_after_ms: number
            } = {
              age_ms: resolved.ageMs,
              stale: resolved.stale,
              source: resolved.source,
              stale_after_ms: resolved.staleAfterMs,
            }
            // 15588: fold the live roster into the health response so chief
            // can answer "who is connected / who is idle >15min" with one
            // command. Same shape as the cli_status response — name,
            // role, pid, cwd, idleMs, uptimeMs — minus the bookkeeping
            // fields (peerSocket, conn, projectId, etc.) that aren't
            // useful in a health overview.
            const nowH = Date.now()
            const roster = canonicalSessionRows(nowH).map((session) => ({
              name: session.name,
              role: session.role,
              pid: session.pid,
              transportPids: session.transportPids,
              cwd: session.cwd,
              uptimeMs: session.uptimeMs,
              idleMs: session.idleMs,
              lifecycle: session.lifecycle,
            }))
            return makeResponse(id, {
              ...health,
              machine,
              machine_sample: machineSample,
              // 25662: doctor prints "bridge-lost paging disarmed: <reason>" from this; never a silent default.
              bridge_lost: getBridgeLostArming(),
              // 24248: skipped health-sample ticks ride the rail; null means the monitor has not started.
              health_sample: getHealthSampleStats() ?? null,
              sessions: roster,
              daemon: {
                pid: process.pid,
                uptime: Math.floor((Date.now() - socket.startedAt) / 1000),
                clients: clients.size,
              },
            })
          }

          // A one-shot CLI cannot own persistent membership. The historical
          // register -> tribe.join -> close sequence created a disposable
          // cli-join-* member, announced it fleet-wide, and immediately
          // announced it left. Checkpoint the native holder instead; provider
          // adapters remain the only membership authority.
          case "cli_join": {
            const name = typeof p.name === "string" ? p.name.trim() : ""
            if (name.length === 0) {
              return makeResponse(id, {
                joined: false,
                observed: false,
                error: "join requires a non-empty persistent persona name",
              })
            }
            const holders = canonicalSessionRows(Date.now()).filter((session) => session.name === name)
            if (holders.length === 0) {
              return makeResponse(id, {
                joined: false,
                observed: false,
                error:
                  `one-shot CLI cannot establish persistent membership for ${name}; ` +
                  "submit a native Tribe join to the live provider pane",
              })
            }
            if (holders.length !== 1) {
              return makeResponse(id, {
                joined: false,
                observed: false,
                error: `contradictory live membership for ${name}: ${holders.length} logical holders`,
              })
            }
            const holder = holders[0]
            if (holder === undefined) throw new Error(`live membership for ${name} disappeared during registration`)
            const row = db.prepare("SELECT delivery FROM sessions WHERE id = ?").get(holder.id) as {
              delivery: string
            } | null
            if (!row) {
              throw new Error(
                `live holder ${name} has no durable session row; restart that provider session before retrying tribe join`,
              )
            }
            return makeResponse(id, {
              joined: true,
              observed: true,
              name: holder.name,
              role: holder.role,
              domains: holder.domains,
              delivery: row.delivery,
              memberId: holder.id,
              transportPids: holder.transportPids,
            })
          }

          case "cli_log": {
            const limit = Number(p.limit ?? 20)
            const all = p.all === true
            const refPrefix = typeof p.ref_prefix === "string" && p.ref_prefix.length > 0 ? p.ref_prefix : null
            const replyPrefix = typeof p.reply_prefix === "string" && p.reply_prefix.length > 0 ? p.reply_prefix : null
            // 33937: an unbounded read once every message and stalls every caller behind it on the single event
            // loop (measured: 9.5 s to the 10 s client timeout on an idle daemon, 4.6x tail latency for everyone
            // else). Refuse loudly; a silent cap would hand out partial history.
            if (!Number.isFinite(limit) || limit < 0) {
              return makeError(id, -32602, `cli_log refused: limit must be a number >= 0; got ${String(p.limit)}`)
            }
            if (all && !refPrefix && !replyPrefix) {
              return makeError(
                id,
                -32602,
                `unbounded log read refused; pass --limit N (max ${CLI_LOG_MAX_LIMIT}) or --ref-prefix/--reply-prefix`,
              )
            }
            if (!all && limit > CLI_LOG_MAX_LIMIT) {
              return makeError(
                id,
                -32602,
                `log read refused; --limit ${limit} exceeds the maximum ${CLI_LOG_MAX_LIMIT}, so pass --ref-prefix/--reply-prefix or a smaller --limit`,
              )
            }
            const filters: string[] = []
            const values: Array<string | number> = []
            // 34062: a prefix is a bytewise range on a BINARY-collated column, not `substr(col,1,length(?)) = ?`.
            // No index can serve the substr form, so a no-match prefix walked all of `messages` (~10.6 s live)
            // and queued every other call behind it on the single event loop to the 10 s client timeout. The
            // partial indexes `idx_messages_ref` / `idx_messages_reply` (database.ts) serve this range.
            const rangeFor = (column: "ref" | "reply", prefix: string): string => {
              const upper = derivedLaunchPrefixUpperBound(prefix)
              // An all-U+10FFFF prefix has no upper bound; the lower bound alone still narrows it.
              if (upper === null) {
                values.push(prefix)
                return `${column} >= ?`
              }
              values.push(prefix, upper)
              return `${column} >= ? AND ${column} < ?`
            }
            if (refPrefix) {
              filters.push(rangeFor("ref", refPrefix))
            }
            if (replyPrefix) {
              filters.push(rangeFor("reply", replyPrefix))
            }
            const where = filters.length > 0 ? ` WHERE ${filters.join(" OR ")}` : ""
            const limitSql = all ? "" : " LIMIT ?"
            if (!all) values.push(limit)
            // Keep the established cli_log payload stable now that `rowid` is
            // an explicit AUTOINCREMENT column rather than SQLite's hidden
            // alias. The monotonic cursor is exposed only through the bounded
            // structural status API above, not as an accidental log field.
            let rows = db
              .prepare(
                assertSingleStatement(`SELECT id, type, sender, recipient, kind, content, bead_id, ref,
                        ts, delivery, topic, room_id, request, reply, summary
                 FROM messages${where} ORDER BY ts DESC, rowid DESC${limitSql}`),
              )
              .all(...values) as Array<{ id: string; ts: number }>
            if (refPrefix) {
              const receipts = stmts.getOpenRequestStatusesForRefPrefix.all({
                $prefix: refPrefix,
                $limit: all ? -1 : limit,
              }) as Array<{ id: string; ts: number }>
              // Each subset's newest N is sufficient for the combined newest
              // N. A hot receipt can occur in both queries; return it once.
              rows = [...new Map([...rows, ...receipts].map((row) => [row.id, row])).values()].sort(
                (a, b) => b.ts - a.ts,
              )
              if (!all && limit >= 0) rows = rows.slice(0, limit)
            }
            return makeResponse(id, {
              messages: rows.reverse(),
              query: { all, ref_prefix: refPrefix, reply_prefix: replyPrefix },
            })
          }

          /**
           * Delivery-attention status for any session (default `@chief`).
           * Returns the count + age of unread attention messages and open
           * balls without an owner TAKING receipt. See
           * @ag/tribe/21626-per-seat-inbox-staleness-alarm.
           */
          case "cli_inbox_status":
          case "cli_inbox_status_by_launch_v1": {
            const target = await resolveInboxTarget(
              p,
              method === "cli_inbox_status_by_launch_v1"
                ? { mode: "launch" }
                : { mode: "explicit", defaultSession: "@chief" },
              connId,
            )
            if ("errorCode" in target) return makeError(id, target.errorCode, target.errorMessage, target.errorData)
            // G9 P0 row 7: a seat's tribe adapter can die while the seat keeps
            // working through one-shot CLI calls like this one, so a launch-scoped
            // read names the caller's own transport when it is not connected,
            // through the projection tribe members uses. A connected seat's
            // response is unchanged.
            const selfTransport =
              target.sessionRow === undefined
                ? undefined
                : projectSessionRowTransport(
                    target.sessionRow,
                    registry.getActiveSessionIds(),
                    registry.getActiveSessionInfo(),
                    { stmts, hasLiveWaiter: inboxWait.hasLiveWaiter },
                    foreignTransportView(registry.getRegisterRefusal(target.sessionRow.id)),
                  ).evidence
            // Round-trip the daemon-authoritative launch tuple so a managed
            // one-shot CLI can register its send connection under the SAME
            // (launch_id, launch_parent_pid) as the live seat and fan in to it
            // (attributed, no takeover) instead of colliding on the persona
            // name. Explicit-mode (`cli_inbox_status`) carries no launch
            // identity, so these stay absent there. Mirrors
            // cli_inbox_delivery_by_launch_v1's response shape.
            const status = readInboxStatus(target.sessionName)
            // 26523 (@cto 55a8b9fc binding 1, 6ebb2ba3): the /do mid-turn rescan
            // (`tribe inbox-status`) is the seat's attention read when the
            // `health:inbox-stale` alarm's `attentionLagSql` `actionable_rows` count
            // (`readActionableLagRows`) is zero — a receipt is about READING (the
            // alarm's meaning), not settling (the ball's), so a seat that read a
            // request and has not yet sent TAKING still gets its receipt.
            if (
              method === "cli_inbox_status_by_launch_v1" &&
              p.receipt === true &&
              callerDeliveryAlive(callerSocket) &&
              readActionableLagRows(db, target.sessionName) === 0
            ) {
              deliverAck(() => {
                stmts.touchMailboxAttentionRead.run({ $recipient: target.sessionName, $now: Date.now() })
              })
            }
            return makeResponse(id, {
              ...status,
              inbox_wait_active: inboxWait.hasLiveWaiter(target.sessionName),
              ...(stmts.getOpenRequestStatus.get({ $name: target.sessionName }) as {
                open_request_status_count: number | null
                /** Latest retained status for current open requests; not a cursor.
                 * May decrease when a request settles. */
                latest_open_request_status_seq: number | null
              }),
              ...(target.launchId === undefined ? {} : { launch_id: target.launchId }),
              ...(target.launchParentPid === undefined ? {} : { launch_parent_pid: target.launchParentPid }),
              ...(selfTransport === undefined || selfTransport.transport_state === "connected"
                ? {}
                : {
                    transport_state: selfTransport.transport_state,
                    transport_reason: selfTransport.transport_reason,
                  }),
            })
          }

          /**
           * OOB payload half of the declared-await delivery adapter. Status
           * remains structural; only a caller that presents the exact
           * launch-resolved sequence/id pair receives the corresponding
           * still-actionable envelope. This raw daemon method is deliberately
           * absent from MCP tools so a wedged MCP transport is not load-bearing.
           */
          case "cli_inbox_delivery_by_launch_v1": {
            const target = await resolveInboxTarget(p, { mode: "launch" }, connId)
            if ("errorCode" in target) return makeError(id, target.errorCode, target.errorMessage, target.errorData)
            const messageSeq = p.message_seq
            const messageId = requiredNonEmptyString(p.message_id)
            if (!Number.isSafeInteger(messageSeq) || Number(messageSeq) <= 0 || messageId === null) {
              return makeError(
                id,
                -32602,
                "Inbox delivery requires a positive safe message_seq and non-empty message_id",
              )
            }
            const params = {
              $name: target.sessionName,
              $seq: Number(messageSeq),
              $id: messageId,
            }
            const message =
              (stmts.getActionableAttentionDelivery.get(params) as Record<string, unknown> | null) ??
              (stmts.getTrackedAttentionDelivery.get(params) as Record<string, unknown> | null)
            return makeResponse(id, {
              session: target.sessionName,
              launch_id: target.launchId,
              launch_parent_pid: target.launchParentPid,
              message,
            })
          }

          /**
           * Canonical self-mailbox read for a one-shot CLI. The token maps to
           * one persisted session; no caller-supplied name, launch id, or pid
           * participates in target selection. Once authenticated, dispatch
           * enters the same tribe.fetch handler used by MCP.
           */
          case "cli_self_inbox_v1": {
            if (
              ["session", "name", "launch_id", "launch_parent_pid", "pid"].some((key) =>
                Object.prototype.hasOwnProperty.call(p, key),
              )
            ) {
              return makeError(
                id,
                -32602,
                "Self inbox derives its mailbox from authority; target overrides are forbidden",
              )
            }
            const outcome = await dispatchAuthenticatedSessionCapability(
              { authority: p.authority, idToken: p.idToken },
              { kind: "inbox-ack", limit: p.limit, peek: p.peek === true },
              connId,
              onDelivered,
            )
            if (!("result" in outcome)) {
              return makeError(id, outcome.errorCode, outcome.errorMessage, outcome.errorData)
            }
            return makeResponse(id, outcome.result)
          }

          /**
           * Authenticated current-session pending read for a one-shot CLI.
           * The token resolves the owner context; caller-supplied identity
           * selectors are forbidden, then the canonical pending handler owns
           * filtering, expiry folding, and the response shape.
           */
          case "cli_session_pending_read_v1": {
            if (
              ["session", "name", "launch_id", "launch_parent_pid", "pid", "owner", "all", "close", "prune"].some(
                (key) => Object.prototype.hasOwnProperty.call(p, key),
              )
            ) {
              return makeError(
                id,
                -32602,
                "Pending read derives owner identity from authority; owner override is forbidden",
              )
            }
            const invalidFilter = invalidPendingReadFilter(p)
            if (invalidFilter !== undefined) return makeError(id, -32602, invalidFilter)
            const outcome = await dispatchAuthenticatedSessionCapability(
              { authority: p.authority, idToken: p.idToken },
              {
                kind: "pending-read",
                expired: p.expired === true,
                owed: p.owed === true,
                ...(typeof p.stale_ms === "number" ? { staleMs: p.stale_ms } : {}),
              },
              connId,
              onDelivered,
            )
            if (!("result" in outcome)) {
              return makeError(id, outcome.errorCode, outcome.errorMessage, outcome.errorData)
            }
            return makeResponse(id, outcome.result)
          }

          /**
           * Authenticated one-shot pending close. `owner` selects the
           * recipient-owned row; it never selects caller identity. The token
           * resolves the caller context, then the canonical pending handler
           * performs the one close implementation shared with MCP.
           */
          case "cli_session_pending_close_v1": {
            if (
              ["session", "name", "launch_id", "launch_parent_pid", "pid", "prune", "stale_ms", "all", "expired"].some(
                (key) => Object.prototype.hasOwnProperty.call(p, key),
              )
            ) {
              return makeError(
                id,
                -32602,
                "Pending close derives caller identity from authority; identity and non-close operation overrides are forbidden",
              )
            }
            const owner = requiredNonEmptyString(p.owner)
            const close =
              typeof p.close === "string"
                ? p.close
                : Array.isArray(p.close) && p.close.every((value): value is string => typeof value === "string")
                  ? p.close
                  : null
            if (owner === null || close === null) {
              return makeError(id, -32602, "Authenticated pending close requires owner and close")
            }
            if (p.close_evidence !== undefined && typeof p.close_evidence !== "string") {
              return makeError(id, -32602, "Authenticated pending close evidence must be a string")
            }
            if (p.close_evidence !== undefined && (p.owed !== undefined || p.emitter !== undefined)) {
              return makeError(id, -32602, "Authenticated pending close evidence cannot accompany a read filter")
            }
            const outcome = await dispatchAuthenticatedSessionCapability(
              { authority: p.authority, idToken: p.idToken },
              {
                kind: "pending-close",
                owner,
                close,
                ...(typeof p.close_evidence === "string" ? { closeEvidence: p.close_evidence } : {}),
              },
              connId,
              onDelivered,
            )
            if (!("result" in outcome)) {
              return makeError(id, outcome.errorCode, outcome.errorMessage, outcome.errorData)
            }
            return makeResponse(id, outcome.result)
          }

          /** #34150: authenticated one-shot solicitation claim/release. */
          case "cli_session_pending_claim_v1": {
            if (
              ["session", "name", "launch_id", "launch_parent_pid", "pid", "owner", "all", "close", "prune"].some(
                (key) => Object.prototype.hasOwnProperty.call(p, key),
              )
            ) {
              return makeError(
                id,
                -32602,
                "Pending claim derives caller identity from authority; identity overrides are forbidden",
              )
            }
            const claim = typeof p.claim === "string" && p.claim.length > 0 ? p.claim : undefined
            const unclaim = typeof p.unclaim === "string" && p.unclaim.length > 0 ? p.unclaim : undefined
            if ((claim === undefined) === (unclaim === undefined)) {
              return makeError(id, -32602, "Authenticated pending claim requires exactly one of claim or unclaim")
            }
            const outcome = await dispatchAuthenticatedSessionCapability(
              { authority: p.authority, idToken: p.idToken },
              { kind: "pending-claim", ...(claim !== undefined ? { claim } : { unclaim }) },
              connId,
              onDelivered,
            )
            if (!("result" in outcome)) {
              return makeError(id, outcome.errorCode, outcome.errorMessage, outcome.errorData)
            }
            return makeResponse(id, outcome.result)
          }

          /**
           * Authenticated current-session fetch read for a one-shot CLI (27519).
           * The token resolves the caller's session — and therefore its cursor —
           * then the canonical fetch handler owns attention projection, snapshot
           * filters, and cursor advance, so the CLI and the MCP fetch tool return
           * the same result for the same arguments. Identity and owner selectors
           * are forbidden; a tokenless call is refused by name, never drained
           * against a pending-* placeholder.
           */
          case "cli_session_fetch_read_v1": {
            if (
              ["session", "name", "launch_id", "launch_parent_pid", "pid", "owner"].some((key) =>
                Object.prototype.hasOwnProperty.call(p, key),
              )
            ) {
              return makeError(
                id,
                -32602,
                "Fetch read derives caller identity from authority; identity and owner overrides are forbidden",
              )
            }
            const invalidFilter = invalidFetchReadFilter(p)
            if (invalidFilter !== undefined) return makeError(id, -32602, invalidFilter)
            const fetchArgs: FetchReadArgs = {}
            if (Array.isArray(p.ids)) fetchArgs.ids = p.ids as string[]
            if (Array.isArray(p.topics)) fetchArgs.topics = p.topics as string[]
            if (typeof p.since === "number") fetchArgs.since = p.since
            if (typeof p.before === "number") fetchArgs.before = p.before
            if (typeof p.with === "string") fetchArgs.withPeer = p.with
            if (typeof p.from === "string") fetchArgs.from = p.from
            if (typeof p.to === "string") fetchArgs.to = p.to
            if (typeof p.limit === "number") fetchArgs.limit = p.limit
            const outcome = await dispatchAuthenticatedSessionCapability(
              { authority: p.authority, idToken: p.idToken },
              { kind: "fetch-read", args: fetchArgs },
              connId,
              onDelivered,
            )
            if (!("result" in outcome)) {
              return makeError(id, outcome.errorCode, outcome.errorMessage, outcome.errorData)
            }
            return makeResponse(id, outcome.result)
          }

          /**
           * Bounded actionable drain. An authenticated client may mutate only
           * its own mailbox and may not self-assert a `session` target. A
           * separately configured operator capability may either select a
           * mailbox explicitly or correlate a one-shot CLI to the daemon's
           * persisted launch authority. Correlation never authenticates the
           * caller by itself, and the CLI never registers a transient member.
           */
          case "cli_inbox_drain":
          case "cli_inbox_drain_by_launch_v1": {
            const client = clients.get(connId)
            const authenticatedName =
              client && client.role !== "pending" && client.role !== "watch" ? client.name : null
            const operatorVerdict = operatorCapabilityVerdict(p.operator_capability)
            const operatorAuthorized = operatorVerdict === "authorized"
            if (!operatorAuthorized && !authenticatedName) {
              if (operatorVerdict === "unconfigured") {
                // A refusal that does not name a working path is how a seat
                // concludes its inbox is empty. Four seats lost hours to this
                // one on 2026-08-13, each reading the refusal as "nothing to
                // read" rather than "you cannot read THIS WAY".
                return makeError(
                  id,
                  -32004,
                  "could-not-evaluate inbox drain authority: an operator capability is not configured. " +
                    "This is inherited at launch and cannot be configured now — it will fail every time for this session. " +
                    "YOUR MAIL IS NOT EMPTY, you are not reading it. Working read: `tribe inbox --json` " +
                    "projects your session's canonical attention and advances its cursor. " +
                    "Do NOT substitute `tribe log --limit 10` — it is fleet-wide history with no attention projection and reaches back under a minute.",
                  { kind: "could-not-evaluate", reason: "operator-capability-unconfigured" },
                )
              }
              return makeError(id, -32003, "unauthenticated inbox drain: the operator capability was rejected", {
                kind: "unauthenticated",
                reason: "operator-capability-rejected",
              })
            }
            if (
              !operatorAuthorized &&
              ["session", "launch_id", "launch_parent_pid", "launch_parent_pids"].some((key) =>
                Object.prototype.hasOwnProperty.call(p, key),
              )
            ) {
              return makeError(
                id,
                -32003,
                `Inbox drain is bound to the authenticated current session ${authenticatedName}; session override or launch target override is forbidden`,
              )
            }
            let sessionName = authenticatedName ?? ""
            if (operatorAuthorized) {
              const target = await resolveInboxTarget(
                p,
                method === "cli_inbox_drain_by_launch_v1"
                  ? { mode: "launch" }
                  : { mode: "explicit", defaultSession: DEFAULT_INBOX_WAIT_SESSION },
                connId,
              )
              if ("errorCode" in target) return makeError(id, target.errorCode, target.errorMessage, target.errorData)
              sessionName = target.sessionName
            }
            const requestedLimit = Number(p.limit ?? 10)
            const limit = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, Math.trunc(requestedLimit))) : 10
            const tail = stmts.getAttentionTailSeq.get() as { seq: number } | null
            const rows = readUnackedAttentionRows(daemonCtx, sessionName, tail?.seq ?? 0, limit)
            const last = rows.at(-1)
            // 24284 — acknowledge only a drain whose caller can still receive it.
            if (last && p.peek !== true && callerDeliveryAlive(callerSocket)) {
              const drainedTo = last.rowid
              deliverAck(() => {
                stmts.advanceMailboxCursor.run({ $recipient: sessionName, $seq: drainedTo, $now: Date.now() })
              })
            }
            return makeResponse(id, {
              ...readInboxStatus(sessionName),
              drained_count: rows.length,
              events: rows.map((row) => fetchEvent(row)),
            })
          }

          case "cli_inbox_wait":
          case "cli_inbox_wait_by_launch_v1": {
            const target = await resolveInboxTarget(
              p,
              method === "cli_inbox_wait_by_launch_v1"
                ? { mode: "launch" }
                : { mode: "explicit", defaultSession: DEFAULT_INBOX_WAIT_SESSION },
              connId,
            )
            if ("errorCode" in target) return makeError(id, target.errorCode, target.errorMessage, target.errorData)
            const { timeoutMs, wakeOnCorrelatedReply } = resolveInboxWaitOptions(p)
            const sessionName = target.sessionName
            const afterSeqRaw = p.after_seq
            if (afterSeqRaw !== undefined && (!Number.isSafeInteger(afterSeqRaw) || Number(afterSeqRaw) < 0)) {
              return makeError(id, -32602, "Inbox wait after_seq must be a non-negative safe integer")
            }
            const result = await inboxWait.wait(sessionName, connId, timeoutMs, {
              wakeOnCorrelatedReply,
              ...(afterSeqRaw === undefined ? {} : { afterSeq: Number(afterSeqRaw) }),
              // Consumer evidence follows the receipt rule below (24664).
              consumesMailbox: method === "cli_inbox_wait_by_launch_v1",
            })
            // The launch-correlated form proves which managed mailbox is
            // reading. The explicit operator form observes another mailbox
            // and must never forge that seat's receipt.
            if (method === "cli_inbox_wait_by_launch_v1") {
              deliverAck(() => {
                stmts.touchMailboxAttentionRead.run({ $recipient: sessionName, $now: Date.now() })
              })
            }
            return makeResponse(id, result)
          }

          case "tribe.inbox.wait": {
            const client = clients.get(connId)
            const {
              session: sessionName,
              timeoutMs,
              wakeOnCorrelatedReply,
            } = resolveInboxWaitOptions(p, {
              defaultSession: client?.name ?? DEFAULT_INBOX_WAIT_SESSION,
            })
            const result = await inboxWait.wait(sessionName, connId, timeoutMs, {
              wakeOnCorrelatedReply,
              // Only the caller waiting on its own mailbox consumes it (24664).
              consumesMailbox: client?.role === "member" && client.name === sessionName,
            })
            // #30968 ruling 4: a participant's wait re-verifies as it returns content, so a grant revoked while it
            // waited returns nothing; what arrived stays in the journal for a live grant to read.
            if (client?.principalClass === "participant") {
              const refused = await reverifyParticipant(client, method, id)
              if (refused !== null) return refused
            }
            if (client?.role === "member") {
              // Attribute the read to the authenticated caller, never to an
              // explicit target supplied in params.
              const memberName = client.name
              deliverAck(() => {
                stmts.touchMailboxAttentionRead.run({ $recipient: memberName, $now: Date.now() })
              })
            }
            const publicResult: Record<string, unknown> = { ...result }
            delete publicResult.baseline_seq
            return makeResponse(id, publicResult)
          }

          case "cli_daemon": {
            return makeResponse(id, {
              pid: process.pid,
              uptime: Math.floor((Date.now() - socket.startedAt) / 1000),
              clients: clients.size,
              dbPath: t.config.dbPath,
              socketPath: socket.socketPath,
              startedAt: socket.startedAt,
              // Wire key kept as `quitTimeout` for external readers; the
              // value is the effective idle-quit delay in seconds.
              quitTimeout: getIdleQuitAfterSec(),
            })
          }

          // The adapter's one word before it closes: its stdin ended, so the
          // harness process is gone and this launch is over. Recorded on the
          // connection and written into the `session.left` fact by the
          // disconnect handler. A socket that closes without this word — a
          // signal, a crash, a daemon restart — stays `transport-closed`, which
          // the membership projection treats as no evidence at all
          // (@ag/tribe/tribe-membership-projection-counts-permanent-history-as-degraded).
          case "leave": {
            const client = clients.get(connId)
            if (!client) return makeResponse(id, { error: "leave: connection is not registered" })
            if (!isTerminalSessionLeftReason(p.reason)) {
              return makeResponse(id, {
                error: `leave: unknown reason ${JSON.stringify(p.reason)}; expected "harness-exited"`,
              })
            }
            client.leaveReason = p.reason
            return makeResponse(id, { ok: true, reason: p.reason })
          }

          case "log_event": {
            const client = clients.get(connId)
            const ctx = client?.ctx ?? daemonCtx
            logEvent(
              ctx,
              String(p.type ?? "unknown"),
              p.bead_id as string | undefined,
              p.meta as Record<string, unknown> | undefined,
            )
            if (p.content) logActivity(String(p.type ?? "event"), String(p.content))
            return makeResponse(id, { ok: true })
          }

          case "discover": {
            const query = {
              project_id: p.project_id as string | undefined,
              name: p.name as string | undefined,
            }
            let results = Array.from(clients.values()).filter((c) => c.role !== "pending")
            if (query.project_id) results = results.filter((c) => c.projectId === query.project_id)
            if (query.name) results = results.filter((c) => c.name === query.name)
            return makeResponse(id, {
              results: results.map((c) => ({
                name: c.name,
                role: c.role,
                project: c.project,
                projectId: c.projectId,
                peerSocket: c.peerSocket,
                domains: c.domains,
              })),
            })
          }

          case "set_state": {
            const client = clients.get(connId)
            const projectId = String(p.project_id ?? client?.projectId ?? "")
            const key = String(p.key)
            const value = p.value !== undefined ? JSON.stringify(p.value) : null
            db.prepare(
              "INSERT OR REPLACE INTO coordination (project_id, key, value, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)",
            ).run(projectId, key, value, client?.name ?? "daemon", Date.now())
            return makeResponse(id, { ok: true })
          }

          case "get_state": {
            const client = clients.get(connId)
            const projectId = String(p.project_id ?? client?.projectId ?? "")
            if (p.key) {
              const row = db
                .prepare("SELECT * FROM coordination WHERE project_id = ? AND key = ?")
                .get(projectId, String(p.key))
              return makeResponse(id, { state: row ?? null })
            }
            const rows = db.prepare("SELECT * FROM coordination WHERE project_id = ?").all(projectId)
            return makeResponse(id, { state: rows })
          }

          case "subscribe": {
            return makeResponse(id, { subscribed: true })
          }

          default: {
            if (isRemovedTribeMethod(method)) {
              return makeError(id, -32601, removedTribeMethodMessage(method))
            }

            // Late-bound method handlers (e.g. MCP-spec methods registered
            // by `withMCPServer()`). Checked first so surfaces composed after
            // the dispatcher can answer methods over the same Unix socket.
            const lateHandler = methodHandlers.get(method)
            if (lateHandler) {
              try {
                const result = await lateHandler(p, { connId })
                return makeResponse(id, result as Record<string, unknown>)
              } catch (err) {
                const errorWithCode = err as Error & { code?: number }
                const code = typeof errorWithCode.code === "number" ? errorWithCode.code : -32603
                const msg = errorWithCode.message ?? String(err)
                return makeError(id, code, msg)
              }
            }

            // Lore (memory) RPC surface.
            if (recallHandlers && recallHandlers.isRecallMethod(method)) {
              const client = clients.get(connId)
              const recallConn = client?.recall ?? ({ sessionId: null, claudePid: null } as RecallConnState)
              try {
                const result = await recallHandlers.dispatch(recallConn, method, p)
                return makeResponse(id, result as Record<string, unknown>)
              } catch (err) {
                const errorWithCode = err as Error & { code?: number }
                const code = typeof errorWithCode.code === "number" ? errorWithCode.code : -32603
                const msg = errorWithCode.message ?? String(err)
                return makeError(id, code, msg)
              }
            }
            return makeError(id, -32601, `Method not found: ${method}`)
          }
        }
      } catch (err) {
        if (err instanceof NameConflictError) {
          // 33946: a refused managed registration is a health fact, not only a log line. The 2026-11-12 reboot
          // held every seat out of the rail this way while `tribe health` said healthy.
          registrationRefusals.note(err.desiredName, "name-conflict", {
            pid: Number(p.pid ?? 0),
            launchId: typeof p.launchId === "string" ? p.launchId.trim() : null,
          })
          // Surface the conflict + existing_names + holder_pid so the caller
          // can pick a non-colliding alternative without a separate
          // tribe.sessions query AND verify the holder is a real live
          // process (vs. a stale daemon-side ghost). JSON-RPC error code
          // -32000 = "Server error" (application range).
          // 39476: name the transport that was REFUSED, not only the holder. The old line printed holder_pid
          // alone, so a moved seat's replay paged as "a second seat" against a pid that belongs to the live
          // holder, and neither @chief nor the seat's owner could find the registrant from the page.
          const claimantPid = Number(p.pid ?? 0)
          const claimantLaunch = typeof p.launchId === "string" && p.launchId.trim() !== "" ? p.launchId.trim() : "-"
          log.info?.(
            `NameConflict on ${method}: "${err.desiredName}" taken (existing=${err.existing_names.length}, holder_pid=${err.holder_pid ?? "?"}, claimant_pid=${claimantPid}, claimant_launch=${claimantLaunch}, connection=${connId})`,
          )
          return makeError(id, -32000, err.message, {
            existing_names: err.existing_names,
            holder_pid: err.holder_pid,
          })
        }
        const msg = err instanceof Error ? err.message : String(err)
        // #43790: a handler that ran after daemon shutdown closed the database throws
        // `RangeError: Cannot use a closed database`. That is an expected shutdown race (a request received, then
        // "Shutting down..." closes the db while the handler is still in flight), not a fault — tell the caller to
        // reconnect and keep it out of the WARN/ERROR group.
        if (shuttingDown && isClosedDatabaseError(err)) {
          log.info?.("operation.during-shutdown", {
            ...connectionLogIdentity(clients.get(connId), connId),
            operation: operationLogName(method),
          })
          return makeError(id, -32003, "daemon is shutting down; reconnect")
        }
        const failedClient = clients.get(connId)
        log.warn?.("operation.failed", {
          ...connectionLogIdentity(failedClient, connId),
          operation: operationLogName(method),
          // Type and code only; never the message (it can carry a peer's request content). The sanitized stack
          // FRAMES name the code that raised it (#43790) — the message line is dropped, so no peer data leaks.
          "exception.type": err instanceof Error ? err.name : "NonError",
          "error.type": err instanceof Error ? errorCode(err) : "UNKNOWN",
          ...(err instanceof Error ? { "exception.stack": failureStackFrames(err) } : {}),
        })
        return makeError(id, -32603, msg)
      }
    }

    function handleConnection(sock: NetSocket): void {
      const connId = randomUUID()
      const pendingName = `pending-${connId}`
      const pendingCtx = createTribeContext({
        db,
        stmts,
        sessionId: connId,
        sessionRole: "pending",
        initialName: pendingName,
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
        onMessageInserted,
      })
      log.debug?.("connection.accepted", { connection_id: connId })

      const placeholder: ClientSession = {
        socket: sock,
        id: connId,
        name: pendingName,
        role: "pending",
        domains: [],
        project: process.cwd(),
        projectName: "unknown",
        projectId: "",
        pid: 0,
        launchId: null,
        launchParentPid: null,
        claudeSessionId: null,
        peerSocket: null,
        conn: "",
        ctx: pendingCtx,
        registeredAt: Date.now(),
        lastActivityAt: Date.now(),
        recall: { sessionId: null, claudePid: null },
        protocolVersion: null,
      }
      registry.attachTransport(connId, placeholder)
      socketToClient.set(sock, connId)
      onActiveClient()

      // #44809 (@cto ruling eb6632f5): a request that arrives before this socket's register has settled used to be
      // judged as a `pending-<connId>` and refused for a right it was about to have - the live page refusals came from
      // sockets with no register row yet. While the client is still unidentified, requests on this connection are
      // dispatched one after another, so register settles before the first send is judged with the identity it got.
      // An identified connection keeps the old concurrent path.
      let unidentified: Promise<void> = Promise.resolve()
      const dispatchRequest = (msg: JsonRpcMessage): Promise<void> => {
        if (!isRequest(msg)) return Promise.resolve()
        // 39440 — a mailbox acknowledgement queued by the handler runs only
        // after this response's bytes were accepted by the caller's socket. A
        // one-shot CLI that hit its 10 s daemon-call deadline has closed (and
        // with destroyOnCallTimeout destroyed) its connection: the write fails,
        // and the rows it never saw stay unread instead of retiring silently.
        const acknowledgeOnDelivery: Array<() => void> = []
        // Slow-method timing covers this path and the MCP tools/call path.
        return handleRequest(msg, connId, acknowledgeOnDelivery)
          .then((response) => {
            deliverResponseThenAcknowledge(sock, response, acknowledgeOnDelivery, {
              onWithheld: (reason, writeErrorCode) => {
                const event = {
                  ...connectionLogIdentity(clients.get(connId), connId),
                  operation: operationLogName(msg.method),
                  pending_acknowledgements: acknowledgeOnDelivery.length,
                  reason,
                }
                // #43790 level row 3, hh 43797: the caller's transport closed before the response (a one-shot CLI
                // that hit its deadline) is ordinary, whether the socket was already gone or the write raced its
                // close (EPIPE, ERR_STREAM_WRITE_AFTER_END); every other withheld reason stays a warning.
                if (
                  reason === "caller transport closed before the response" ||
                  (writeErrorCode !== undefined && CLIENT_CLOSED_FIRST_ERROR_CODES.has(writeErrorCode))
                ) {
                  log.debug?.("operation.acknowledgement-withheld", event)
                } else {
                  log.warn?.("operation.acknowledgement-withheld", event)
                }
              },
              onAcknowledgeFailed: (error) => {
                log.error?.("operation.acknowledgement-failed", {
                  ...connectionLogIdentity(clients.get(connId), connId),
                  operation: operationLogName(msg.method),
                  error,
                })
              },
            })
          })
          .catch((error: unknown) => {
            log.error?.(`request ${msg.method} failed on connection ${connId}`, { error })
            sock.destroy()
          })
      }

      const parse = createLineParser((msg: JsonRpcMessage) => {
        if (!isRequest(msg)) return
        if (clients.get(connId)?.role === "pending") {
          unidentified = unidentified.then(() => dispatchRequest(msg))
          return
        }
        void dispatchRequest(msg)
      })

      sock.on("data", parse)

      sock.on("close", (hadError = false) => {
        const client = clients.get(connId)
        const connectionFields = {
          ...connectionLogIdentity(client, connId),
          reason: hadError ? "socket-error" : "peer-close",
        }
        if (client && client.role !== "pending") {
          const hadChannelJoin = channelJoinAnnounced.delete(connId)
          const siblingTransport = Array.from(clients.values()).some(
            (candidate) => candidate.id !== connId && candidate.ctx.sessionId === client.ctx.sessionId,
          )
          if (hadError && !siblingTransport && client.launchId) {
            broadcast.log(
              `tribe:dispatcher: managed bridge lost after socket error ` +
                `(name=${client.name}, launch=${client.launchId}, parent_pid=${String(client.launchParentPid)})`,
              "health:daemon:warn",
            )
          }
          if (siblingTransport) {
            log.debug?.("transport.disconnected", connectionFields)
          } else {
            log.info?.("session.disconnected", connectionFields)
            // Durable history stays lossless even when the channel projection
            // coalesces a churn storm or suppresses daemon-start noise. Carries
            // launch identity + `ref = member_id` so the membership projection
            // can tell a launch that ENDED from one that only lost transport
            // (@ag/tribe/tribe-membership-projection-counts-permanent-history-as-degraded).
            logSessionLeft(client.ctx, {
              memberId: client.ctx.sessionId,
              name: client.name,
              role: client.role,
              domains: client.domains,
              launchId: client.launchId,
              launchParentPid: client.launchParentPid,
              reason: client.leaveReason ?? "transport-closed",
            })
            const now = Date.now()
            const gateOpen = sessionAnnounceGate(client.name, now)
            if (hadChannelJoin && now - socket.startedAt > suppressWindowMs && gateOpen) {
              logActivity("session", `${client.name} left`)
            }
          }
        } else if (client) {
          log.debug?.("connection.disconnected", connectionFields)
        }
        broadcast.flushConnection(connId)
        broadcast.discardConnection(connId)
        inboxWait.cancelConnection(connId)
        registry.removeTransport(connId)
        socketToClient.delete(sock)
        if (client && client.role !== "pending" && !registry.hasActiveTransport(client.ctx.sessionId)) {
          registry.markTransportDisconnected(client.ctx.sessionId)
        }
        if (recallHandlers && client) recallHandlers.dropConn(client.recall.sessionId)
        if (clients.size === 0) onIdle()
      })

      sock.on("error", (err) => {
        const code = errorCode(err)
        const client = clients.get(connId)
        const event = {
          ...connectionLogIdentity(client, connId),
          reason: "socket-error",
          "error.type": code,
          "exception.type": err.name,
        }
        // #43790 level row 2, hh 43797: the client closing its end first is ordinary, whether it surfaces as EPIPE
        // or as a write after end; every other socket error stays a warning with its code. Type and code only, never
        // the message (loggily 0.14), selective on purpose.
        if (code !== undefined && CLIENT_CLOSED_FIRST_ERROR_CODES.has(code)) {
          log.debug?.("connection.error", event)
        } else {
          log.warn?.("connection.error", event)
        }
        sock.destroy()
      })
    }

    // Wire the accept handler into the bound server. The withSocketServer
    // factory creates the Server without a handler; we attach via "connection"
    // event listener (Node Server supports late-bound handlers).
    socket.server.on("connection", handleConnection)
    t.scope.defer(() => {
      socket.server.removeListener("connection", handleConnection)
    })

    return {
      ...t,
      dispatcher: {
        handleConnection,
        handleRequest,
        register,
        beginShutdown: () => {
          shuttingDown = true
        },
        shutdown: inboxWait.shutdown,
        seatTransportFacts: () => readSeatTransportFacts(daemonCtx, DAEMON_HANDLER_OPTS),
      },
    }
  }
}

type TransportRetirementReason = "self-registration-replaced" | "explicit-takeover" | "identity-displacement"

function operationLogName(value: unknown): string {
  return typeof value === "string" && /^[-A-Za-z0-9._/:$]{1,128}$/.test(value) ? value : "<invalid>"
}

type SessionFilterMode = "focus" | "normal" | "ambient"

function isSessionFilterMode(value: unknown): value is SessionFilterMode {
  return value === "focus" || value === "normal" || value === "ambient"
}

function applyLaunchDeclaredFilter(ctx: TribeContext, mode: SessionFilterMode): void {
  ctx.stmts.setSessionFilter.run({
    $id: ctx.sessionId,
    $mode: mode,
    $until: null,
    $mute: null,
    $now: Date.now(),
  })
}
