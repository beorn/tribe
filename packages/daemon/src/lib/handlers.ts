/**
 * Tribe tool handlers — all MCP tool case implementations.
 */

import { assertSingleStatement } from "@bearly/sqlite"
import { createLogger } from "loggily"
import { createHash, randomUUID } from "node:crypto"
import {
  ballFactKey,
  describeSettlementConflict,
  foldSettlementFacts,
  parseBallOutcomeFact,
  resolveInboxWaitOptions,
  settlementConflictEntries,
  type BallDeadlineObservationPayload,
  type BallFactEvidence,
  type BallOutcomeFactRow,
  type BallSettlementFact,
  type InboxWaitResult,
  TRIBE_MESSAGE_TYPES,
} from "tribe-wire"
import type { TribeContext } from "./context.ts"
import type { MailboxReadCapability, MemberObservation } from "tribe-wire/records"
import type { TribeRole } from "tribe-wire/lib/config"
import { isExplicitTribePersonaName } from "tribe-wire/lib/persona-name"
import { HAB_ID_TOKEN_ENV } from "tribe-wire/lib/identity-token"
import { TRIBE_PROTOCOL_VERSION } from "tribe-wire/lib/socket"
import {
  TRIBE_FETCH_DEFAULT_LIMIT,
  TRIBE_FETCH_TOPICS_WINDOW,
  fetchLimitOutOfRangeMessage,
} from "tribe-wire/lib/fetch-limits"

const log = createLogger("tribe:handlers")
import { validateName, sanitizeMessageWithReport, MESSAGE_MAX_LENGTH, type SanitizedMessage } from "./validation.ts"
import { commandDescriptorByMcpName } from "../../../wire/src/command-descriptors.ts"
import {
  sendMessage,
  deriveSummary,
  logEvent,
  countUnackedAttention,
  ballDeadline,
  defaultBallTtlMs,
  MAX_BALL_TTL_MS,
  settlePendingRows,
  settlementCauseVerb,
  pendingCloseCause,
  formatPendingCloseCause,
  type BallTracker,
  type Classification,
  type BallSettlementReason,
  type Delivery,
  type PendingCloseCause,
  type PendingSettlementRow,
  type SenderAuthority,
  isTerminalSessionLeftReason,
  settleExpiredSolicitations,
  parseMessageAlarm,
  storedMessageAlarm,
  type MessageAlarm,
} from "./messaging.ts"
import { ACTIONABLE_TYPES_SET, AUTO_TRACK_TYPES_SET, RECENT_SENDERS_SQL } from "./database.ts"
import {
  activeLaunchIds,
  classifyTransportRow,
  classifySessionRegistrationLifetime,
  isPidAlive as pidStillAlive,
  registerSession,
  type StaleTransportReapReport,
  type TransportRowClassifyContext,
} from "./session.ts"
import { gatherCodePin } from "./code-pin.ts"
import {
  CONNECTED_PULL_READ_CEILING_MS,
  createHealthCadenceMemo,
  createJournalMemo,
  parseDbGrowthWarningBytes,
} from "./health-cadence.ts"
import { registeredTrustTierForTopic, senderMayUseRegisteredTrustTopic, type SessionRoster } from "./trust.ts"
import type { LifecycleStore, LifecycleSnapshotRecord } from "./lifecycle-store.ts"
import {
  DEFAULT_MAX_SILENCE_SEC,
  judgeLaunchParentSafely,
  observeMailboxConsumers,
  projectSessionLiveness,
  projectSessionTransportEvidence,
  projectSessionTransportState,
  type ForeignIdentityTransport,
  type MailboxConsumer,
  type RegisterRefusal,
  type OwnerState,
  type SessionTransportEvidence,
} from "./session-transport-state.ts"
import { sessionAuthority, type SessionAuthority } from "./identity-verifier.ts"
import { nearestLiveName, type DirectDeliveryResolution, type DirectDeliveryResolver } from "./delivery-resolution.ts"
import { bothDeclaredUnrun, type DeclaredRoster } from "./membership-declared-roster.ts"
import { isUnidentifiedSessionName } from "./resolve-name.ts"
import { readActedAfterBind } from "./acted-after.ts"
import { WAKE_TOPIC as HIGHTEA_WAKE_TOPIC } from "./ahp-host/sessions.ts"
import { activeTurnEnder, endHighteaTurn } from "./ahp-host/turn-end.ts"
import { postHighteaChat, readHighteaChat } from "./ahp-host/chat-read.ts"

// ---------------------------------------------------------------------------
// Canonical tribe-coordination daemon RPC method names.
// ---------------------------------------------------------------------------

export const TRIBE_COORD_METHODS = {
  send: "tribe.send",
  fetch: "tribe.fetch",
  members: "tribe.members",
  inboxWait: "tribe.inbox.wait",
  rename: "tribe.rename",
  health: "tribe.health",
  join: "tribe.join",
  restart: "tribe.restart",
  stop: "tribe.stop",
  retro: "tribe.retro",
  debug: "tribe.debug",
  repair: "tribe.repair",
  filter: "tribe.filter",
  lifecyclePublish: "tribe.lifecycle.publish",
  lifecycle: "tribe.lifecycle",
  healthPublish: "tribe.health.publish",
  pending: "tribe.pending",
  /** #44360 S2: the seat ends its own Hightea turn (ahp-host/turn-end.ts). */
  highteaTurnEnd: "tribe.hightea.turn.end",
  /** #44921: the seat reads its Hightea rooms/messages/threads without a mention (ahp-host/chat-read.ts). */
  highteaChatRead: "tribe.hightea.chat.read",
  highteaChatPost: "tribe.hightea.chat.post",
} as const

/**
 * The lateral recovery channel's topic (km @ag/super/20324-chain-refactor/20327
 * gap-4). `tribe.health.publish` stamps every recovery broadcast with this topic
 * SERVER-SIDE — the diagnostics tribe adapter treats `health:*` events as ambient
 * visibility, so chief/deck SEE an agent's force-settle / restart / rotation
 * instead of it rendering only in the agent's own pane.
 */
/** #43526: the daemon's one in-process memo of cadence's journal-only half. */
const healthCadenceMemo = createHealthCadenceMemo()
/**
 * #43526: the fleet-wide unread count (getAllUnreadDms) enumerates every direct
 * recipient in the journal and measured about 59 MB of page reads per health
 * call. It reads the stored journal only, so it shares the same in-process
 * memo; the document carries unread_computed_at/unread_age_ms beside `unread`.
 * A caller naming unread_sessions gets its live per-name counts instead.
 */
const globalUnreadMemo = createJournalMemo<Array<{ recipient: string; count: number }>>()
const HEALTH_RECOVERY_TOPIC = "health:recovery"

export type TribeCoordMethod = (typeof TRIBE_COORD_METHODS)[keyof typeof TRIBE_COORD_METHODS]

/**
 * Notification-semantics primer returned in every `tribe.join` response. Host-
 * agnostic — every agent calls `tribe.join` exactly once at startup, so this is
 * the one reliable injection point for the convention (works for silvercode,
 * raw Claude Code, codex, anything that speaks tribe MCP). The text teaches:
 *
 *   1. Notifications (`from: daemon`) and untracked broadcasts (`to: "*"`)
 *      are AMBIENT — surface them in fetch reads but never act on them.
 *   2. `assign` / `query` / `request` / `verdict` messages are the ACTIONABLE
 *      channel. Direct `notify` / `status` / `response` rows are inbox-visible,
 *      but do not wake `inbox.wait` by default; callers may opt into validated
 *      `status` / `response` replies to their own tracked requests.
 *   3. Every non-self direct assign/query/request automatically opens one
 *      semantic response ball. Authenticated broadcasts of these types also
 *      track snapshotted owners; first settles on one answer, all on each owner's.
 *      Explicit tracking applies to other eligible types. Verdict stays actionable and wakeable without
 *      automatically minting another obligation. Answer
 *      or explicitly defer tracked work with the structured MCP
 *      `reply: "<request-id>"` field (CLI: `--reply <request-id>`), never a
 *      prose `reply=...` marker; a transport/read acknowledgement is neither
 *      required nor sufficient to release that ownership.
 *
 * Bead: `@km/code/15654` (Part 1).
 */
export const TRIBE_JOIN_PRIMER =
  "Tribe notification semantics: messages from `from: daemon` (session " +
  'events, health) and untracked broadcasts (`to: "*"`) are AMBIENT ' +
  "awareness only — surface in `tribe.fetch` reads but DO NOT act on them. Direct " +
  "`type: assign`/`query`/`request` messages are actionable, wake `inbox.wait`, " +
  "and automatically open a semantic response ball. Direct `type: verdict` is " +
  "also actionable and wakeable, but does not automatically open another ball. " +
  "Authenticated assign/query/request broadcasts automatically track each admitted recipient. " +
  "Multi-recipient assign/query/request requires explicit fanout: all (each owes an answer) or first (any one answer settles it). " +
  "A tracked actionable broadcast is wakeable for each recipient owner until TAKING or settlement. " +
  "Direct `notify`/`status`/`response` rows are inbox-visible and not wakeable by default; " +
  "a waiter may explicitly opt into validated `status`/`response` replies to its own tracked requests. " +
  "Answer or explicitly defer each actionable with the structured MCP " +
  '`reply: "<request-id>"` field (CLI: `--reply <request-id>`), never a prose ' +
  "`reply=...` marker, so its semantic ball closes; no transport or exact-id " +
  "delivery ACK is required."

const REMOVED_TRIBE_METHODS = new Set([
  "tribe.broadcast",
  "tribe.history",
  "tribe.inbox",
  "tribe.ping",
  "tribe.read",
  "broadcast",
  "history",
  "inbox",
  "ping",
  "read",
  // F12 of @km/tribe/15496-coordination-drift — the tribe-wire daemon is
  // role-agnostic; chief-ness is an L3 fact (the `@chief` bead lease), not a
  // daemon concept. These coordination-role methods were removed entirely.
  "tribe.chief",
  "tribe.claim-chief",
  "tribe.release-chief",
  "tribe.reload",
])
const REMOVED_TRIBE_METHOD_HINT = "use send/fetch/filter — see /hh/docs/reference/tribe/architecture.md"

export function isRemovedTribeMethod(name: string): boolean {
  return REMOVED_TRIBE_METHODS.has(name)
}

export function removedTribeMethodMessage(name: string): string {
  if (name === "tribe.reload") {
    return `${name} renamed to tribe.restart; restart re-execs the same pinned module root and does not change code`
  }
  return `${name} removed; ${REMOVED_TRIBE_METHOD_HINT}`
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ToolResult = {
  content: Array<{ type: string; text: string }>
  /**
   * MCP-spec first-class structured payload, paired with the tool's
   * `outputSchema` (see `tools-list.ts`). Hosts can render / validate /
   * consume this directly instead of double-parsing an escaped-JSON-string
   * out of `content[0].text`. Spec:
   * `@km/infra/15623-mcp-tools-structuredcontent`.
   *
   * The MCP `CallToolResult` schema requires structuredContent to be an
   * *object* — array / primitive payloads must be wrapped (the `jsonResult`
   * helper below does this automatically: arrays go under `items`,
   * primitives under `value`).
   */
  structuredContent?: Record<string, unknown>
  isError?: boolean
}
type ToolArgs = Record<string, unknown>

/**
 * Wrap a JSON-able payload as a dual content + structuredContent MCP tool
 * result. The `content[0].text` mirrors the payload as pretty-printed JSON
 * (backward compatible — pre-15623 hosts that only know `content` still see
 * the data); the `structuredContent` field carries the same payload as a
 * first-class object so structuredContent-aware hosts can render it
 * natively without the escaped-string envelope.
 *
 * For string-typed responses (e.g. retro markdown), pass `text` to override
 * the JSON-stringified text with a raw human-readable variant; the
 * structured payload is still wrapped as `{ text }` so the schema match
 * holds.
 *
 * Spec: @km/infra/15623-mcp-tools-structuredcontent.
 */
function jsonResult(payload: unknown, opts?: { text?: string; isError?: boolean }): ToolResult {
  const structured = ensureRecord(payload)
  const text = opts?.text ?? JSON.stringify(payload, null, 2)
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
    // 27425 — a refusal the caller must not read as a normal empty result
    // rides the MCP `isError` envelope (a transport-level failure), so an
    // adapter/CLI surfaces it as non-zero rather than a successful read.
    ...(opts?.isError ? { isError: true } : {}),
  }
}

function ensureRecord(payload: unknown): Record<string, unknown> {
  if (payload === null || payload === undefined) return {}
  if (Array.isArray(payload)) return { items: payload }
  if (typeof payload === "object") return payload as Record<string, unknown>
  return { value: payload }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export type ActiveSessionInfo = {
  id: string
  name: string
  pid: number
  cwd: string
  role: string
  claudeSessionId: string | null
  registeredAt: number
  launchId: string | null
  launchParentPid: number | null
  transportPids: number[]
  pushTransportPids: number[]
  protocolVersions?: number[]
}

export type HandlerOpts = {
  cleanup: () => void
  userRenamed: boolean
  setUserRenamed: (v: boolean) => void
  /**
   * Return ctx.sessionId of every currently-connected participating session —
   * the transport-registry half of `alive` on DB-sourced session rows
   * (no heartbeat timer). Necessary but not sufficient: a registry entry can
   * outlive the process it names, so `alive` also requires a pid probe
   * (`pidStillAlive` + `projectSessionLiveness`) — never derived from this
   * set alone. Excludes daemon / watch / pending sessions.
   */
  getActiveSessionIds: () => Set<string>
  /**
   * Return whether any non-pending transport is connected for a session.
   * Unlike getActiveSessionIds, this includes watch transports and is the
   * authority for destructive reclaim decisions.
   */
  hasActiveTransport: (sessionId: string) => boolean
  /** Probe whether a process is still alive. Defaults to pidStillAlive (process.kill(pid, 0)). */
  isPidAlive?: (pid: number) => boolean
  /**
   * 30649 — kernel birth read for the launch-parent identity check. Defaults to readProcessStartTime; a test that
   * must not touch /proc supplies its own, so the start-time comparison is exercised without a live pid.
   */
  readProcessStartTime?: (pid: number) => string | null | "unsupported"
  /**
   * 34069 — the registry's reconnect-grace predicate, REQUIRED so a builder that
   * forgets it is a compile error rather than a silent `false`. `tribe health`,
   * its ladder preview and the reap sweep judge a disconnected row by this one
   * rule; defaulting it away is how health came to call grace-held rows litter.
   */
  isReconnectGraceProtected: (sessionId: string, nowMs: number) => boolean
  /**
   * #2ba08197 (@cto c600dd7d) — milliseconds left of the reconnect grace that starts with this daemon, 0 once it is
   * over. `tribe.health` reports it as `startup_reconnect_grace_remaining_ms` so a watcher reading the first passes
   * after a restart can tell seats that have not reconnected yet from a dropped bridge. Absent: the field is omitted,
   * which readers treat as a daemon that predates it, never as a grace of 0.
   */
  startupReconnectGraceRemainingMs?: (nowMs: number) => number
  /**
   * 24284 — whether the caller can still receive the response this handler is
   * about to build. A one-shot CLI (`cli_self_inbox_v1` / `cli_inbox_drain*`)
   * writes into a socket whose client may have already hit its 10 s
   * daemon-call deadline and exited; acknowledging its mailbox then retires
   * rows into a session that never saw them (@dev/10's 2026-10-03 verdict
   * e054850c). Defaults to true so identity-only direct handler calls, MCP
   * `tools/call`, and tests keep the existing acknowledgement semantics.
   */
  callerDeliveryAlive?: () => boolean
  /**
   * 39440 — run a mailbox acknowledgement only once the response carrying the
   * rows was accepted by the caller's transport. The dispatcher supplies this
   * and runs the queued acknowledgement after `socket.write` succeeded; a
   * one-shot CLI that hit its 10 s daemon-call deadline and closed its socket
   * gets nothing retired, so those rows stay unread instead of vanishing.
   * Absent for MCP `tools/call` and identity-only direct handler calls, where
   * the acknowledgement is immediate (the caller is the process itself).
   */
  onDelivered?: (acknowledge: () => void) => void
  /** Realtime snapshot of connected sessions (daemon clients Map). */
  getActiveSessionInfo: () => ActiveSessionInfo[]
  /** The registered caller's declaration owner; absent in identity-only direct handler calls. */
  declareTransportDelivery?: (delivery?: "push" | "pull") => {
    transportDelivery: "push" | "pull"
    delivery: "push" | "pull"
  }
  /** 24767: the latest transport refused for presenting this session's
   * authority under another seat's identity, until a real transport connects. */
  getForeignIdentityTransport?: (sessionId: string) => ForeignIdentityTransport | undefined
  /** 29686 (@cto ruling 1): the daemon's ONE bounded last register refusal per session, until a real
   *  transport connects, the durable row is forgotten, or the daemon restarts. The wire reads it as
   *  `last_refusal` beside the `foreign_transport` shape that already published this seat's refusal. */
  getLastRefusal?: (sessionId: string) => RegisterRefusal | undefined
  /** Exact identities retired by explicit composing-layer policy. */
  retiredNames?: ReadonlySet<string>
  /**
   * Optional: hab's declared roster (persona name -> "is this seat expected
   * up" boolean), read as it stands at call time so a running daemon follows
   * the pin file (24660). Read it once per operation. Absent, or returning
   * undefined, means "no declaration" — membership classification runs exactly
   * as it did before this existed
   * (@ag/tribe/tribe-membership-projection-counts-permanent-history-as-degraded).
   */
  getExpectedMembers?: () => DeclaredRoster | undefined
  /** Set when the daemon booted with `--vault-db` naming no file; `tribe health` carries it (25149). */
  recallVaultRefusal?: { readonly path: string; readonly reason: string } | null
  /** The identity-verifier module the daemon booted with (25074 3b); `tribe health` names it, null when none. */
  identityVerifierPath?: string | null
  /** 25074 3c-2a — whether the loaded verifier declares `gen` on its verified verdicts; null with no verifier. */
  identityVerifierSuppliesGen?: boolean | null
  /** An active verifier fault issue, restored from its durable incident after a restart. */
  getIdentityVerifierFault?: () => string | null
  /** Daemon-local refusals at the tokenless by-launch inbox boundary. */
  getTokenlessByLaunchRefusals?: () => {
    count: number
    last_at: string | null
    last_launch_id: string | null
  }
  /** Optional: dump daemon internals for `tribe.debug`. Daemon-only (tests using
   *  handlers directly can omit this — `tribe.debug` then returns a minimal
   *  snapshot synthesized from the other accessors). */
  getDebugState?: () => Record<string, unknown>
  /** Optional: per-session lifecycle-snapshot cache (last-write-wins).
   *  Returns the daemon's singleton store; omitted when running handlers
   *  outside the daemon (tests, smoke harness) — `tribe.lifecycle.publish`
   *  / `tribe.lifecycle` then return an `error` field explaining that the
   *  store isn't available, instead of throwing. See `lifecycle-store.ts`
   *  + `@km/infra/15630-stuck-agent-observability` § S4. */
  getLifecycleStore?: () => LifecycleStore
  /** Optional: inbox wait primitive shared by CLI and MCP. */
  inboxWait?: {
    wait: (
      session: string,
      connId: string,
      timeoutMs: number,
      opts?: { readonly wakeOnCorrelatedReply?: boolean; readonly consumesMailbox?: boolean },
    ) => Promise<InboxWaitResult>
    /** The mailbox owner has a wait parked right now: consumer evidence (24664). */
    hasLiveWaiter: (session: string) => boolean
  }
  /**
   * Optional: fire a JSON-RPC `wakeup` notification at the claiming session's
   * live socket so push-mode clients drain recovered attention immediately,
   * without waiting for the next turn-start `tribe.fetch`. Daemon wires this
   * through the broadcast capability; tests / smoke harness omit it (the
   * mailbox state is durable in the DB regardless — the wakeup is an
   * opportunistic nudge). See `countUnackedAttention` in messaging.ts and
   * the mailbox injection in `handleFetch`.
   */
  notifyWakeupForReplay?: (sessionId: string, claimedName: string, targetConnId?: string) => void
  /** Daemon-owned bounded cleanup. Omitted in direct handler harnesses that do
   * not compose the authenticated transport registry. */
  reapStaleTransports?: (dryRun?: boolean) => StaleTransportReapReport
  /**
   * Optional: clean daemon shutdown (drain, close socket, exit 0) — the
   * `tribe.stop` actuator. The daemon wires this to withRuntime's shutdown();
   * direct handler harnesses omit it and `tribe.stop` reports itself
   * unavailable instead of pretending to stop anything.
   */
  triggerStop?: () => void
  /**
   * Optional host/project delivery policy. Tribe owns only the generic
   * disposition; concrete parent/fallback routing is injected by composition.
   */
  resolveDelivery?: DirectDeliveryResolver
}

type OwnerTransportReason = SessionTransportEvidence["answer_reason"] | "no-session-record" | "no-transport-source"

type OwnerTransportObservation = {
  owner_transport_registered: boolean | null
  owner_transport_state: "connected" | "disconnected" | "unknown"
  owner_state: OwnerState
  owner_answer_capability: "observed" | "not-observed"
  owner_transport_reason: OwnerTransportReason
  owner_last_mailbox_read_age_ms: number | null
  owner_last_send_age_ms: number | null
  owner_transport_observed_at: string
  owner_transport_live: boolean | null
  owner_transport_offline_since: string | null
}

/** What an owner-transport projection can say when the caller supplied no
 *  transport source at all: nothing was measured, and the row must say so
 *  rather than borrowing a liveness claim from a projection that never ran. */
function unmeasuredTransportObservation(observedAt: number): OwnerTransportObservation {
  return {
    owner_transport_registered: null,
    owner_transport_state: "unknown",
    owner_state: "unknown",
    owner_answer_capability: "not-observed",
    owner_transport_reason: "no-transport-source",
    owner_last_mailbox_read_age_ms: null,
    owner_last_send_age_ms: null,
    owner_transport_observed_at: new Date(observedAt).toISOString(),
    owner_transport_live: null,
    owner_transport_offline_since: null,
  }
}

/** The mailbox's last canonical read, joined by NAME exactly as the cursor is keyed. */
function readLastMailboxReadAt(stmts: TribeContext["stmts"], name: string): number | null {
  const row = stmts.getMailboxAttentionReadAt.get({ $recipient: name }) as {
    last_attention_read_at: number | null
  } | null
  return row?.last_attention_read_at ?? null
}

/** When this seat itself last sent, by NAME: the same cheap statement `cli_inbox_status` uses (#33867). */
function readLastSendAge(stmts: TribeContext["stmts"], name: string, now: number): number | null {
  const row = stmts.getOwnSendTs.get({ $name: name }) as { ts: number } | null
  return row === null ? null : Math.max(0, now - row.ts)
}

function ownerTransportObservationProjector<IncludeRecipientDirectory extends boolean>(
  ctx: TribeContext,
  opts: Pick<HandlerOpts, "getActiveSessionInfo" | "inboxWait">,
  observedAt: number,
  includeRecipientDirectory: IncludeRecipientDirectory,
) {
  const sessionRows = ctx.db
    .prepare("SELECT id, name, identity_sid, principal_class, participant_grant, updated_at, filter_mode FROM sessions")
    .all() as Array<{
    id: string
    name: string
    identity_sid: string | null
    principal_class: string | null
    participant_grant: string | null
    updated_at: number
    filter_mode: string | null
  }>
  const knownNames = new Set(sessionRows.map((row) => row.name))
  const lastSeenByName = new Map(sessionRows.map((row) => [row.name, row.updated_at]))
  const latestSessionByName = new Map<string, (typeof sessionRows)[number]>()
  const sessionFilterById = new Map<string, string>()
  for (const row of sessionRows) {
    sessionFilterById.set(row.id, row.filter_mode || "normal")
    const previous = latestSessionByName.get(row.name)
    if (previous === undefined || row.updated_at > previous.updated_at) latestSessionByName.set(row.name, row)
  }
  const mailboxDeafNames = new Set<string>()
  const mailboxDeafReasons = new Map<string, MailboxReadCapability["reason"]>()
  for (const row of sessionRows) {
    const capability = projectMailboxReadCapability(row)
    if (capability.state === "unavailable") {
      mailboxDeafNames.add(row.name)
      mailboxDeafReasons.set(row.name, capability.reason)
    }
  }
  // Any currently-registered session has a live `sessions` row and therefore
  // an addressable mailbox — durable-launch (hab-tracked) and plain
  // connection-scoped registrations alike (e.g. a CLI-rail pull seat that
  // joined without launch_id/launch_parent_pid). A tracked send to a known
  // name lands unless mailbox_read_capability.state is unavailable (24581:
  // a relay like telegram is reachable and deaf; the ball must bounce).
  // Untracked notify still delivers. The union below additionally covers
  // names that have since left `sessions` entirely (superseded/reaped rows)
  // but were active recently enough to deserve a grace period.
  // Only send admission consumes this directory. Keep its eager snapshot here,
  // before any recipient write; observers must not enumerate recent senders.
  const mailboxRecipientNames = includeRecipientDirectory ? new Set(knownNames) : undefined
  if (mailboxRecipientNames !== undefined) {
    const recentSince = observedAt - DEFAULT_MAX_SILENCE_SEC * 1_000
    const recentActivity = ctx.db
      .prepare(assertSingleStatement(RECENT_SENDERS_SQL))
      .all({ $since: recentSince }) as Array<{ name: string }>
    for (const row of recentActivity) mailboxRecipientNames.add(row.name)
  }
  const activeByName = new Map<string, ActiveSessionInfo[]>()
  for (const info of opts.getActiveSessionInfo()) {
    const siblings = activeByName.get(info.name) ?? []
    siblings.push(info)
    activeByName.set(info.name, siblings)
  }
  const observedAtIso = new Date(observedAt).toISOString()
  const cache = new Map<
    string,
    {
      observation: OwnerTransportObservation
      liveTransport: boolean
      consumers: readonly MailboxConsumer[]
      filterMode: string
    }
  >()

  const project = (name: string) => {
    const cached = cache.get(name)
    if (cached !== undefined) return cached
    const active = activeByName.get(name) ?? []
    const mailbox = {
      mailboxReadable: !mailboxDeafNames.has(name),
      lastMailboxReadAt: readLastMailboxReadAt(ctx.stmts, name),
      now: observedAt,
    }
    const registration = latestSessionByName.get(name)
    const ownerWaiting = opts.inboxWait?.hasLiveWaiter(name) === true
    const evidenceWithConsumers = active.map((info) => {
      const consumers = observeMailboxConsumers({
        pushTransportPids: info.pushTransportPids,
        ownerWaiting,
      })
      return {
        evidence: projectSessionTransportEvidence({
          transportConnected: true,
          transportPids: info.transportPids,
          agentPid: info.launchParentPid ?? info.pid,
          consumers,
          ...mailbox,
        }),
        consumers,
        filterMode: sessionFilterById.get(info.id) || "normal",
      }
    })
    const selectedPair = evidenceWithConsumers.find((row) => row.evidence.answer_capability === "observed") ??
      evidenceWithConsumers.find((row) => row.evidence.transport_alive && row.evidence.agent_alive) ??
      evidenceWithConsumers.find((row) => row.evidence.owner_state === "dead") ??
      evidenceWithConsumers[0] ?? {
        evidence: projectSessionTransportEvidence({
          transportConnected: false,
          transportPids: [],
          agentPid: null,
          consumers: [],
          ...mailbox,
        }),
        consumers: [] as readonly MailboxConsumer[],
        filterMode: registration?.filter_mode || "normal",
      }
    const selected = selectedPair.evidence
    const liveTransport = selected.transport_alive && selected.agent_alive
    const liveSiblings = evidenceWithConsumers.filter((row) => row.evidence.transport_alive && row.evidence.agent_alive)
    const pushSiblings = liveSiblings.filter((row) => row.consumers.includes("push-client"))
    const unionConsumers: readonly MailboxConsumer[] =
      liveSiblings.length > 0 ? [...new Set(liveSiblings.flatMap((row) => row.consumers))] : selectedPair.consumers
    const effectiveFilterMode =
      pushSiblings.length > 0
        ? (pushSiblings.find((row) => row.filterMode !== "focus")?.filterMode ?? "focus")
        : selectedPair.filterMode
    const departure = !liveTransport && registration !== undefined ? readSessionLeftFact(ctx, registration) : null
    const offlineSince =
      departure !== null && registration !== undefined && departure.ts >= registration.updated_at
        ? new Date(departure.ts).toISOString()
        : null
    const projected = {
      observation: {
        owner_transport_registered: selected.transport_registered,
        owner_transport_state: selected.transport_state,
        owner_state: selected.owner_state,
        owner_answer_capability: selected.answer_capability,
        owner_transport_reason:
          active.length === 0 && !knownNames.has(name) ? "no-session-record" : selected.answer_reason,
        owner_last_mailbox_read_age_ms: selected.last_mailbox_read_age_ms,
        owner_last_send_age_ms: readLastSendAge(ctx.stmts, name, observedAt),
        owner_transport_observed_at: observedAtIso,
        owner_transport_live: liveTransport,
        owner_transport_offline_since: offlineSince,
      } satisfies OwnerTransportObservation,
      liveTransport,
      consumers: unionConsumers,
      filterMode: effectiveFilterMode,
    }
    cache.set(name, projected)
    return projected
  }

  const projection = {
    observe: (name: string): OwnerTransportObservation => project(name).observation,
    deliveryTarget: (name: string): { consumers: readonly MailboxConsumer[]; filterMode: string } => {
      const p = project(name)
      return { consumers: p.consumers, filterMode: p.filterMode }
    },
    mailboxDeafNames,
    mailboxDeafReasons,
    /**
     * Names with a connected, PID-live transport. Routing, fallback bounces and
     * tracked-send admission key on this, never on answer capability: a seat
     * that nothing is consuming right now still reads at its next tick, so it
     * keeps its mail (24664). Only the reported delivery state reads the
     * consumer-aware capability.
     */
    liveTransportNames: new Set([...activeByName.keys()].filter((name) => project(name).liveTransport)),
    lastSeenMin: (name: string): number | null => {
      const ts = lastSeenByName.get(name)
      if (typeof ts !== "number") return null
      return Math.max(0, Math.round((observedAt - ts) / 60_000))
    },
  }
  // The flag and returned capability are tied at this private factory boundary.
  // An observer has no directory property, rather than an empty admission set.
  return (
    mailboxRecipientNames === undefined ? projection : { ...projection, mailboxRecipientNames }
  ) as typeof projection & (IncludeRecipientDirectory extends true ? { mailboxRecipientNames: Set<string> } : unknown)
}

type AcceptedDirectDeliveryResolution = Extract<DirectDeliveryResolution, { readonly status: "accepted" }>

interface ResolvedDirectRecipient {
  readonly recipient: string
  readonly resolution: AcceptedDirectDeliveryResolution
}

type ExpiredPendingRequest = {
  request_id: string
  recipient: string
  sender: string
  opened_at: number
  expires_at: number
  message_id: string
  fanout: "first" | "all"
  summary: string | null
}

/** Record deadline passage without releasing ownership. Expiry is an
 * escalation/presentation fact; only an explicit settlement edge may remove
 * the owner. The selection excludes already-recorded edges across both
 * retention tiers, and the transaction makes each daemon boundary observe a
 * stable set. */
function recordExpiredPendingRequests(ctx: TribeContext, now: number): number {
  return ctx.db.transaction(() => {
    const rows = ctx.stmts.selectExpiredPendingRequests.all({ $now: now }) as ExpiredPendingRequest[]
    for (const row of rows) {
      const fact = {
        schema_version: 2,
        request_id: row.request_id,
        recipient: row.recipient,
        sender: row.sender,
        opened_at: row.opened_at,
        expires_at: row.expires_at,
        message_id: row.message_id,
        fanout: row.fanout,
        summary: row.summary,
        observation: "deadline-passed",
        observed_at: now,
      } satisfies BallDeadlineObservationPayload
      logEvent(ctx, "ball.expired", undefined, fact, {
        sender: "daemon",
        ref: row.request_id,
        ts: now,
        summary: `Request ${row.request_id}: deadline passed; row remains open and owned.`,
      })
    }
    return rows.length
  })()
}

/**
 * #37247 (@cto ruling 2026-11-23): the published descriptor's `required` list is the contract, and
 * handleToolCall is the one boundary every tool call crosses — `tools/call`, the direct coord methods and
 * the tests alike. Enforced for the one tool whose handler had no validator of its own: join, where a
 * nameless call used to reach validateName as `undefined` (#38020's "join as unknown-<rand>" reading is
 * retired). send is deliberately out: its own validator already refuses a missing or non-string message by
 * name (handlers.ts `tribe.send: invalid message - must be a string`, the #25844/#30165 owner), and a
 * second guard here would change that canonical one-line shape. No wider tool sweep.
 */
const REQUIRED_ARGUMENT_TOOLS = new Set(["join"])

function isMissingValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim().length === 0)
}

function missingRequiredArgument(ctx: TribeContext, method: string, a: ToolArgs, opts: HandlerOpts): ToolResult | null {
  const tool = method.startsWith("tribe.") ? method.slice("tribe.".length) : method
  if (!REQUIRED_ARGUMENT_TOOLS.has(tool)) return null
  const required = commandDescriptorByMcpName(tool)?.mcp.inputSchema.required ?? []
  // A nameless join carrying an identity token is not automatically anonymous: the token adopts the name
  // of an inactive prior session (resolveRuntimeJoinIdentity). #37247 acceptance 3 keeps that policy
  // unchanged, so the decision asks the SAME resolver the handler will use — a token with no prior row
  // supplies nothing and is still a missing name, not a raw TypeError from validateName(undefined).
  const tokenSuppliesName = (): boolean => {
    if (tool !== "join") return false
    if (a.identity_token === undefined && a.identityToken === undefined) return false
    return !isMissingValue(resolveRuntimeJoinIdentity(ctx, a, opts.hasActiveTransport).joinName)
  }
  const missing = required.filter((field) => {
    if (!isMissingValue(a[field])) return false
    if (field === "name") return !tokenSuppliesName()
    return true
  })
  if (missing.length === 0) return null
  const named = missing.map((field) => `'${field}'`).join(", ")
  const message =
    `tribe.${tool}: missing required argument${missing.length === 1 ? "" : "s"} ${named} — the published ` +
    `tool schema declares ${missing.length === 1 ? "it" : "them"} required, so nothing was ` +
    `${tool === "join" ? "joined or renamed" : "sent or tracked"}`
  log.warn?.(message)
  return jsonResult({ error: message, missing_arguments: missing }, { isError: true })
}

export function handleToolCall(
  ctx: TribeContext,
  name: string,
  a: ToolArgs,
  opts: HandlerOpts,
  connId?: string,
): ToolResult | Promise<ToolResult> {
  const missing = missingRequiredArgument(ctx, name, a, opts)
  if (missing !== null) return missing
  // Class-default deadlines are daemon-owned escalation; a sender can only
  // override their duration. Every RPC boundary records elapsed deadlines
  // before projecting attention, but ownership remains active until an actual
  // reply or typed non-reply settlement. History remains for audit/replay.
  const now = Date.now()
  recordExpiredPendingRequests(ctx, now)
  // Presence heartbeat (@km/tribe/19784): ANY authenticated tool call
  // refreshes the caller's last_seen — presence = "spoke to the daemon
  // recently", not "joined or drained rows recently". Before this, send-only
  // / empty-drain sessions read as idle (the 2026-06-10 false-idle class,
  // pinned in tests/tribe-delivery-semantics.test.ts).
  ctx.stmts.touchSessionPresence.run({ $id: ctx.sessionId, $now: now })
  switch (name) {
    case TRIBE_COORD_METHODS.send:
      return handleSend(ctx, a, opts)
    case TRIBE_COORD_METHODS.fetch:
      return handleFetch(ctx, a, opts)
    case TRIBE_COORD_METHODS.members:
      return handleSessions(ctx, a, opts)
    case TRIBE_COORD_METHODS.inboxWait:
      return handleInboxWait(ctx, a, opts, connId)
    case TRIBE_COORD_METHODS.rename:
      return handleRename(ctx, a, opts)
    case TRIBE_COORD_METHODS.join:
      return handleJoin(ctx, a, opts)
    case TRIBE_COORD_METHODS.health:
      return handleHealth(ctx, a, opts)
    case TRIBE_COORD_METHODS.restart:
      return handleRestart(ctx, a, opts.cleanup)
    case TRIBE_COORD_METHODS.stop:
      return handleStop(ctx, a, opts)
    case TRIBE_COORD_METHODS.retro:
      return handleRetro(ctx, a)
    case TRIBE_COORD_METHODS.debug:
      return handleDebug(ctx, a, opts)
    case TRIBE_COORD_METHODS.repair:
      return handleRepair(ctx, a, opts)
    case TRIBE_COORD_METHODS.filter:
      return handleFilter(ctx, a)
    case TRIBE_COORD_METHODS.lifecyclePublish:
      return handleLifecyclePublish(ctx, a, opts)
    case TRIBE_COORD_METHODS.healthPublish:
      return handleHealthPublish(ctx, a, opts)
    case TRIBE_COORD_METHODS.lifecycle:
      return handleLifecycle(a, opts)
    case TRIBE_COORD_METHODS.pending:
      return handlePending(ctx, a, opts)
    case TRIBE_COORD_METHODS.highteaTurnEnd:
      return handleHighteaTurnEnd(ctx, a)
    case TRIBE_COORD_METHODS.highteaChatRead:
      return handleHighteaChatRead(ctx, a)
    case TRIBE_COORD_METHODS.highteaChatPost:
      return handleHighteaChatPost(ctx, a)
    default:
      if (REMOVED_TRIBE_METHODS.has(name)) {
        throw new Error(removedTribeMethodMessage(name))
      }
      throw new Error(`Unknown tool: ${name}`)
  }
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/** Names of currently-active sessions, lexicographically sorted. Returned as
 *  `existing_names` on conflict errors so the caller can pick a non-colliding
 *  alternative without a separate `tribe.sessions` round-trip. */
function listActiveSessionNames(ctx: TribeContext, activeIds?: Set<string> | string[]): string[] {
  const rows = ctx.db.prepare("SELECT id, name FROM sessions").all() as Array<{ id: string; name: string }>
  const active = activeIds
    ? Array.isArray(activeIds)
      ? new Set(activeIds)
      : activeIds
    : new Set(rows.map((r) => r.id))
  return rows
    .filter((r) => active.has(r.id))
    .map((r) => r.name)
    .sort()
}

/**
 * 24588 row 4: A seat has a live launch when it has an active session in the
 * daemon's existing membership classification (getActiveSessionInfo).
 *
 * Reads the connection list (daemon clients Map filtered to participants)
 * rather than DB queries or PID probes; a stale entry reads as live, which
 * is safe for this guard (sweep skipped). No pid probe needed.
 * Required getter is called directly; observation errors propagate loudly (fail-loud).
 */
function hasLiveLaunch(opts: HandlerOpts, name: string): boolean {
  const activeInfo = opts.getActiveSessionInfo()
  return activeInfo.some((s) => s.name === name)
}

function parseDomains(value: string): string[] {
  const parsed: unknown = JSON.parse(value)
  return Array.isArray(parsed) && parsed.every((v) => typeof v === "string") ? parsed : []
}

function normalizeRecipients(value: unknown): string | string[] | null {
  const raw = typeof value === "string" ? [value] : Array.isArray(value) ? value : null
  if (!raw || raw.length === 0 || raw.some((recipient) => typeof recipient !== "string")) return null

  const recipients: string[] = []
  for (const recipient of raw as string[]) {
    const segments = recipient.split(",").map((segment) => segment.trim())
    if (segments.some((segment) => segment.length === 0)) return null
    recipients.push(...segments)
  }
  const unique = [...new Set(recipients)]
  if (unique.includes("*") && unique.length > 1) return null
  const only = unique.at(0)
  if (unique.length === 1 && only !== undefined) return only
  return unique
}

function activeBroadcastRecipients(ctx: TribeContext, answerableNames: ReadonlySet<string>): string[] {
  const names = [...answerableNames].filter((name) => name !== ctx.getName())
  if (names.length === 0) return []
  const placeholders = names.map(() => "?").join(", ")
  // This used to INNER JOIN room_members. Because every session was auto-joined
  // to its project room at register, the join matched everything — it was a
  // no-op filter standing in for "is a real session", and deleting the auto-join
  // without removing it would have made every broadcast enumerate ZERO
  // recipients. The membership table was never a room concept here; it was an
  // accidental liveness predicate.
  // A tracked broadcast opens a ball per recipient, and a recipient must be
  // able to settle it. Services (principal_class 'service': the page mailbox
  // projector, coordination-watch, dark-work and the like) register as
  // role='member' but can never answer, so admitting them opened a dead ball on
  // every fanout-all broadcast (28005; the 03f3d4bb poll admitted 2 services).
  // A service still receives the message row when it subscribes; it owns no
  // ball. Ball owners are seats (principal_class 'agent') only.
  const rows = ctx.db
    .prepare(
      assertSingleStatement(`
      SELECT s.name
      FROM sessions s
      WHERE s.name IN (${placeholders})
        AND s.role = 'member'
        AND s.principal_class <> 'service'
      ORDER BY s.name ASC
    `),
    )
    .all(...names) as Array<{ name: string }>
  return rows.map((row) => row.name)
}

/**
 * F23 (@cto 4da05ac8 + GO amendment): the send types that owe an answer, whose body must therefore carry the ask
 * itself. A request, assign, query or verdict whose body is shorter than {@link ANSWER_OWING_MIN_BODY} while its
 * summary is longer is refused by name: the summary is what the recipient sees first, the body is what they act on,
 * and an empty body leaves the ball with no statement of what is asked.
 */
const ANSWER_OWING_MIN_BODY = 40

const F12_MISSING_FANOUT_ERROR =
  "tribe.send: several recipients: pass --fanout all (each owes an answer) or --fanout first (any one answer settles it)"

/**
 * @cto 5823d40f: a service never answers for a seat, but a ball addressed to the service alone is its own to settle
 * (approve-run settles each card press the bridge sends it). Refused by name: any reply from a service on a ball whose
 * owners are not exactly that service, open or settled, including a ball it shares with a seat. Its own ball already
 * settled by another path is allowed and closes 0, as a seat's late reply does. Null for every non-service sender.
 */
/**
 * #44360 (@cto 1cc8d6ae (b)): a Hightea wake ball (topic hightea:delivery) settles only through hightea.turn.end, which
 * posts the reply to Hightea and ends the turn; a Tribe reply naming it would close the ball and post nothing. The id
 * is matched as sendMessage resolves it: the exact message id, or a prefix of one of the sender's own open balls.
 */
const HIGHTEA_REPLY_REFUSAL = "answer through finishTurn; a Tribe reply posts nothing to Hightea"
function highteaWakeReplyRefusal(ctx: TribeContext, sender: string, replyId: string): string | null {
  const exact = ctx.db
    .prepare(assertSingleStatement("SELECT 1 AS hit FROM messages WHERE id = ? AND topic = ?"))
    .get(replyId, HIGHTEA_WAKE_TOPIC) as { hit: number } | null
  const prefix =
    exact === null && replyId.length >= 8
      ? (ctx.db
          .prepare(
            assertSingleStatement(`
      SELECT 1 AS hit FROM pending_request p JOIN messages m ON m.id = p.message_id
      WHERE p.recipient = ? AND substr(p.request_id, 1, ?) = ? AND m.topic = ?
      LIMIT 1
    `),
          )
          .get(sender, replyId.length, replyId, HIGHTEA_WAKE_TOPIC) as { hit: number } | null)
      : null
  if (exact === null && prefix === null) return null
  return (
    `tribe.send: reply refused - ${replyId} is a Hightea wake: ${HIGHTEA_REPLY_REFUSAL}. ` +
    "Call the Tribe tool hightea.turn.end with the wake's deliveryId, outcome done and text your reply"
  )
}

/**
 * @cto pmr-1211-D MED 1: `tribe pending` close (single or batch) and prune refuse a Hightea wake ball by name, as
 * `tribe send` refuses a reply to one. Closing it would end the seat's obligation while the Hightea turn runs on with
 * nothing posted; the host settles it itself when the turn ends.
 *
 * @cto 8782f679 row 7: only while a live AHP host owns it (one of the running host's open turns holds the ball). With no
 * host running (not joined, host lock refused, not started), or a host that does not hold it (an earlier run's ball its
 * start could not sweep, AHP_TURN_BALL_UNSETTLED), nobody else could ever settle it: the close goes through, and the
 * reason is recorded as the settlement's close evidence and said in the answer.
 */
const HIGHTEA_CLOSE_REFUSAL =
  "hightea.turn.end is the only way to end a Hightea turn (the host's finishTurn settles this ball); a manual close or prune posts nothing to Hightea"
type HighteaWakeClose = { readonly refused: string } | { readonly unowned: string } | null
function highteaWakeClose(ctx: TribeContext, row: PendingSettlementRow): HighteaWakeClose {
  const hit = ctx.db
    .prepare(
      assertSingleStatement(
        "SELECT 1 AS hit FROM messages WHERE id = $id AND topic = $topic UNION ALL SELECT 1 AS hit FROM messages_archive WHERE id = $id AND topic = $topic LIMIT 1",
      ),
    )
    .get({ $id: row.message_id, $topic: HIGHTEA_WAKE_TOPIC }) as { hit: number } | null
  if (hit === null) return null
  const host = activeTurnEnder()
  if (host?.ownsBall(row.request_id) === true) {
    return { refused: `AHP_WAKE_BALL_CLOSE_REFUSED: ${row.request_id} is a Hightea wake: ${HIGHTEA_CLOSE_REFUSAL}` }
  }
  const why =
    host === undefined
      ? "no ahp-host runs in this daemon: not joined, host lock refused, or not started"
      : "the running ahp-host holds no open turn for it: an earlier run left it, or its turn ended without settling it"
  return {
    unowned: `AHP_WAKE_BALL_UNOWNED: no live AHP host owns this Hightea wake ${row.request_id} (${why}); closed by hand, and nothing is posted to Hightea`,
  }
}

/** #44360 S2: the seat's own Hightea turn end. The caller is this connection's session name, never an argument. */
async function handleHighteaTurnEnd(ctx: TribeContext, a: ToolArgs): Promise<ToolResult> {
  const role = ctx.getRole()
  const caller = role === "daemon" || role === "pending" || role === "watch" ? null : ctx.getName()
  const answer = await endHighteaTurn(caller, a)
  if ("error" in answer) log.warn?.(`tribe.hightea.turn.end refused for ${caller ?? "(no seat)"}: ${answer.error}`)
  return jsonResult(answer, "error" in answer ? { isError: true } : undefined)
}

/** #44921: read Hightea chats for this seat via its team's AHP host (own turn). Caller is strictly ctx.getName(). */
async function handleHighteaChatRead(ctx: TribeContext, a: ToolArgs): Promise<ToolResult> {
  const role = ctx.getRole()
  const caller = role === "daemon" || role === "pending" || role === "watch" ? null : ctx.getName()
  const answer = await readHighteaChat(caller, a)
  if (!answer.ok) {
    // Log code only (never token or untrusted door body).
    log.warn?.(`tribe.hightea.chat.read refused for ${caller ?? "(no seat)"}: ${answer.code}`)
    return jsonResult({ error: answer.error, code: answer.code }, { isError: true })
  }
  return jsonResult(answer)
}

/** #45196 (@cto cbc433af): post in a Hightea chat as this seat, without a wake. Caller is strictly ctx.getName(). */
async function handleHighteaChatPost(ctx: TribeContext, a: ToolArgs): Promise<ToolResult> {
  const role = ctx.getRole()
  const caller = role === "daemon" || role === "pending" || role === "watch" ? null : ctx.getName()
  const answer = await postHighteaChat(caller, a)
  if (!answer.ok) {
    // Code only: never the token, the text or the door's body.
    log.warn?.(`tribe.hightea.chat.post refused for ${caller ?? "(no seat)"}: ${answer.code}`)
    return jsonResult({ error: answer.error, code: answer.code }, { isError: true })
  }
  return jsonResult(answer)
}

function serviceReplyRefusal(ctx: TribeContext, sender: string, replyId: string): string | null {
  const session = ctx.db
    .prepare(assertSingleStatement("SELECT principal_class FROM sessions WHERE id = ?"))
    .get(ctx.sessionId) as { principal_class: string | null } | null
  if (session?.principal_class !== "service") return null
  const owners = (
    ctx.db
      .prepare(
        assertSingleStatement(`
      SELECT DISTINCT recipient FROM pending_request
      WHERE request_id IN (SELECT request_id FROM pending_request WHERE request_id = ? OR message_id = ?)
      ORDER BY recipient ASC
    `),
      )
      .all(replyId, replyId) as Array<{ recipient: string }>
  ).map((row) => row.recipient)
  if (owners.length === 1 && owners[0] === sender) return null
  if (owners.length > 0) {
    return (
      `tribe.send: delivery refused - a service settles only a ball addressed to its own name; ` +
      `${replyId} has owner ${owners.join(", ")}, not ${sender} alone`
    )
  }
  // Already settled (another path closed it, e.g. @chief by hand): a late reply on the service's own ball is a seat's
  // late reply — sent, closing 0, with the usual warning. Its owners are the recipients the request was sent to.
  const addressed = (
    ctx.db
      .prepare(
        assertSingleStatement(`
      SELECT recipient FROM messages WHERE kind = 'direct' AND (request = ? OR id = ?)
      UNION
      SELECT recipient FROM messages_archive WHERE kind = 'direct' AND (request = ? OR id = ?)
      ORDER BY recipient ASC
    `),
      )
      .all(replyId, replyId, replyId, replyId) as Array<{ recipient: string }>
  ).map((row) => row.recipient)
  if (addressed.length === 1 && addressed[0] === sender) return null
  const named = addressed.length === 0 ? "no known owner" : `owner ${addressed.join(", ")}`
  return (
    `tribe.send: delivery refused - a service settles only a ball addressed to its own name; ` +
    `${replyId} is settled and had ${named}, not ${sender} alone`
  )
}

/**
 * #42344 (@cto 5a105f90): a reply that settles a ball must reach the one who asked. A response or verdict whose `reply`
 * names an open ball of the sender's, but whose `to` leaves out that ball's requester, is refused before it is stored or
 * settles anything; the ball stays open. Specimen: @dev/2 answered @dev/4's assign with to "dev/4" (sigil dropped), and
 * the ball closed while the row sat under a name nobody reads. A live wrong seat ("@dev/14") is refused the same way.
 * A reply with no open ball (late, or never tracked) settles nothing and is left as before; a broadcast reaches everyone.
 */
/**
 * #42344 (@cto 268dbd77): the name a ball's requester reads now. pending_request.sender is the name the request was
 * sent under, and a rename (tribe.rename, tryInitialRename) renames the session row in place without touching it, so
 * the request's own message row names the one source: its session, whose name is the requester's current one. A
 * session a takeover tombstoned is history, and a request with no session row (archived, ended) keeps the stored name.
 */
function requesterCurrentName(ctx: TribeContext, messageId: string, storedSender: string): string {
  const row = ctx.db
    .prepare(
      assertSingleStatement(
        "SELECT s.name AS name FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.id = ?",
      ),
    )
    .get(messageId) as { name: string } | null
  if (row === null || isTakeoverTombstoneName(row.name)) return storedSender
  return row.name
}

/** The requester of the caller's open ball `reply` names: a reply needs no `to`, because the daemon knows who asked. */
function replyRequester(ctx: TribeContext, reply: unknown): string | undefined {
  if (typeof reply !== "string") return undefined
  const open = ctx.stmts.selectPendingForReplyRecipient.get({ $reply_id: reply, $recipient: ctx.getName() }) as {
    sender: string
    message_id: string
  } | null
  return open === null ? undefined : requesterCurrentName(ctx, open.message_id, open.sender)
}

function misaddressedReplyRefusal(
  ctx: TribeContext,
  sender: string,
  replyId: string,
  recipients: string | string[],
): string | null {
  if (recipients === "*") return null
  const open = ctx.stmts.selectPendingForReplyRecipient.get({ $reply_id: replyId, $recipient: sender }) as {
    request_id: string
    sender: string
    message_id: string
  } | null
  if (open === null) return null
  const requester = requesterCurrentName(ctx, open.message_id, open.sender)
  const to = Array.isArray(recipients) ? recipients : [recipients]
  if (to.includes(requester)) return null
  const held = new Set(
    (ctx.db.prepare(assertSingleStatement("SELECT DISTINCT name FROM sessions")).all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  )
  const hints = to
    .filter((name) => !held.has(name))
    .map((name) => {
      const nearest = nearestLiveName(name, held)
      return `${name} is not a known seat${nearest === undefined ? "" : ` (nearest: ${nearest})`}`
    })
  return (
    `tribe.send: delivery refused - this reply settles ${open.request_id} from ${requester}; ` +
    `address it to ${requester}, or leave to out and the daemon fills it in (CLI: tribe reply ${open.request_id} "<text>"; to was ${to.join(", ")})` +
    (hints.length === 0 ? "" : `; ${hints.join("; ")}`) +
    "; nothing was stored and the ball stays open"
  )
}

function handleSend(ctx: TribeContext, a: ToolArgs, opts: HandlerOpts): ToolResult {
  // The tribe-wire daemon is role-agnostic (F12 of
  // @km/tribe/15496-coordination-drift): every message type is delivered to
  // every session with no role gate. `assign` / `verdict` are ordinary
  // message types — coordination authority is an L3 concern, not a daemon one.
  const recipients = normalizeRecipients(a.to ?? replyRequester(ctx, a.reply))
  if (recipients === null) {
    return jsonResult({
      error:
        "tribe.send: invalid to - must be a non-empty string or array of non-empty strings" +
        (a.to === undefined && typeof a.reply === "string"
          ? `; to may be left out only when reply names an open ball of yours, and ${a.reply} names none`
          : ""),
    })
  }
  // The MCP surface is where a model writes `type` by hand, so it is the ONE
  // place an unknown value can arrive; the CLI already refuses it
  // (wire/src/cli/send.ts). Accepting it here STORED the message and opened no
  // ball — a quoted `"request"` from an agent's tool call rode through as a
  // type no consumer recognises, and the sender believed it had asked
  // (@i/21-wire/28200). Refuse it like the CLI, naming the value and the list.
  // `!= null` (not `!== undefined`): the old `(a.type as string) ?? "notify"`
  // treats an explicit null — a harness serializing an unset optional that way
  // — exactly like omitted, and a census cannot see that population. Only a
  // non-null unknown value is refused (@cto 74b5accb).
  if (a.type != null && !(TRIBE_MESSAGE_TYPES as readonly string[]).includes(a.type as string)) {
    return jsonResult({
      error: `tribe.send: invalid type '${String(a.type)}' - expected one of: ${TRIBE_MESSAGE_TYPES.join(", ")}`,
    })
  }
  const msgType = (a.type as string) ?? "notify"
  // A caller that mistypes the body field sends no `message` at all, and the
  // validator then throws on undefined - indistinguishable from a broken tool.
  // Every neighbouring argument refuses by name; so does this one
  // (@i/21-wire/34396-missing-message-throws-typeerror).
  if (typeof a.message !== "string") {
    const keys = Object.keys(a).filter((key) => a[key] !== undefined)
    return jsonResult({
      error: `tribe.send: invalid message - must be a string; the call carried ${keys.length === 0 ? "no keys" : keys.join(", ")}, so send the text as message`,
    })
  }
  const truncation = sanitizeMessageWithReport(a.message)
  const sanitized = truncation.content
  const deliveryArg = a.delivery
  let delivery: Delivery | undefined
  if (deliveryArg === "push" || deliveryArg === "pull") delivery = deliveryArg
  else if (deliveryArg !== undefined) {
    return jsonResult({ error: "tribe.send: invalid delivery - must be 'push' or 'pull'" })
  }
  const messageIdArg = a.message_id
  if (messageIdArg !== undefined && (typeof messageIdArg !== "string" || messageIdArg.trim().length === 0)) {
    return jsonResult({ error: "tribe.send: invalid message_id - must be a non-empty client-generated UUID" })
  }
  // #41313 (@cto e4d5208c): a page's alarm identity, stored on the row and read back on the ball it opens.
  let alarm: MessageAlarm | undefined
  if (a.alarm !== undefined) {
    const parsed = parseMessageAlarm(a.alarm)
    if ("error" in parsed) return jsonResult({ error: `tribe.send: invalid alarm - ${parsed.error}` })
    alarm = parsed
  }
  // Ball-tracker fields (@km/tribe/message-ball-tracker Phase 2a): typed
  // non-self direct actionables auto-open a semantic ball in sendMessage.
  // `request:true` explicitly applies message-id ownership to another type;
  // a string overrides the id. Response/verdict + reply settle; other types correlate without closing.
  const requestArg = a.request
  const replyArg = a.reply
  const rawFanout = a.fanout == null ? undefined : a.fanout
  if (rawFanout !== undefined && rawFanout !== "first" && rawFanout !== "all") {
    return jsonResult({
      error: `tribe.send: invalid fanout '${String(rawFanout)}' - expected one of: first, all`,
    })
  }
  const fanoutArg = rawFanout
  if (requestArg !== undefined && requestArg !== true && typeof requestArg !== "string") {
    return jsonResult({ error: "tribe.send: invalid request - must be true or a non-empty string" })
  }
  if (typeof requestArg === "string" && requestArg.trim().length === 0) {
    return jsonResult({ error: "tribe.send: invalid request - must be true or a non-empty string" })
  }
  if (typeof requestArg === "string" && requestArg.trim() === "true") {
    return jsonResult({
      error: 'tribe.send: invalid request - "true" is reserved for generated tracking, pass boolean true',
    })
  }
  // #34150: solicitation is a tracked broadcast nobody owes until claimed.
  const solicitationArg = a.solicitation
  if (solicitationArg !== undefined && typeof solicitationArg !== "boolean") {
    return jsonResult({ error: "tribe.send: invalid solicitation - must be true or omitted" })
  }
  if (solicitationArg === true) {
    if (!Array.isArray(recipients) && recipients !== "*") {
      return jsonResult({
        error:
          "tribe.send: solicitation requires a broadcast (*) or recipient list - nobody can owe an unknown-owner question addressed to one seat",
      })
    }
    if (replyArg !== undefined) {
      return jsonResult({ error: "tribe.send: solicitation cannot carry reply - it opens, it does not settle" })
    }
  }
  // F12 (#30913, @cto 8b22f164): multi-recipient request/query/assign must name
  // fanout explicitly so a first reply never silently closes another owner's ball.
  if (
    AUTO_TRACK_TYPES_SET.has(msgType) &&
    solicitationArg !== true &&
    ((Array.isArray(recipients) && recipients.length > 1) || recipients === "*") &&
    fanoutArg === undefined
  ) {
    return jsonResult({ error: F12_MISSING_FANOUT_ERROR })
  }
  const requestFlag = requestArg === true
  const requestId = typeof requestArg === "string" ? requestArg.trim() : null
  const replyId = typeof replyArg === "string" ? replyArg : null
  let expiresInMs: number | undefined
  if (a.expires_in_ms !== undefined) {
    if (
      typeof a.expires_in_ms !== "number" ||
      !Number.isSafeInteger(a.expires_in_ms) ||
      a.expires_in_ms <= 0 ||
      a.expires_in_ms > MAX_BALL_TTL_MS
    ) {
      return jsonResult({
        error: `tribe.send: invalid expires_in_ms - must be a positive integer no greater than ${MAX_BALL_TTL_MS}`,
      })
    }
    expiresInMs = a.expires_in_ms
  }
  if (a.incident !== undefined || a.if_current !== undefined || a.incident_data !== undefined) {
    return jsonResult({
      error:
        "tribe.send: @gate/wire-incident-removed — incident, incident_data, and if_current were removed (#31086); alert via a Hab log rule or send a plain type=request",
    })
  }
  const sender = ctx.getName()
  if (replyId !== null) {
    const refusal = highteaWakeReplyRefusal(ctx, sender, replyId) ?? serviceReplyRefusal(ctx, sender, replyId)
    if (refusal !== null) return jsonResult({ error: refusal })
  }
  if (replyId !== null && (msgType === "response" || msgType === "verdict")) {
    const refusal = misaddressedReplyRefusal(ctx, sender, replyId, recipients)
    if (refusal !== null) return jsonResult({ error: refusal })
  }
  if (replyId === null && (msgType === "response" || msgType === "verdict")) {
    const refusal = refNamesOwnOpenBallRefusal(ctx, sender, msgType, recipients, a.ref as string | undefined)
    if (refusal !== null) return jsonResult({ error: refusal })
  }
  // #34150: write-path expiry conversion for unclaimed solicitations.
  settleExpiredSolicitations(ctx, Date.now())
  // An authenticated broadcast uses the same owner snapshot and transaction as explicit tracking.
  // Unattributed pending callers remain ambient and must not advertise a nonexistent request id.
  const senderIdentity = ctx.stmts.selectSessionAuthority.get({ $id: ctx.sessionId }) as {
    identity_sid: string | null
  } | null
  const trackBroadcast =
    recipients === "*" &&
    AUTO_TRACK_TYPES_SET.has(msgType) &&
    senderIdentity !== null &&
    sessionAuthority(senderIdentity) === "verified"
  const trackWithMessageId = requestFlag || solicitationArg === true || (requestId === null && trackBroadcast)
  const hasImplicitOwner = Array.isArray(recipients)
    ? recipients.some((recipient) => recipient !== sender)
    : recipients !== "*" && recipients !== sender
  const willTrack = trackWithMessageId || requestId !== null || (hasImplicitOwner && AUTO_TRACK_TYPES_SET.has(msgType))
  // 27735 B (@cto bd599f15): an owner may re-set its own open ball's due through a TAKING receipt (status + ref,
  // addressed to the ball's requester). Every other untracked send still refuses expires_in_ms.
  let redue: BallTracker["redue"]
  // 30145: the receipt shape has one meaning — it re-sets the due of the ball it names. A tracked shape would open
  // a NEW ball instead and leave that due untouched while the send still reports success, so the conflict refuses.
  if (expiresInMs !== undefined && willTrack && msgType === "status" && typeof a.ref === "string" && a.ref !== "") {
    return jsonResult({
      error:
        "tribe.send: invalid options - expires_in_ms with status + ref is a TAKING receipt, which re-sets the due " +
        `of ${a.ref} and cannot also open tracking; drop the request/incident arguments to re-due it, ` +
        "or omit expires_in_ms to send a tracked message",
    })
  }
  let ignoredExpiry: string | undefined
  if (expiresInMs !== undefined && !willTrack) {
    // The ref is matched exactly as it is stored, because only an exact ref makes this message a TAKING receipt.
    const ref = typeof a.ref === "string" ? a.ref : ""
    if (msgType !== "status" || ref === "" || typeof recipients !== "string" || recipients === "*") {
      ignoredExpiry =
        `expires_in_ms ignored: this ${msgType} opens no ball, and only a tracked request or a status + ref TAKING ` +
        "receipt on an open ball you own takes a due"
      expiresInMs = undefined
    }
  }
  if (expiresInMs !== undefined && !willTrack && typeof recipients === "string") {
    const ref = typeof a.ref === "string" ? a.ref : ""
    if (replyId !== null) {
      return jsonResult({
        error:
          "tribe.send: invalid options - a re-due requires the status + ref receipt without reply; " +
          "send that receipt with expires_in_ms, or omit expires_in_ms to send a non-closing progress reply",
      })
    }
    const resolved = receiptRedue(ctx, { owner: sender, requester: recipients, ref, expiresInMs })
    if ("error" in resolved) return jsonResult({ error: `tribe.send: refused re-due - ${resolved.error}` })
    redue = resolved
    expiresInMs = undefined
  }
  expiresInMs ??= defaultBallTtlMs(msgType, willTrack)
  const summaryArg = typeof a.summary === "string" ? a.summary.trim() : ""
  const llmSender = ctx.claudeSessionId !== null || ctx.claudeSessionName !== null
  if (llmSender && summaryArg.length === 0) {
    return jsonResult({
      error: "tribe.send: summary required - author a one-line summary before sending",
    })
  }
  // 20316 #3: LLM senders must author the one-line summary up front. Non-LLM
  // callers still get the derived fallback so legacy CLI/human sends remain
  // ergonomic.
  const summaryDerived = summaryArg.length === 0
  const summary = !summaryDerived ? summaryArg : deriveSummary(sanitized)
  // A request, assign, query or verdict that says only "ok" while the summary says everything ships a ball nobody can
  // act on — the recipient reads the summary in the wake and finds nothing behind it. status/notify owe no answer, so a
  // short body stays legitimate for them.
  // A DERIVED summary is not the author's ask (a watcher's incident edge takes its condition, a legacy CLI send takes
  // its body), so only an authored summary longer than a thin body is the failure this refuses.
  if (!summaryDerived && ACTIONABLE_TYPES_SET.has(msgType)) {
    const bodyLength = sanitized.trim().length
    if (bodyLength < ANSWER_OWING_MIN_BODY && summary.length > bodyLength) {
      return jsonResult({
        error:
          `tribe.send: message too short for a ${msgType} - the body is what the recipient acts on, so put the ask ` +
          "there (40 characters or more), not only in the summary",
      })
    }
  }
  const classification = {
    summary,
    ...(delivery ? { delivery } : {}),
    ...(typeof messageIdArg === "string" ? { messageId: messageIdArg.trim() } : {}),
    ...(alarm === undefined ? {} : { alarm }),
  }
  const observedAt = Date.now()
  const transport = ownerTransportObservationProjector(ctx, opts, observedAt, true)
  const resolveRecipient = (recipient: string, tracked: boolean): DirectDeliveryResolution =>
    resolveDirectDelivery(recipient, transport, opts.resolveDelivery, tracked, delivery)
  if (Array.isArray(recipients) || (Array.isArray(a.to) && recipients !== "*")) {
    return handleMultiSend({
      ctx,
      args: a,
      recipients: Array.isArray(recipients) ? recipients : [recipients],
      msgType,
      content: sanitized,
      classification,
      sender,
      requestArg,
      requestFlag,
      requestId,
      replyId,
      fanout: fanoutArg,
      solicitation: solicitationArg === true,
      expiresInMs,
      summary,
      summaryDerived,
      ignoredExpiry,
      truncation,
      resolveRecipient,
      transport,
      observedAt,
      willTrack,
    })
  }

  const broadcastOwners =
    recipients === "*" && (trackWithMessageId || requestId !== null)
      ? activeBroadcastRecipients(
          ctx,
          new Set([...transport.liveTransportNames].filter((name) => !transport.mailboxDeafNames.has(name))),
        )
      : undefined
  if (recipients === "*" && broadcastOwners?.length === 0) {
    const longDetail =
      `at admission snapshot ${new Date(observedAt).toISOString()}, no answer-capable broadcast owner was observed; ` +
      "start or resume a recipient, address a declared live holder, or retry later"
    return trackedDeliveryFailure(ctx, {
      recipients: [recipients],
      reason: "failed to deliver to * - no online recipients",
      detail: longDetail,
      observedAt,
      args: a,
      requestId,
    })
  }
  const hasLiveBroadcastRecipient =
    recipients === "*" &&
    (broadcastOwners !== undefined
      ? broadcastOwners.length > 0
      : activeBroadcastRecipients(
          ctx,
          new Set([...transport.liveTransportNames].filter((name) => !transport.mailboxDeafNames.has(name))),
        ).length > 0)
  const resolution =
    recipients === "*"
      ? ({ status: "accepted", state: hasLiveBroadcastRecipient ? "online" : "offline" } as const)
      : resolveRecipient(recipients, willTrack)
  if (resolution.status !== "accepted") {
    if (willTrack) {
      return trackedDeliveryFailure(ctx, {
        recipients: [recipients],
        reason: resolution.reason,
        detail: resolution.detail,
        observedAt,
        args: a,
        requestId,
      })
    }
    const shortReason = resolution.reason.startsWith("failed to deliver to")
      ? resolution.reason
      : `failed to deliver to ${recipients} - ${resolution.reason}`
    return jsonResult({
      error: `tribe.send: ${shortReason}`,
      ...(resolution.detail ? { detail: resolution.detail } : {}),
    })
  }
  const result = sendMessage(
    ctx,
    recipients,
    sanitized,
    msgType,
    a.bead as string | undefined,
    a.ref as string | undefined,
    "direct",
    classification,
    {
      request: trackWithMessageId ? true : (requestId ?? undefined),
      owner: resolution.state === "bounced" ? resolution.to : undefined,
      reply: replyId ?? undefined,
      fanout: fanoutArg,
      solicitation: solicitationArg === true ? true : undefined,
      expiresInMs,
      owners: broadcastOwners,
      ...(redue === undefined ? {} : { redue }),
    },
  )
  if (redue !== undefined && !result.deduplicated) {
    log.info?.(
      `re-due ${redue.requestId} (owner ${redue.recipient}) by receipt ${result.id}: ` +
        `${redue.previousExpiresAt === null ? "no due" : new Date(redue.previousExpiresAt).toISOString()} -> ` +
        new Date(redue.expiresAt).toISOString(),
    )
  }
  const effectiveRequestId =
    trackWithMessageId || (requestId === null && hasImplicitOwner && AUTO_TRACK_TYPES_SET.has(msgType))
      ? result.id
      : requestId
  if (!result.deduplicated) {
    persistDeadLetter(ctx, resolution, sanitized, a, classification, effectiveRequestId)
  }
  if (!result.deduplicated) {
    logEvent(ctx, `message.sent.${msgType}`, a.bead as string | undefined, {
      to: recipients,
      message_id: result.id,
      ...(summaryDerived ? { summary_derived: true } : {}),
    })
  }
  const replyReport = committedReplyReport(ctx, sender, [recipients], result.tracker)
  // @ag/tribe/30160: one fact set for the CLI's single-line notice; the CLI no
  // longer re-derives ball openness from a second pending read (@cto GO).
  const ballFact = namedBallReference(ctx, {
    owner: sender,
    reply: replyId,
    tracker: replyReport.tracker,
    dueAt: redue?.expiresAt,
  })
  const warning = combineWarnings(
    maybeDerivedSummaryWarning(summaryDerived),
    ignoredExpiry,
    maybeTruncationWarning(truncation),
    maybeProgressReplyNote(ctx, sender, msgType, replyId, a.ref as string | undefined),
    replyReport.warning,
    maybeDeliveryNote(
      msgType,
      sender,
      [{ name: recipients, attentionRequired: result.attentionRequired === true }],
      willTrack,
      transport,
    ),
  )
  return jsonResult({
    sent: true,
    id: result.id,
    ...(effectiveRequestId ? { request_id: effectiveRequestId } : {}),
    ...(ballFact ? { ball: ballFact } : {}),
    delivery: deliveryReport([{ recipient: recipients, resolution }], transport)[0],
    ...(replyReport.tracker ? { tracker: replyReport.tracker } : {}),
    ...(result.deduplicated ? { deduplicated: true } : {}),
    ...(redue === undefined || result.deduplicated
      ? {}
      : {
          applied_due: {
            request_id: redue.requestId,
            previous_expires_at: redue.previousExpiresAt,
            expires_at: redue.expiresAt,
          },
        }),
    ...replyReport.replyCloseFailed,
    summary,
    ...(summaryDerived ? { summary_derived: true } : {}),
    ...truncationReport(truncation),
    ...(warning ? { warning } : {}),
  })
}

/**
 * @ag/tribe/30160 (@cto GO): the one fact set the CLI needs to say, in a single
 * line, whether a send that NAMED a tracked ball settled it. The CLI must not
 * classify ownership or type itself; it renders these fields. `open` is a
 * claim about the tracker, so it is made only from a row this send's own
 * recipient lookup returned. Only `reply` names a ball here (@cto 30160
 * revision): a bare `ref` is a correlation, and 22990 keeps a TAKING receipt
 * (status + ref on your own open ball) silent — the daemon adds no fact for it.
 */
function namedBallReference(
  ctx: TribeContext,
  input: { owner: string; reply: string | null; tracker?: Tracker; dueAt?: number },
): { request_id: string; open: boolean; due_at?: number; cause?: string } | undefined {
  const named = input.reply
  if (named === null || named.length === 0) return undefined
  // @cto 30160 follow-up: a tracker row this send closed is not a failed close.
  // The pending row is already gone here, so falling through to
  // formatPendingCloseCause would stamp its "closed 0 rows" lead beside a
  // successful tracker.closed >= 1 — a fact that contradicts itself.
  if (typeof input.tracker?.closed === "number" && input.tracker.closed > 0) {
    return { request_id: input.tracker.request_id ?? named, open: false }
  }
  const row = ctx.stmts.selectPendingForReplyRecipient.get({
    $reply_id: named,
    $recipient: input.owner,
  }) as { request_id: string; expires_at: number | null } | null
  const requestId = input.tracker?.request_id ?? row?.request_id ?? named
  if (row !== null) {
    const dueAt = input.dueAt ?? row.expires_at
    return { request_id: requestId, open: true, ...(dueAt === null || dueAt === undefined ? {} : { due_at: dueAt }) }
  }
  const cause =
    input.tracker?.cause ??
    formatPendingCloseCause(pendingCloseCause(ctx, requestId, input.owner), requestId, input.owner)
  return { request_id: requestId, open: false, ...(cause.length === 0 ? {} : { cause }) }
}

/**
 * 27735 B (@cto bd599f15): the ball a TAKING receipt may re-due, matched the way the TAKING receipt query matches
 * (owner = receipt sender, requester = receipt recipient, ref = the ball's request or message id), or why not. The
 * new due is receipt time plus `expiresInMs`, earlier or later; `expiresInMs` is already bounded by MAX_BALL_TTL_MS.
 * 31092 (@cto 618f9d5a): a passed deadline is exactly what makes a ball owed again, so it re-takes; an incident ball
 * takes the receipt too, and its due is the quiet-until that re-alarms the owner when it passes.
 */
function receiptRedue(
  ctx: TribeContext,
  input: { owner: string; requester: string; ref: string; expiresInMs: number },
): NonNullable<BallTracker["redue"]> | { error: string } {
  const ball = ctx.stmts.selectPendingForReplyRecipient.get({ $reply_id: input.ref, $recipient: input.owner }) as {
    request_id: string
    expires_at: number | null
    sender: string
  } | null
  if (ball === null || ball.sender !== input.requester) {
    return {
      error:
        `${input.ref} names no open ball owned by ${input.owner} and requested by ${input.requester}; ` +
        "a receipt re-sets only the due of a ball its sender owns",
    }
  }
  const expiresAt = Date.now() + input.expiresInMs
  return { requestId: ball.request_id, recipient: input.owner, previousExpiresAt: ball.expires_at, expiresAt }
}

/**
 * #44370 (@cto 5a6008dc): deterministic RFC-4122 v5-shaped UUID derived from (message_id, recipient) for array
 * recipient lists (including 1-element lists) so every recipient row keeps its own UNIQUE messages.id without a
 * schema migration.
 */
function recipientListMessageId(messageId: string, recipient: string): string {
  const digest = createHash("sha256")
    .update("tribe:list-message-id:v1\0")
    .update(messageId)
    .update("\0")
    .update(recipient)
    .digest()
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80
  const hex = digest.subarray(0, 16).toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * #44370 (@cto 5a6008dc): refuse loudly when a list send reuses a client message_id that was already committed for
 * a different recipient set (or for a single-recipient send under that raw id). Uses indexed lookups on `id` and
 * `request` only when `messageId` is provided.
 */
function listMessageIdConflictRefusal(
  ctx: TribeContext,
  messageId: string,
  sharedRequestId: string | null,
  recipients: readonly string[],
): string | null {
  const singleRow = ctx.db
    .prepare(
      assertSingleStatement(`
        SELECT recipient FROM messages WHERE id = ?
        UNION
        SELECT recipient FROM messages_archive WHERE id = ?
        ORDER BY recipient ASC
      `),
    )
    .all(messageId, messageId) as Array<{ recipient: string }>
  if (singleRow.length > 0) {
    return `tribe.send: message_id ${messageId} was already used for recipients [${singleRow.map((r) => r.recipient).join(", ")}]`
  }
  if (sharedRequestId === null) return null
  const existing = (
    ctx.db
      .prepare(
        assertSingleStatement(`
          SELECT DISTINCT recipient FROM messages WHERE kind = 'direct' AND request = ?
          UNION
          SELECT DISTINCT recipient FROM messages_archive WHERE kind = 'direct' AND request = ?
          ORDER BY recipient ASC
        `),
      )
      .all(sharedRequestId, sharedRequestId) as Array<{ recipient: string }>
  ).map((row) => row.recipient)
  if (existing.length === 0) return null
  const incoming = new Set(recipients)
  if (existing.some((recipient) => !incoming.has(recipient))) {
    return `tribe.send: message_id ${messageId} was already used for recipients [${existing.join(", ")}]`
  }
  return null
}

function handleMultiSend(input: {
  ctx: TribeContext
  args: ToolArgs
  recipients: readonly string[]
  msgType: string
  content: string
  classification: Classification
  sender: string
  requestArg: true | string | undefined
  requestFlag: boolean
  requestId: string | null
  replyId: string | null
  fanout: "first" | "all" | undefined
  solicitation?: boolean
  expiresInMs: number | undefined
  summary: string
  summaryDerived: boolean
  ignoredExpiry?: string
  truncation: SanitizedMessage
  resolveRecipient: (recipient: string, tracked: boolean) => DirectDeliveryResolution
  transport: OwnerTransportProjector
  observedAt: number
  willTrack: boolean
}): ToolResult {
  const listMessageId = input.classification.messageId
  const implicitlyTracked =
    AUTO_TRACK_TYPES_SET.has(input.msgType) && input.recipients.some((recipient) => recipient !== input.sender)
  const generatedRequestId = listMessageId ?? randomUUID()
  const sharedRequestId = input.requestFlag
    ? generatedRequestId
    : (input.requestId ?? (implicitlyTracked || input.solicitation ? generatedRequestId : null))
  if (listMessageId !== undefined) {
    const conflict = listMessageIdConflictRefusal(input.ctx, listMessageId, sharedRequestId, input.recipients)
    if (conflict !== null) return jsonResult({ error: conflict })
  }
  const explicitlyTracked = input.requestFlag || input.requestId !== null
  const {
    resolved: resolutions,
    refused,
    misaddressed,
  } = resolveDirectRecipients(input.recipients, (recipient) =>
    input.resolveRecipient(
      recipient,
      explicitlyTracked || (AUTO_TRACK_TYPES_SET.has(input.msgType) && recipient !== input.sender),
    ),
  )
  const firstRefusal = misaddressed ?? (resolutions.length === 0 ? refused[0] : undefined)
  if (firstRefusal !== undefined) {
    const others = misaddressed === undefined ? refused.slice(1).map((entry) => entry.recipient) : []
    const resolutionFailure = {
      message: firstRefusal.message + (others.length === 0 ? "" : `; not delivered either: ${others.join(", ")}`),
      detail: firstRefusal.detail,
    }
    if (sharedRequestId !== null) {
      return trackedDeliveryFailure(input.ctx, {
        recipients: input.recipients,
        reason: resolutionFailure.message.replace(/^tribe\.send:\s*/u, ""),
        detail: resolutionFailure.detail,
        observedAt: input.observedAt,
        args: input.args,
        requestId: sharedRequestId,
      })
    }
    return jsonResult({
      error: resolutionFailure.message,
      ...(resolutionFailure.detail ? { detail: resolutionFailure.detail } : {}),
    })
  }
  const delivered = resolutions.map((entry) => entry.recipient)
  // A recipient a tracked list could not reach is the same delivery failure a whole-list refusal records.
  if (sharedRequestId !== null && refused.length > 0) {
    logEvent(
      input.ctx,
      "message.delivery-failed",
      input.args.bead as string | undefined,
      {
        schema_version: 1,
        recipients: refused.map((entry) => entry.recipient),
        reason: refused.map((entry) => entry.message.replace(/^tribe\.send:\s*/u, "")).join("; "),
        detail: refused.map((entry) => entry.detail ?? entry.message).join("; "),
        observed_at: input.observedAt,
        request_id: sharedRequestId,
      },
      { sender: input.sender, ref: input.args.ref as string | undefined, ts: input.observedAt },
    )
  }
  const results = resolutions.map(({ recipient, resolution }) => {
    const recipientClassification =
      listMessageId === undefined
        ? input.classification
        : { ...input.classification, messageId: recipientListMessageId(listMessageId, recipient) }
    const result = sendMessage(
      input.ctx,
      recipient,
      input.content,
      input.msgType,
      input.args.bead as string | undefined,
      input.args.ref as string | undefined,
      "direct",
      recipientClassification,
      {
        // Implicit tracking still excludes self-directed rows. Explicit
        // request:true/string retains its existing ability to name any
        // direct recipient, including the sender.
        request:
          input.requestArg === undefined && recipient === input.sender ? undefined : (sharedRequestId ?? undefined),
        owner: resolution.state === "bounced" ? resolution.to : undefined,
        reply: input.replyId ?? undefined,
        fanout: input.fanout,
        solicitation: input.solicitation ? true : undefined,
        expiresInMs: input.expiresInMs,
      },
    )
    if (!result.deduplicated) {
      persistDeadLetter(input.ctx, resolution, input.content, input.args, recipientClassification, sharedRequestId)
    }
    return { ...result, recipient, resolution }
  })
  const allDeduplicated =
    listMessageId !== undefined && results.length > 0 && results.every((result) => result.deduplicated === true)
  const replyReport = committedReplyReport(
    input.ctx,
    input.sender,
    delivered,
    input.msgType === "response" || input.msgType === "verdict"
      ? aggregateReplyTracker(results, input.replyId)
      : undefined,
  )
  const warning = combineWarnings(
    refused.length === 0
      ? undefined
      : `PARTIAL: not delivered to ${refused.map((entry) => entry.message.replace(/^tribe\.send:\s*(failed to deliver to\s*)?/u, "")).join("; ")}; delivered to ${delivered.join(", ")}`,
    maybeDerivedSummaryWarning(input.summaryDerived),
    input.ignoredExpiry,
    maybeTruncationWarning(input.truncation),
    maybeProgressReplyNote(input.ctx, input.sender, input.msgType, input.replyId, input.args.ref as string | undefined),
    replyReport.warning,
    maybeDeliveryNote(
      input.msgType,
      input.sender,
      results.map((r) => ({ name: r.recipient, attentionRequired: r.attentionRequired === true })),
      input.willTrack,
      input.transport,
    ),
  )
  const deliveries = deliveryReport(results, input.transport).map((entry, index) =>
    listMessageId === undefined ? entry : { ...entry, deduplicated: results[index]?.deduplicated === true },
  )
  if (!allDeduplicated) {
    logEvent(input.ctx, `message.sent.${input.msgType}`, input.args.bead as string | undefined, {
      to: delivered,
      message_ids: results.map((result) => result.id),
      ...(sharedRequestId ? { request_id: sharedRequestId } : {}),
      deliveries,
      ...(input.summaryDerived ? { summary_derived: true } : {}),
    })
  }
  return jsonResult({
    sent: true,
    id: results[0]?.id ?? null,
    ids: results.map((result) => result.id),
    ...(sharedRequestId ? { request_id: sharedRequestId } : {}),
    ...(allDeduplicated ? { deduplicated: true } : {}),
    ...(replyReport.tracker ? { tracker: replyReport.tracker } : {}),
    ...replyReport.replyCloseFailed,
    deliveries,
    summary: input.summary,
    ...(input.summaryDerived ? { summary_derived: true } : {}),
    ...truncationReport(input.truncation),
    ...(refused.length === 0
      ? {}
      : {
          partial: true,
          not_delivered: refused.map((entry) => ({
            recipient: entry.recipient,
            reason: entry.message,
            ...(entry.detail ? { detail: entry.detail } : {}),
          })),
        }),
    ...(warning ? { warning } : {}),
  })
}

type OwnerTransportProjector = ReturnType<typeof ownerTransportObservationProjector<false>>

function resolveDirectDelivery(
  recipient: string,
  transport: ReturnType<typeof ownerTransportObservationProjector<true>>,
  resolver: DirectDeliveryResolver | undefined,
  answerPromising: boolean,
  explicitDelivery: Delivery | undefined,
): DirectDeliveryResolution {
  const directMailboxResolution = {
    status: "accepted",
    state: transport.liveTransportNames.has(recipient) ? "online" : "offline",
  } as const
  const policyResolution = resolver?.({ recipient, answerableNames: transport.liveTransportNames })
  const resolution =
    policyResolution?.status === "refused"
      ? policyResolution
      : explicitDelivery === "pull"
        ? directMailboxResolution
        : (policyResolution ?? directMailboxResolution)
  if (!answerPromising || resolution.status !== "accepted") return resolution
  // 24581: reachable-and-deaf final owners must fail loudly. Untracked notify
  // still delivers — that is what a relay is for. Names with no sessions row
  // are not this rule; they keep the existing unresolved/offline path.
  const resolvedOwner = resolution.state === "bounced" ? resolution.to : recipient
  if (transport.mailboxDeafNames.has(resolvedOwner)) {
    const snapshot = transport.observe(resolvedOwner).owner_transport_observed_at
    const reason = transport.mailboxDeafReasons.get(resolvedOwner) ?? "self-mailbox-authority-missing"
    const lastSeen = transport.lastSeenMin(resolvedOwner)
    const seen = lastSeen !== null ? `last seen ${lastSeen} mins ago` : "last seen: unknown"
    // 24576 AC2: a connected seat is online; what it lacks is the authority to read its own mailbox, so say that.
    // A bounced request keeps "not online": the addressed recipient itself has no live transport.
    const connectedOwner = resolution.state !== "bounced" && transport.liveTransportNames.has(resolvedOwner)
    // #30968 ruling 4: a participant whose grant's last verdict was not active is refused under that reason,
    // connected or not; the journal keeps everything already sent to it and no ball opens.
    const participantGrant = reason.startsWith("participant-grant-")
    if (participantGrant) {
      return {
        status: "unresolved",
        reason: `failed to deliver to ${recipient} - mailbox unreadable (${reason}; ${seen})`,
        detail:
          `resolved owner ${JSON.stringify(resolvedOwner)} for recipient ${JSON.stringify(recipient)} ` +
          `at admission snapshot ${snapshot}: its mailbox_read_capability.state is unavailable (${reason}): ` +
          "the participant's grant did not verify at its last protected call, so a tracked ball promising an " +
          "answer is refused and opens no ball; messages already sent to it stay in the journal. A participant " +
          "answers again once `hab participant mint` issues it a live token and it calls under that token (30968).",
      }
    }
    const shortReason = connectedOwner
      ? `mailbox unreadable (connected, no identity token; ${seen})`
      : `not online (${seen})`
    const longDetail =
      `resolved owner ${JSON.stringify(resolvedOwner)} for recipient ${JSON.stringify(recipient)} ` +
      `at admission snapshot ${snapshot}${connectedOwner ? " is connected, but its" : ":"} ` +
      `mailbox_read_capability.state is unavailable (${reason}); a tracked ball promises an answer ` +
      `this mailbox cannot read. A session reads its own mailbox only under a verified ${HAB_ID_TOKEN_ENV}, so ` +
      `before retrying an answer-required request give ${JSON.stringify(resolvedOwner)} one: a Hab seat inherits it ` +
      "when Hab launches it (`hab up <seat>`); a session Hab did not launch (an outside agent, another machine) joins " +
      'as a participant: declare it under `participants` in the habitat file as `"@ext/<slug>": { note: "<who>" }`, ' +
      "run `hab participant mint @ext/<slug>`, and start it with HAB_ID_TOKEN_FILE naming the token file that mint " +
      "prints (24576, 30968). Use untracked notify only for a relay notification that needs no answer (24581)."
    return {
      status: "unresolved",
      reason: `failed to deliver to ${recipient} - ${shortReason}`,
      detail: longDetail,
    }
  }
  if (resolution.state === "online" && transport.liveTransportNames.has(recipient)) return resolution
  if (resolution.state === "bounced" && transport.liveTransportNames.has(resolution.to)) return resolution
  if (resolution.state === "offline" && transport.mailboxRecipientNames.has(recipient)) return resolution

  const original = transport.observe(recipient)
  const snapshot = original.owner_transport_observed_at
  if (resolution.state === "bounced") {
    const fallback = transport.observe(resolution.to)
    const longDetail =
      `at admission snapshot ${snapshot}, no connected, PID-live transport was observed for ` +
      `${JSON.stringify(recipient)}; configured fallback ${JSON.stringify(resolution.to)} also had ` +
      `no connected, PID-live transport (${fallback.owner_transport_reason}); start or resume ${recipient}, ` +
      "address a declared live holder, or retry later"
    return {
      status: "unresolved",
      reason: `failed to deliver to ${recipient} - not online (no connected transport)`,
      detail: longDetail,
    }
  }
  // A name no session ever held is usually a typo of a live one (25807 row 1): name it. A known seat that is only
  // offline keeps the plain refusal, so its author is never steered to a different seat.
  if (original.owner_transport_reason === "no-session-record") {
    const nearest = nearestLiveName(
      recipient,
      [...transport.liveTransportNames].filter((name) => !transport.mailboxDeafNames.has(name)),
    )
    return {
      status: "unresolved",
      reason:
        `failed to deliver to ${recipient} - no seat is named ${recipient}` +
        (nearest === undefined ? "" : `; did you mean ${nearest}?`),
      detail:
        `at admission snapshot ${snapshot}, no session ever held ${JSON.stringify(recipient)} ` +
        `(no-session-record); ` +
        (nearest === undefined
          ? "address a name the team lists, or retry later"
          : `address ${JSON.stringify(nearest)}, the nearest live seat, or retry later`),
    }
  }
  return {
    status: "unresolved",
    reason: `failed to deliver to ${recipient} - not online (no connected transport)`,
    detail:
      `at admission snapshot ${snapshot}, no connected, PID-live transport was observed for ` +
      `${JSON.stringify(recipient)} (${original.owner_transport_reason}); start or resume ${recipient}, ` +
      "address a declared live holder, or retry later",
  }
}

function trackedDeliveryFailure(
  ctx: TribeContext,
  input: {
    recipients: readonly string[]
    reason: string
    detail?: string
    observedAt: number
    args: ToolArgs
    requestId: string | null
  },
): ToolResult {
  const deliveryFailureId = logEvent(
    ctx,
    "message.delivery-failed",
    input.args.bead as string | undefined,
    {
      schema_version: 1,
      recipients: input.recipients,
      reason: input.reason,
      detail: input.detail ?? input.reason,
      observed_at: input.observedAt,
      ...(input.requestId === null ? {} : { request_id: input.requestId }),
    },
    { sender: ctx.getName(), ref: input.args.ref as string | undefined, ts: input.observedAt },
  )
  const cleanReason = input.reason.replace(/^tribe\.send:\s*/u, "")
  return jsonResult({
    error: `tribe.send: ${cleanReason}`,
    ...(input.detail ? { detail: input.detail } : {}),
    delivery_failure_id: deliveryFailureId,
    observed_at: new Date(input.observedAt).toISOString(),
  })
}

interface DirectRecipientRefusal {
  readonly recipient: string
  readonly message: string
  readonly detail?: string
}

function resolveDirectRecipients(
  recipients: readonly string[],
  resolve: (recipient: string) => DirectDeliveryResolution,
): { resolved: ResolvedDirectRecipient[]; refused: DirectRecipientRefusal[]; misaddressed?: DirectRecipientRefusal } {
  const resolved: ResolvedDirectRecipient[] = []
  const refused: DirectRecipientRefusal[] = []
  for (const recipient of recipients) {
    const resolution = resolve(recipient)
    if (resolution.status !== "accepted") {
      const shortReason = resolution.reason.startsWith("failed to deliver to")
        ? resolution.reason
        : `failed to deliver to ${recipient} - ${resolution.reason}`
      const refusal = { recipient, message: `tribe.send: ${shortReason}`, detail: resolution.detail }
      if (resolution.status !== "unresolved") return { resolved: [], refused: [], misaddressed: refusal }
      refused.push(refusal)
      continue
    }
    resolved.push({ recipient, resolution })
  }
  return { resolved, refused }
}

function persistDeadLetter(
  ctx: TribeContext,
  resolution: AcceptedDirectDeliveryResolution,
  content: string,
  args: ToolArgs,
  classification: Classification,
  requestId: string | null,
): void {
  if (resolution.state !== "bounced") return
  // The dead-letter is its own row: the send's client message id names the original mail, and reusing it would make
  // the daemon dedupe this row away (34683).
  const { messageId: _originalMessageId, ...deadLetterClassification } = classification
  sendMessage(
    ctx,
    resolution.to,
    content,
    "dead-letter",
    args.bead as string | undefined,
    args.ref as string | undefined,
    "direct",
    {
      ...deadLetterClassification,
      attentionRequired: true,
      ...(requestId ? { correlationRequest: requestId } : {}),
    },
  )
}

/**
 * The sender's per-recipient report. Routing chose the mailbox from the live
 * transport; the reported state reads the owner's answer capability (24664) and,
 * for a connected pull seat (`connected-no-consumer`), whether its last
 * attention read is within `CONNECTED_PULL_READ_CEILING_MS` (26523, @cto
 * 55a8b9fc). Every mailbox row carries the reason and the read age, so a sender
 * can tell a seat that reads at its next tick from an unreachable or stale one.
 * A broadcast names no mailbox.
 */
function deliveryReport(
  rows: readonly ResolvedDirectRecipient[],
  transport: OwnerTransportProjector,
): Array<
  | {
      state: "bounced"
      original_target: string
      recipient: string
      reason: string
    }
  | {
      state: "online" | "offline" | "parked"
      recipient: string
      reason?: OwnerTransportReason
      last_mailbox_read_age_ms?: number | null
      last_send_age_ms?: number | null
    }
> {
  return rows.map(({ recipient, resolution }) => {
    if (resolution.state === "bounced") {
      return {
        state: resolution.state,
        original_target: recipient,
        recipient: resolution.to,
        reason: resolution.reason,
      }
    }
    if (recipient === "*") return { state: resolution.state, recipient }
    const owner = transport.observe(recipient)
    const readAge = owner.owner_last_mailbox_read_age_ms
    const activePullReader =
      owner.owner_transport_live === true &&
      owner.owner_transport_reason === "connected-no-consumer" &&
      readAge !== null &&
      readAge <= CONNECTED_PULL_READ_CEILING_MS
    return {
      state:
        resolution.state === "online" && ownerCannotAnswer(owner) && !activePullReader ? "offline" : resolution.state,
      recipient,
      reason: owner.owner_transport_reason,
      last_mailbox_read_age_ms: readAge,
      last_send_age_ms: owner.owner_last_send_age_ms,
    }
  })
}

function derivedSummaryWarning(): string {
  return "no `summary` provided — derived a one-liner from the message; pass an authored `summary` for the channel one-liner."
}

function maybeDerivedSummaryWarning(summaryDerived: boolean): string | undefined {
  return summaryDerived ? derivedSummaryWarning() : undefined
}

/**
 * @ag/tribe/22497 — report the cap on every send result, both ways.
 *
 * `truncated` is emitted unconditionally (never only when true): an absent
 * flag aliases "not truncated" with "this daemon predates the field", so a
 * sender could not tell an intact message from an unknown one. An explicit
 * `false` is the affirmative statement that nothing was dropped.
 */
function truncationReport(truncation: SanitizedMessage): { truncated: boolean; original_length: number } {
  return { truncated: truncation.truncated, original_length: truncation.originalLength }
}

/**
 * The human/LLM-readable half of the same fact. The structured flag alone is
 * easy to skip past; a sender that only reads `warning` still learns the tail
 * of its message never arrived.
 */
function maybeTruncationWarning(truncation: SanitizedMessage): string | undefined {
  if (!truncation.truncated) return undefined
  const dropped = truncation.originalLength - MESSAGE_MAX_LENGTH
  return `message truncated to ${MESSAGE_MAX_LENGTH} chars — ${dropped} of ${truncation.originalLength} were dropped and the recipient did NOT receive them; resend the remainder or link the full text.`
}

/** One age style for the delivery note: "45s" under a minute, then "58m", then "2h10m". */
function formatNoteAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const rest = minutes % 60
  return `${Math.floor(minutes / 60)}h${rest === 0 ? "" : `${rest}m`}`
}

/**
 * 24526, 26522 (@cto 8a135bdb), 26523: one short clause per named recipient that this send will not wake, on one line,
 * read from the existing admission snapshot and classifier verdict. The CLI finds the note by its "delivery note — "
 * prefix. An untracked notify or status names who is queued without a wakeup or unreachable, then one trailer; a
 * tracked request, query or assign names a connected pull seat whose last read is past the delivery report's
 * `CONNECTED_PULL_READ_CEILING_MS`.
 */
function maybeDeliveryNote(
  msgType: string,
  sender: string,
  recipients: readonly { name: string; attentionRequired: boolean }[],
  willTrack: boolean,
  transport: OwnerTransportProjector,
): string | undefined {
  const untracked = !willTrack && (msgType === "notify" || msgType === "status")
  const tracked = willTrack && AUTO_TRACK_TYPES_SET.has(msgType)
  if (!untracked && !tracked) return undefined
  const clauses: string[] = []
  for (const { name, attentionRequired } of recipients) {
    if (name === "*" || name === sender) continue
    const observation = transport.observe(name)
    const age = observation.owner_last_mailbox_read_age_ms
    if (
      observation.owner_transport_reason === "connected-pid-live-transport" ||
      observation.owner_transport_reason === "connected-no-consumer"
    ) {
      if (tracked) {
        if (
          observation.owner_transport_live === true &&
          observation.owner_transport_reason === "connected-no-consumer" &&
          age !== null &&
          age > CONNECTED_PULL_READ_CEILING_MS
        ) {
          const sentAge = observation.owner_last_send_age_ms
          clauses.push(
            `${name}: not reading (last read ${formatNoteAge(age)} ago${sentAge === null ? "" : `, last sent ${formatNoteAge(sentAge)} ago`}); read its pane`,
          )
        }
        continue
      }
      if (attentionRequired || !isExplicitTribePersonaName(sender) || !isExplicitTribePersonaName(name)) continue
      const { consumers, filterMode } = transport.deliveryTarget(name)
      if (!consumers.includes("push-client")) {
        clauses.push(
          consumers.includes("inbox-wait")
            ? `${name}: queued (inbox-wait wakes on actionable/correlated mail, not untracked ${msgType})`
            : `${name}: queued, no wakeup (no push client)`,
        )
      } else if (filterMode === "focus") clauses.push(`${name}: queued, no wakeup (focus mode)`)
      continue
    }
    if (observation.owner_transport_reason === "no-session-record") {
      clauses.push(`${name}: unreachable (no session)`)
      continue
    }
    const why = transport.mailboxDeafNames.has(name)
      ? "mailbox unreadable"
      : observation.owner_transport_state === "unknown"
        ? "unobserved"
        : "offline"
    clauses.push(`${name}: unreachable (${why}${age === null ? "" : `, last read ${formatNoteAge(age)} ago`})`)
  }
  if (clauses.length === 0) return undefined
  return "delivery note — " + clauses.join("; ") + (untracked ? ". Need an answer? Send type=request." : "")
}

function maybeProgressReplyNote(
  ctx: TribeContext,
  owner: string,
  type: string,
  reply: string | null,
  ref?: string,
): string | undefined {
  if (reply === null || type === "response" || type === "verdict") return undefined
  const tail = ref === undefined ? "" : `; reply ${reply} was not recorded; ref ${ref} kept`
  // @ag/tribe/29512: "it stays open" is a claim about the tracker, so it is made only
  // when an open ball of this owner backs it. A reply id with no open ball settles
  // nothing, and telling its sender it stays open sends them to settle a
  // non-existent obligation: name what the tracker holds instead.
  const open = ctx.stmts.selectPendingForReplyRecipient.get({
    $reply_id: reply,
    $recipient: owner,
  }) as { request_id: string } | null
  if (open !== null) {
    return (
      `${type} leaves ball ${reply} open; to settle it: tribe taking ${reply} (or --type response --reply ${reply})` +
      tail
    )
  }
  const cause = pendingCloseCause(ctx, reply, owner)
  if (cause.kind === "never-tracked") {
    return (
      `${type} settles nothing: no ball was ever opened for it to ${owner} ` +
      `(check the id against tribe pending --owner ${owner})${tail}`
    )
  }
  return `${type} settles nothing: ${formatPendingCloseCause(cause, reply, owner)}${tail}`
}

function refNamesOwnOpenBallRefusal(
  ctx: TribeContext,
  owner: string,
  type: string,
  recipients: string | readonly string[],
  ref?: string,
): string | null {
  if (typeof ref !== "string" || ref.length === 0) return null
  let open = ctx.stmts.selectPendingForReplyRecipient.get({
    $reply_id: ref,
    $recipient: owner,
  }) as { request_id: string; request_kind: "request" | "incident" | "solicitation" } | null
  if (open === null && ref.length >= 8) {
    const prefixMatches = ctx.stmts.selectOpenBallIdsByPrefix.all({
      $name: owner,
      $prefix: ref,
    }) as Array<{ request_id: string }>
    const only = prefixMatches.length === 1 ? prefixMatches[0] : undefined
    if (only !== undefined) {
      open = ctx.stmts.selectPendingForReplyRecipient.get({
        $reply_id: only.request_id,
        $recipient: owner,
      }) as { request_id: string; request_kind: "request" | "incident" | "solicitation" } | null
    }
  }
  if (open === null || open.request_kind === "incident") return null
  const requester = pendingBallsForOwner(ctx, owner, Date.now()).find(
    (ball) => ball.request_id === open.request_id,
  )?.sender
  const addressed = typeof recipients === "string" ? [recipients] : recipients
  if (requester === undefined || !addressed.includes(requester)) return null
  return (
    `tribe.send: --ref ${ref} names your open ball ${open.request_id}, and --ref never settles a ball; nothing was sent. ` +
    `To answer and settle it: --type ${type} --reply ${open.request_id}. ` +
    `For a progress update that leaves it open: --type status --ref ${open.request_id}`
  )
}

type Tracker = {
  request_id: string
  closed: number
  /** Present only when `closed === 0` — the exact journal-backed reason,
   *  added by `withCloseCause` below. Never set by `sendMessage` itself. */
  cause?: string
  cause_fact?: PendingCloseCause
  nothing_owed?: true
}

function aggregateReplyTracker(results: readonly { tracker?: Tracker }[], replyId: string | null): Tracker | undefined {
  if (replyId === null) return undefined
  const trackers = results.flatMap((item) => (item.tracker ? [item.tracker] : []))
  return {
    request_id: trackers.find((item) => item.closed > 0)?.request_id ?? trackers[0]?.request_id ?? replyId,
    closed: trackers.reduce((total, item) => total + item.closed, 0),
  }
}

/**
 * A `closed: 0` tracker names its cause (@ag/tribe/an-advertised-ball-owner-
 * disappears-before-it-can-settle) — `sendMessage`'s own return stays the
 * plain `{ request_id, closed }` the unit-level `sendMessage` tests pin;
 * this is the JSON-response half only, applied once per send handler right
 * before the tracker is reported.
 */
function withCloseCause(ctx: TribeContext, owner: string, tracker: Tracker | undefined): Tracker | undefined {
  if (tracker === undefined || tracker.closed !== 0) return tracker
  const cause_fact = pendingCloseCause(ctx, tracker.request_id, owner)
  return { ...tracker, cause: formatPendingCloseCause(cause_fact, tracker.request_id, owner), cause_fact }
}

function combineWarnings(...warnings: Array<string | undefined>): string | undefined {
  const present = warnings.filter((warning): warning is string => warning !== undefined)
  return present.length > 0 ? present.join(" ") : undefined
}

type PendingBallRow = {
  request_id: string
  recipient: string
  sender: string
  opened_at: number
  expires_at: number | null
  message_id: string
  fanout: "first" | "all"
  request_kind: "request" | "incident" | "solicitation"
  summary: string | null
  content?: string | null
  /** #41313: the sending page's alarm identity as stored (JSON), on the pending-with-content reads only. */
  alarm?: string | null
}

type PendingBall = {
  request_id: string
  recipient: string
  sender: string
  opened_at: string
  expires_at: string | null
  age_ms: number
  message_id: string
  fanout: "first" | "all"
  /** Persisted ownership class. Missing only on historical journal outcomes
   *  written before the discriminator existed. */
  request_kind?: "request" | "incident" | "solicitation"
  summary: string | null
  status: "active" | "expired" | "unanswered"
  /** Full question body, joined from the messages table on the pending
   * surfaces (22844). `null` means the store no longer holds the body — the
   * row stays listed, explicitly distinguishable from a readable one. Absent
   * on the attention preview, which stays summary-sized. */
  content?: string | null
}

type PendingBallWithOwnerTransport = PendingBall & OwnerTransportObservation

type PendingSettlementConflictEntry = { settlement: BallSettlementReason; settled_at: string; settled_by: string }

function pendingSettlementConflict(facts: readonly BallSettlementFact[]): PendingSettlementConflictEntry[] {
  return settlementConflictEntries(facts).map((entry) => ({
    ...entry,
    settled_at: new Date(entry.settled_at).toISOString(),
  }))
}

/** The one line a pending answer carries when any of its rows is conflicted:
 * the ball ids and their facts, so a reader never mistakes the latest
 * settlement for the whole story. */
function settlementConflictWarning(rows: readonly PendingOutcomeBall[]): string | undefined {
  const conflicted = rows.flatMap((row) =>
    row.settlement_conflict === undefined ? [] : [{ request_id: row.request_id, facts: row.settlement_conflict }],
  )
  if (conflicted.length === 0) return undefined
  const detail = conflicted.map((row) => `${row.request_id} (${describeSettlementConflict(row.facts)})`).join("; ")
  return (
    `${conflicted.length} ball(s) carry settlement facts that disagree; each row's settlement is the latest ` +
    `and settlement_conflict holds every fact: ${detail}`
  )
}

type PendingOutcomeBall = PendingBall & {
  status: "expired" | "unanswered"
  settlement: BallSettlementReason | null
  settled_at: string | null
  settled_by?: string | null
  by_another_owner?: true
  /** Older generations of the same (request_id, recipient) collapsed behind
   * this row — the incident rail re-sends one condition under fresh message
   * ids, and each generation's deadline fact would otherwise render as its
   * own obligation. History is disclosed here, never multiplied. */
  superseded_count?: number
  /** Every settlement fact this ball carries when they DISAGREE (25654), in
   * settled_at order; `settlement` above is the latest. Absent on a ball
   * with one consistent story. */
  settlement_conflict?: PendingSettlementConflictEntry[]
  /** Which store stands behind the row: "live" = a pending_request row still
   * exists (declared deadline passed, still open — genuinely owed, and
   * closable); "journal" = reconstructed from journal facts alone (history:
   * settled later, or an unsettled ghost no close can reach). The legacy
   * status labels encode the same split under misleading names ("expired" =
   * live, "unanswered" = journal). */
  backing: "live" | "journal"
}

/** #41313: `alarm` is present only on a ball whose opening message carried one. */
type PendingBallWithContent = PendingBall & { content: string | null; alarm?: MessageAlarm }

type PendingReplyFactRow = {
  sender: string
  reply: string
}

type PendingBallSummary = {
  total: number
  /** Measured for owned attention. An outbound summary has neither count. */
  owed_count?: number
  acknowledged_incident_count?: number
  oldest_age_ms: number
  truncated: boolean
  /** The LATEST due time (epoch ms) among owned balls overdue at projection
   * time, over the FULL set before the 10-row preview cap, or null when none
   * (wake removal 1). ONE number, not the id list: this summary rides every
   * model-facing fetch, so a seat owning dozens of overdue balls must not pay a
   * UUID per turn. A monotone watermark — the adapter re-surfaces the open-ball
   * reminder when it rises, and the bounded `pending_balls` preview alone cannot
   * carry a due transition for a ball outside it. */
  newest_overdue_due_at?: number | null
  withheld?: {
    total: number
    by_kind: {
      request: number
      incident: number
    }
  }
}

const ATTENTION_PENDING_BALL_LIMIT = 10
/** Preview slots incidents may not take while non-incident balls wait (23188, F22 @cto 48c36541). */
const ATTENTION_PENDING_BALL_RESERVED_FOR_REQUESTS = 5

/** Examples named in a bounded diagnostic (a pending close-miss, or 27425's abbreviated fetch ids); the count carries the rest. */
const MISS_WARNING_EXAMPLES = 5

/** Ids one `tribe.pending` close batch may carry. See the batch branch. */
const PENDING_CLOSE_BATCH_MAX = 100

/**
 * What a partly-successful batch close actually did.
 *
 * Deliberately NOT the single-id miss template: that text hardcodes
 * "closed 0 rows" and takes a request id, so a batch could only feed it a
 * count, and a drain that worked reported itself as a total failure. This
 * states the real total first, then names the ids that matched nothing —
 * bounded, because a stale drain can miss on many ids at once and the per-id
 * `reason` rows in the response already carry the full detail.
 */
function pendingCloseBatchWarning(
  owner: string,
  submitted: number,
  closed: number,
  results: ReadonlyArray<{ request_id: string; closed: number }>,
): string {
  const missed = results.filter((row) => row.closed === 0).map((row) => row.request_id)
  const shown = missed.slice(0, MISS_WARNING_EXAMPLES)
  const elided = missed.length - shown.length
  const more = elided > 0 ? `, and ${elided} more` : ""
  const noun = missed.length === 1 ? "id" : "ids"
  return (
    `closed ${closed} of ${submitted} for ${owner}; ` +
    `${missed.length} ${noun} matched no open ball: ${shown.join(", ")}${more} ` +
    `(per-id detail in results)`
  )
}

export type AttentionProjection = {
  /** 21757 — present when retention archived unread direct actionables of
   *  this owner while it was dormant: how many, and the newest timestamp
   *  among them. Cleared by the owner's next canonical read. Rows stay
   *  fetchable by id or history (`ids:` / `with:` union the archive). */
  pruned?: { count: number; before: string; recorded_at: string }
  /** 29327 - present only when the batch's closed-ball lookup could not decide
   *  every row (`unavailable`: no tracker read, so no row may be read as owed;
   *  `partial`: every obligation decided, but a settler name is missing). The
   *  common path omits it. */
  settlement_lookup?: { status: "unavailable" | "partial"; budget: number; detail: string }
  actionable_unread: FetchEvent[]
  pending_balls: PendingBall[]
  pending_balls_summary: PendingBallSummary
  /** Requests this persona sent whose original recipient has no live transport,
   *  or whose liveness was not measured (`owner_transport_live: null`,
   *  `owner_transport_state: "unknown"`) because no transport source was wired;
   *  never owed by this persona. */
  sent_offline_balls?: PendingBallWithOwnerTransport[]
  sent_offline_balls_summary?: PendingBallSummary
}

function pendingBall(row: PendingBallRow, now: number): PendingBall {
  const expired = row.expires_at !== null && row.expires_at <= now
  return {
    request_id: row.request_id,
    recipient: row.recipient,
    sender: row.sender,
    opened_at: new Date(row.opened_at).toISOString(),
    expires_at: row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
    age_ms: now - row.opened_at,
    message_id: row.message_id,
    fanout: row.fanout,
    request_kind: row.request_kind,
    summary: row.summary,
    status: expired ? "expired" : "active",
  }
}

/**
 * 31092 (@cto 618f9d5a): the one owed predicate - owed while untaken, past its deadline, or taken without an end.
 * A take names an end, so a ball with no due (an assign, or an incident no receipt has quieted) is owed whatever
 * receipts it has. Otherwise a request is taken by a TAKING receipt after its message (`requestTaken`, from the
 * strict receipt match); an incident repoints its message on every assertion, so its taking is the quiet-until a
 * receipt set, the due its upsert keeps. inbox-status, pending and health serve this; the Stop hook and skills read
 * it and never recompute it.
 */
function ballOwed(ball: PendingBall, requestTaken: boolean): boolean {
  if (ball.status === "expired" || ball.expires_at === null) return true
  return ball.request_kind === "request" && !requestTaken
}

function pendingBallWithContent(row: PendingBallRow, now: number): PendingBallWithContent {
  const ball = { ...pendingBall(row, now), content: row.content ?? null }
  if (row.alarm === undefined || row.alarm === null) return ball
  return { ...ball, alarm: storedMessageAlarm(row.alarm, row.request_id) }
}

function pendingOutcomeBall(
  fact: BallFactEvidence,
  now: number,
  settlement: BallSettlementReason | null,
  settledAt: number | null,
  settledBy: string | null,
  conflict?: readonly BallSettlementFact[],
): PendingOutcomeBall {
  return {
    request_id: fact.request_id,
    recipient: fact.recipient,
    sender: fact.sender,
    opened_at: new Date(fact.opened_at).toISOString(),
    expires_at: fact.expires_at === null ? null : new Date(fact.expires_at).toISOString(),
    age_ms: now - fact.opened_at,
    message_id: fact.message_id,
    fanout: fact.fanout,
    summary: fact.summary,
    status: "unanswered",
    settlement,
    settled_at: settledAt === null ? null : new Date(settledAt).toISOString(),
    ...(settledBy === null ? {} : { settled_by: settledBy }),
    ...(settledBy !== null && settledBy !== fact.recipient ? { by_another_owner: true as const } : {}),
    backing: "journal",
    ...(conflict === undefined ? {} : { settlement_conflict: pendingSettlementConflict(conflict) }),
  }
}

function pendingBallsForOwner(ctx: TribeContext, owner: string, now: number): PendingBall[] {
  const rows = ctx.stmts.selectPendingForRecipient.all({ $recipient: owner }) as PendingBallRow[]
  // #34150: solicitation rows are attention, never an owed ball.
  return sortPendingBalls(rows.filter((row) => row.request_kind !== "solicitation").map((row) => pendingBall(row, now)))
}

function untakenPendingRequestIds(ctx: TribeContext, owner: string): ReadonlySet<string> {
  const rows = ctx.stmts.selectUntakenPendingForRecipient.all({ $recipient: owner }) as Array<{
    request_id: string
  }>
  return new Set(rows.map((row) => row.request_id))
}

function pendingBallsForOwnerWithContent(ctx: TribeContext, owner: string, now: number): PendingBallWithContent[] {
  const rows = ctx.stmts.selectPendingForRecipientWithContent.all({ $recipient: owner }) as PendingBallRow[]
  return sortPendingBalls(
    rows.filter((row) => row.request_kind !== "solicitation").map((row) => pendingBallWithContent(row, now)),
  )
}

/**
 * A ball must never outlive its question (22844): the tracker's retention is
 * unbounded while every log read is a window, so the pending surfaces join
 * the body back in by message id. `content: null` marks a body the store no
 * longer holds — the obligation stays listed, explicitly flagged, never
 * indistinguishable from a readable one.
 */
function withQuestionBodies<T extends { message_id: string }>(
  ctx: TribeContext,
  balls: T[],
): (T & { content: string | null })[] {
  const bodies = new Map<string, string | null>()
  return balls.map((ball) => {
    let content = bodies.get(ball.message_id)
    if (content === undefined) {
      const row = ctx.stmts.selectMessageContentById.get({ $id: ball.message_id }) as { content: string } | null
      content = row?.content ?? null
      bodies.set(ball.message_id, content)
    }
    return { ...ball, content }
  })
}

/** The transport observation a pending row carries, built once per read. */
function ownerTransportProjection(ctx: TribeContext, opts: HandlerOpts, now: number) {
  return (rows: readonly PendingBall[]): PendingBallWithOwnerTransport[] => {
    if (rows.length === 0) return []
    const transport = ownerTransportObservationProjector(ctx, opts, now, false)
    return rows.map((row) => ({ ...row, ...transport.observe(row.recipient) }))
  }
}

/**
 * 34169 (@cto 4203a1ab): the expired-history fold. Its only wired shape is the
 * bounded `owed` one — the unbounded read is refused at the handler because the
 * fold holds the shared daemon for its full duration. The journal semantics this
 * returns (generation collapse, settlement conflicts, non-reply reasons) are
 * still live for every owed row, so the tests that pin them call this directly
 * rather than the refused RPC shape. A bounded history read (one owner plus a
 * time window) would be a new ask; nothing here is cached or counted.
 */
export function pendingExpiredRead(
  ctx: TribeContext,
  opts: HandlerOpts,
  query: { all?: boolean; owner?: string; owed?: boolean; staleMs?: number | null; now?: number } = {},
): ReturnType<typeof jsonResult> {
  const all = query.all === true
  const owed = query.owed === true
  const owner = query.owner ?? ctx.getName()
  const staleMs = query.staleMs ?? null
  const now = query.now ?? Date.now()
  const withOwnerTransport = ownerTransportProjection(ctx, opts, now)
  if (all) {
    const rows = withQuestionBodies(
      ctx,
      expiredPendingBalls(ctx, now, owed).filter(
        (row) => (!owed || row.backing === "live") && (staleMs === null || row.age_ms >= staleMs),
      ),
    )
    const pending: PendingBallWithOwnerTransport[] = withOwnerTransport(rows)
    const owners = pendingOwnerGroups(pending)
    const warning = settlementConflictWarning(rows as PendingOutcomeBall[])
    return jsonResult({
      all: true,
      expired: true,
      ...(owed ? { owed: true } : {}),
      scope: "all",
      pending,
      owners,
      owner_count: owners.length,
      oldest_age_ms: pending.reduce((oldest, row) => Math.max(oldest, row.age_ms), 0),
      count: pending.length,
      ...(warning ? { warning } : {}),
    })
  }
  const rows = withQuestionBodies(
    ctx,
    expiredPendingBalls(ctx, now, owed, owner).filter(
      (row) =>
        row.recipient === owner && (!owed || row.backing === "live") && (staleMs === null || row.age_ms >= staleMs),
    ),
  )
  const pending: PendingBallWithOwnerTransport[] = withOwnerTransport(rows)
  const warning = settlementConflictWarning(rows as PendingOutcomeBall[])
  return jsonResult({
    owner,
    expired: true,
    ...(owed ? { owed: true } : {}),
    pending,
    count: pending.length,
    ...(warning ? { warning } : {}),
  })
}

const pendingFactKey = ballFactKey

function indexPendingReplies(replies: readonly PendingReplyFactRow[]): Map<string, Set<string>> {
  const respondersByRef = new Map<string, Set<string>>()
  for (const reply of replies) {
    const responders = respondersByRef.get(reply.reply) ?? new Set<string>()
    responders.add(reply.sender)
    respondersByRef.set(reply.reply, responders)
  }
  return respondersByRef
}

function pendingFactWasAnswered(
  fact: Pick<BallFactEvidence, "request_id" | "recipient" | "message_id" | "fanout">,
  respondersByRef: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const requestResponders = respondersByRef.get(fact.request_id)
  const messageResponders = respondersByRef.get(fact.message_id)
  if (fact.fanout === "first") return (requestResponders?.size ?? 0) > 0 || (messageResponders?.size ?? 0) > 0
  return requestResponders?.has(fact.recipient) === true || messageResponders?.has(fact.recipient) === true
}

/** Read-authoritative fold. Live deadline passage comes from pending_request,
 * replies come from durable messages, and non-reply terminal reasons come from
 * journal facts. The journal's ball.expired row is only an observation echo;
 * it is never misreported as a terminal settlement. */
function expiredPendingBalls(ctx: TribeContext, now: number, owed = false, owner?: string): PendingOutcomeBall[] {
  const live = allPendingBalls(ctx, now).filter(
    (ball): ball is PendingBall & { status: "expired" } => ball.status === "expired",
  )
  // History can enrich a live generation's age and conflicts, but cannot
  // create a live obligation. Apply only owner scope here, never stale age.
  const scope = owed ? live.filter((ball) => owner === undefined || ball.recipient === owner) : undefined
  if (scope?.length === 0) return []
  // 33650 (@cto 5c8dd3b9): the owed view shows only live rows, and a live
  // row's collapse reads only facts with its own (request_id, recipient)
  // identity: settlement conflicts key on (request_id, recipient, message_id),
  // the generation collapse on (request_id, recipient), and answered-ness on
  // replies to the fact's request id or message id. So the owed read seeks
  // every generation, both tiers, by PAYLOAD request_id — never `ref`, which
  // a legacy fact can set to a third id (34154 measured why a ref scope is
  // wrong) — then replies to those request ids and every generation's message
  // id. A fact with no usable request_id is unassignable, not unrelated: the
  // probe replays one through the shared parser, which throws as the whole
  // fold would. The non-owed form keeps the whole-journal fold.
  if (scope !== undefined) {
    const unassignable = ctx.stmts.selectUnassignableBallOutcomeFact.get() as BallOutcomeFactRow | null
    if (unassignable) {
      parseBallOutcomeFact(unassignable)
      throw new Error(`ball outcome fact ${unassignable.id} has no usable request_id yet passed the replay parser`)
    }
  }
  const rows = (
    scope === undefined
      ? ctx.stmts.selectPendingOutcomeFactsByType.all()
      : ctx.stmts.selectPendingOutcomeFactsForRequestIds.all({
          $request_ids: JSON.stringify([...new Set(scope.map((ball) => ball.request_id))]),
        })
  ) as BallOutcomeFactRow[]
  const scopeIdentities = scope === undefined ? undefined : new Set(scope.map(obligationIdentity))
  const facts = rows
    .map(parseBallOutcomeFact)
    .filter((fact) => scopeIdentities === undefined || scopeIdentities.has(obligationIdentity(fact)))
  const replies = (
    scope === undefined
      ? ctx.stmts.selectPendingReplyFacts.all()
      : ctx.stmts.selectPendingReplyFactsForIds.all({
          $reply_ids: JSON.stringify([...new Set(facts.flatMap((fact) => [fact.request_id, fact.message_id]))]),
        })
  ) as PendingReplyFactRow[]
  const respondersByRef = indexPendingReplies(replies)
  // Two facts that disagree on one key are REPORTED on that ball (25654),
  // never thrown: a throw here answered exit 2 to every owner's expired view.
  // A conflicted ball is always listed, even when its latest fact is
  // "answered" — the answered skips below exist to hide settled history, and
  // a ball whose history contradicts itself is exactly what must show.
  const { latest: settlements, conflicts } = foldSettlementFacts(
    facts.filter((fact): fact is BallSettlementFact => fact.kind === "settled"),
  )

  const liveKeys = new Set(live.map(pendingFactKey))
  // A live pending_request row is the ownership authority. A malformed or
  // wrong-owner reply may be durably recorded with closed=0, but it must never
  // hide the row that still exists and is still owed.
  const outcomes: PendingOutcomeBall[] = live.map((ball) => ({
    ...ball,
    settlement: null,
    settled_at: null,
    backing: "live" as const,
  }))
  const representedSettlements = new Set<string>()

  for (const fact of facts) {
    if (fact.kind !== "deadline-passed") continue
    const key = pendingFactKey(fact)
    const conflict = conflicts.get(key)
    if (liveKeys.has(key) || (conflict === undefined && pendingFactWasAnswered(fact, respondersByRef))) continue
    const settlement = settlements.get(key)
    if (settlement?.settlement === "answered" && conflict === undefined) continue
    if (settlement) representedSettlements.add(key)
    outcomes.push(
      pendingOutcomeBall(
        fact,
        now,
        settlement?.settlement ?? null,
        settlement?.settled_at ?? null,
        settlement?.settled_by ?? null,
        conflict,
      ),
    )
  }

  for (const fact of settlements.values()) {
    const key = pendingFactKey(fact)
    const conflict = conflicts.get(key)
    if (fact.settlement === "answered" && conflict === undefined) continue
    if (liveKeys.has(key) || representedSettlements.has(key)) continue
    if (conflict === undefined && pendingFactWasAnswered(fact, respondersByRef)) continue
    outcomes.push(pendingOutcomeBall(fact, now, fact.settlement, fact.settled_at, fact.settled_by, conflict))
  }
  return sortPendingBalls(collapseOutcomeGenerations(outcomes))
}

function obligationIdentity(row: { request_id: string; recipient: string }): string {
  return JSON.stringify([row.request_id, row.recipient])
}

/**
 * One obligation per (request_id, recipient). The fact fold above is keyed
 * per MESSAGE — correct for journal identity, wrong for display: a standing
 * condition re-sent across generations leaves one deadline fact per fresh
 * message id, and the live pile rendered 255 rows for 198 identities (one
 * wait-watch condition alone rendered 15 unanswered ghosts no close could
 * reach). Keep the latest generation; disclose the rest as superseded_count.
 *
 * A live row is the ownership authority and always represents its obligation
 * (@cto b3839df7). Between journal generations the latest is chosen on each
 * row's OWN opening, held apart from the disclosed earliest opening: comparing
 * against the disclosed value let a live ball with two older generations lose
 * to one of them, and the owed view dropped it.
 */
function collapseOutcomeGenerations(outcomes: PendingOutcomeBall[]): PendingOutcomeBall[] {
  const byIdentity = new Map<string, { row: PendingOutcomeBall; ownOpenedAt: PendingOutcomeBall["opened_at"] }>()
  for (const row of outcomes) {
    const key = obligationIdentity(row)
    const prior = byIdentity.get(key)
    if (prior === undefined) {
      byIdentity.set(key, { row: { ...row, superseded_count: 0 }, ownOpenedAt: row.opened_at })
      continue
    }
    const priorStays = prior.row.backing === "live" || (row.backing !== "live" && prior.ownOpenedAt >= row.opened_at)
    const latest = priorStays ? prior.row : { ...row, superseded_count: 0 }
    latest.superseded_count = (prior.row.superseded_count ?? 0) + 1
    // Content (message id, summary, settlement) is the LATEST generation's;
    // the obligation's AGE is the condition's whole standing life — it has
    // been owed since the first opening, not since the newest re-send.
    latest.opened_at = prior.row.opened_at <= row.opened_at ? prior.row.opened_at : row.opened_at
    latest.age_ms = Math.max(prior.row.age_ms, row.age_ms)
    // A conflict on an older generation is still this obligation's history.
    latest.settlement_conflict ??= prior.row.settlement_conflict ?? row.settlement_conflict
    byIdentity.set(key, { row: latest, ownOpenedAt: priorStays ? prior.ownOpenedAt : row.opened_at })
  }
  return [...byIdentity.values()].map((entry) => entry.row)
}

function pendingCloseMissWarning(
  ctx: TribeContext,
  owner: string,
  peers: readonly string[] | undefined,
  attemptedId: string,
): string | undefined {
  // The exact journal-backed reason leads every miss (@ag/tribe/an-advertised-
  // ball-owner-disappears-before-it-can-settle) — never a list of
  // possibilities the owner has to rule out themselves.
  const cause = formatPendingCloseCause(pendingCloseCause(ctx, attemptedId, owner), attemptedId, owner)
  const peerSet = peers ? new Set(peers) : null
  const now = Date.now()
  const fromRelevantPeer = (ball: PendingBall) => peerSet === null || peerSet.has(ball.sender)
  // This read is unbounded: it fetches the owner's whole pile to produce the
  // count below, so miss latency grows with the backlog — measured 0.07ms at
  // 20 balls, 0.50ms at 400. It stays that way because half a millisecond on
  // a miss is not worth the complexity of a bounded count-plus-sample, and
  // for no other reason. In particular NOT to preserve the peer preference
  // below: `peers` is undefined at the close call site, so that branch is
  // inert there and only does work on the tracker/reply path.
  const allPending = pendingBallsForOwner(ctx, owner, now)
  const peerPending = allPending.filter(fromRelevantPeer)
  // An empty ball list is the *loudest* case, not the quiet one: the id matched
  // nothing and there was nothing it could have matched, which is exactly the
  // shape a fabricated or truncated request id produces. Staying silent here
  // let a close that closed nothing read as clean success.
  if (allPending.length === 0) return `${cause}; ${owner} owns no open balls`
  // Prefer obligations from the addressed peer because they are the likely
  // intended close target. If that peer has none, show the owner's actual open
  // obligations instead of making the false global claim that none exist.
  const pending = peerPending.length > 0 ? peerPending : allPending
  // Bounded. This listing named EVERY open ball, so it grew with the backlog —
  // measured at 877 characters for 20 balls and 16,757 for 400 — on the path an
  // operator hits most while draining a stale pile. The count is what tells
  // them the id was wrong; a few examples tell them what the right ones look
  // like; the rest is a response body nobody reads. `tribe pending` remains the
  // way to see all of them.
  const shown = pending.slice(0, MISS_WARNING_EXAMPLES)
  const listing = shown
    .map((ball) => {
      const deadlinePassed = ball.expires_at !== null && Date.parse(ball.expires_at) <= now
      const deadline = deadlinePassed ? "; declared deadline passed, still open" : ""
      return `${ball.request_id} (message ${ball.message_id}, from ${ball.sender}${deadline})`
    })
    .join(", ")
  const elided = pending.length - shown.length
  const more = elided > 0 ? `, and ${elided} more (run \`tribe pending\` for the full list)` : ""
  return `${cause}; ${owner} owns ${pending.length} open ball(s): ${listing}${more}`
}

/**
 * The balls a declared roster makes unanswerable (24588 row 4): neither end has a
 * live launch and the deadline has passed. This is the READ half of the settle,
 * separated so a `tribe.pending` call can find out whether it has anything to
 * settle WITHOUT opening a write transaction (34154) — the write runs only for
 * the rows returned here.
 */
function declaredUnrunRows(
  ctx: TribeContext,
  opts: HandlerOpts,
  roster: DeclaredRoster | undefined,
  now: number,
): PendingSettlementRow[] {
  if (roster === undefined) return []
  const open = ctx.stmts.selectAllPendingRequests.all() as Array<{
    request_id: string
    recipient: string
    sender: string
    opened_at: number
    expires_at: number | null
    message_id: string
    fanout: "first" | "all"
    request_kind: "request" | "incident" | "solicitation"
    summary: string | null
  }>
  const defaultTtl = defaultBallTtlMs("request", true)
  if (defaultTtl === undefined) {
    throw new Error("tribe.pending: defaultBallTtlMs('request', true) returned undefined")
  }
  const rows: PendingSettlementRow[] = []
  for (const row of open) {
    if (row.request_kind === "incident") continue
    if (!bothDeclaredUnrun(roster, row.sender, row.recipient)) continue
    // 24588 row 4: Condition 1 — live seats can answer, so do not settle if either end has a live launch.
    if (hasLiveLaunch(opts, row.sender) || hasLiveLaunch(opts, row.recipient)) continue
    // 24588 row 4: Condition 2 — sweep must not act on an instant; settle only when past deadline (protects restart gaps).
    // ONE derivation (25057): ballDeadline, shared with offlineOwnerCloseAllowed.
    const deadline = ballDeadline(row)
    if (deadline === undefined || now < deadline) continue
    rows.push({
      request_id: row.request_id,
      recipient: row.recipient,
      sender: row.sender,
      opened_at: row.opened_at,
      expires_at: row.expires_at,
      message_id: row.message_id,
      fanout: row.fanout,
      request_kind: row.request_kind,
      summary: row.summary,
    })
  }
  return rows
}

/** M1 (25057): what an offline-owner close owes its original sender — one
 * direct notice, dispatched after the close transaction commits. */
interface OfflineOwnerCloseNotice {
  readonly to: string
  readonly requestId: string
  readonly summary: string | null
}

function closeOneBall(
  ctx: TribeContext,
  owner: string,
  attemptedId: string,
  now: number,
  transport: OwnerTransportProjector,
  closeEvidence?: string,
): {
  request_id: string
  closed: number
  reason?: string
  /** Refused by name (a Hightea wake ball), not missed: the single close answers it as an error. */
  refused?: true
  /** Why a Hightea wake ball was closed by hand: no live AHP host owns it (@cto 8782f679 row 7). */
  note?: string
  senderNotice?: OfflineOwnerCloseNotice
} {
  const requestId = pendingRequestIdForOwner(ctx, owner, attemptedId)
  const row = ctx.stmts.selectPendingSettlementForRecipient.get({
    $request_id: requestId,
    $recipient: owner,
  }) as PendingSettlementRow | null
  if (row === null) {
    const reason = formatPendingCloseCause(pendingCloseCause(ctx, requestId, owner), requestId, owner)
    return { request_id: requestId, closed: 0, reason }
  }
  const wake = highteaWakeClose(ctx, row)
  if (wake !== null && "refused" in wake) {
    return { request_id: requestId, closed: 0, reason: wake.refused, refused: true }
  }
  const note = wake?.unowned
  // An unowned wake's close records why as its evidence, beside any the caller gave.
  const evidence = note === undefined ? closeEvidence : closeEvidence === undefined ? note : `${note}; ${closeEvidence}`
  const offlineOwner =
    evidence === undefined && ctx.getName() !== owner && ctx.getName() !== row.sender
      ? offlineOwnerCloseFact(ctx, row, now, transport)
      : undefined
  const settlement =
    evidence !== undefined
      ? "manual-close"
      : offlineOwner !== undefined
        ? "offline-owner-close"
        : ctx.getName() === row.sender && ctx.getName() !== owner
          ? "sender-withdrawn"
          : "manual-close"
  // 38650 — one owner settling a fanout:'first' ball settles the REQUEST, not
  // just their own row: every co-owner's copy is released in the same step, the
  // way a response's settlement already does it (settleDirectReply). Left
  // behind, the co-owner's row is an untaken ball the tracked attention branch
  // re-presents past the mailbox cursor (22203), so it reads as owed forever
  // and no drain can clear it.
  const closedRows =
    row.fanout === "first"
      ? (ctx.stmts.selectPendingSettlementsForRequest.all({ $request_id: requestId }) as PendingSettlementRow[])
      : [row]
  const closed = settlePendingRows(ctx, closedRows, settlement, ctx.getName(), now, evidence, offlineOwner)
  return {
    request_id: requestId,
    closed,
    ...(note === undefined ? {} : { note }),
    ...(settlement === "offline-owner-close" && closed > 0
      ? { senderNotice: { to: row.sender, requestId, summary: row.summary } }
      : {}),
  }
}

/** Deliver the M1 notices a committed close collected: no close is silent
 *  to the sender still waiting on it (25057, @cto). */
function deliverOfflineOwnerCloseNotices(
  ctx: TribeContext,
  results: readonly { senderNotice?: OfflineOwnerCloseNotice }[],
): void {
  for (const { senderNotice } of results) {
    if (senderNotice === undefined) continue
    const verb = settlementCauseVerb({ settlement: "offline-owner-close", settled_by: ctx.getName() })
    sendMessage(
      ctx,
      senderNotice.to,
      `Your ball ${senderNotice.requestId} (${senderNotice.summary ?? "no summary"}) is closed: ${verb}. Re-route it if the work is still needed.`,
      "notify",
      undefined,
      senderNotice.requestId,
      "direct",
      { summary: `Ball ${senderNotice.requestId} closed: owner offline past deadline` },
    )
  }
}

/** Dispatcher custody uses daemon facts; habitat roster policy stays with the caller. */
/**
 * The one reading of "this owner cannot answer": its transport is not live, or
 * nothing is observed consuming its mailbox. Delivery reports such an owner
 * offline and @chief's offline-owner close relies on the same judgment (30621).
 */
function ownerCannotAnswer(owner: OwnerTransportObservation): boolean {
  return owner.owner_transport_live !== true || owner.owner_answer_capability !== "observed"
}

function offlineOwnerCloseAllowed(
  ctx: TribeContext,
  row: PendingSettlementRow,
  now: number,
  transport: OwnerTransportProjector,
): boolean {
  return offlineOwnerCloseFact(ctx, row, now, transport) !== undefined
}

/** Why @chief may close this ball unanswered, or undefined when it may not. */
const CHIEF_SUPERVISOR = "@chief"

function offlineOwnerCloseFact(
  ctx: TribeContext,
  row: PendingSettlementRow,
  now: number,
  transport: OwnerTransportProjector,
): OfflineOwnerCloseFact | undefined {
  if (ctx.getName() !== CHIEF_SUPERVISOR) return undefined
  // 25057: a legacy ball with no structured expiry derives the same deadline
  // the roster sweep derives (ballDeadline) instead of refusing forever.
  const deadline = ballDeadline(row)
  if (deadline === undefined || deadline > now) return undefined
  const owner = transport.observe(row.recipient)
  if (!ownerCannotAnswer(owner)) return undefined
  const readAge = owner.owner_last_mailbox_read_age_ms
  // 30621: a live transport that nobody reads; one mailbox read after the
  // deadline keeps the ball open, so a pull seat between ticks stays safe.
  const readStalePastDeadline = readAge !== null && readAge > now - deadline
  const sender =
    owner.owner_transport_live !== true && owner.owner_transport_offline_since === null
      ? transport.observe(row.sender)
      : null
  const allowed =
    owner.owner_transport_live === true
      ? readStalePastDeadline
      : owner.owner_transport_offline_since !== null ||
        // 44592: a seat stopped so long ago that no departure fact remains.
        // Close only when its mailbox shows no read at or after the deadline
        // and the original sender cannot withdraw the ball itself.
        ((readAge === null || readStalePastDeadline) && sender?.owner_transport_live !== true)
  if (!allowed) return undefined
  return {
    deadline,
    answer_capability: owner.owner_answer_capability,
    transport_reason: owner.owner_transport_reason,
    last_mailbox_read_age_ms: readAge,
    ...(sender === null ? {} : { sender_transport_live: sender.owner_transport_live }),
  }
}

/** The owner reading an offline-owner close journals with its settlement (30621). */
type OfflineOwnerCloseFact = {
  readonly deadline: number
  readonly answer_capability: OwnerTransportObservation["owner_answer_capability"]
  readonly transport_reason: OwnerTransportReason
  readonly last_mailbox_read_age_ms: number | null
  /** Recorded when the owner had no departure fact: whether its sender could withdraw. */
  readonly sender_transport_live?: boolean | null
}

function pendingRequestIdForOwner(ctx: TribeContext, owner: string, attemptedId: string): string {
  const pending = ctx.stmts.selectPendingForReplyRecipient.get({
    $reply_id: attemptedId,
    $recipient: owner,
  }) as { request_id: string } | null
  return pending?.request_id ?? attemptedId
}

interface PendingCloseAuthorityRefusal {
  readonly caller: string
  readonly owner: string
  readonly attemptedIds: readonly string[]
  readonly requestId: string
  readonly originalSender: string
}

/**
 * Preflight every existing row before a close transaction starts. Misses keep
 * their established per-id proof, but one existing row outside the caller's
 * owner/original-sender authority refuses the whole batch.
 */
function pendingCloseAuthorityRefusal(
  ctx: TribeContext,
  owner: string,
  attemptedIds: readonly string[],
  now: number,
  transport: OwnerTransportProjector,
): PendingCloseAuthorityRefusal | undefined {
  const caller = ctx.getName()
  if (caller === owner) return undefined
  for (const attemptedId of attemptedIds) {
    const requestId = pendingRequestIdForOwner(ctx, owner, attemptedId)
    const row = ctx.stmts.selectPendingSettlementForRecipient.get({
      $request_id: requestId,
      $recipient: owner,
    }) as PendingSettlementRow | null
    if (row !== null && caller !== row.sender && !offlineOwnerCloseAllowed(ctx, row, now, transport)) {
      return { caller, owner, attemptedIds, requestId, originalSender: row.sender }
    }
  }
  return undefined
}

function pendingCloseAuthorityRefusalResult(
  ctx: TribeContext,
  owner: string,
  attemptedIds: readonly string[],
  now: number,
  transport: OwnerTransportProjector,
): ToolResult | undefined {
  const refusal = pendingCloseAuthorityRefusal(ctx, owner, attemptedIds, now, transport)
  if (refusal === undefined) return undefined
  const refusalEventId = logEvent(
    ctx,
    "ball.close-refused",
    undefined,
    {
      reason: "caller-not-owner-or-original-sender",
      caller: refusal.caller,
      owner: refusal.owner,
      request_id: refusal.requestId,
      original_sender: refusal.originalSender,
      attempted_ids: refusal.attemptedIds,
      pending_mutation: "none",
    },
    { ref: refusal.requestId, ts: now },
  )
  const remainsOpen =
    attemptedIds.length > 1
      ? `the entire ${attemptedIds.length}-id close batch remains open`
      : `ball ${JSON.stringify(refusal.requestId)} remains open`
  const kind = ctx.stmts.selectPendingKindForRecipient.get({
    $request_id: refusal.requestId,
    $recipient: owner,
  }) as { request_kind: "request" | "incident" | "solicitation" } | null
  const allowedClosers =
    kind?.request_kind === "incident"
      ? `For this incident, its owner or ${CHIEF_SUPERVISOR} may record a manual-close with ` +
        `\`tribe pending --owner ${JSON.stringify(owner)} --close ${JSON.stringify(refusal.requestId)} --evidence '<attestation>'\`; ` +
        `the emitter may send its --incident-cleared edge`
      : `Allowed closers are the owner (manual-close) or original sender (sender-withdrawn), or ${CHIEF_SUPERVISOR} ` +
        `after its structured deadline with an observed offline owner (offline-owner-close)`
  const error =
    `tribe.pending: refusing --close before mutation: authenticated caller ${JSON.stringify(refusal.caller)} ` +
    `is neither owner ${JSON.stringify(refusal.owner)} nor original sender ${JSON.stringify(refusal.originalSender)} ` +
    `for ball ${JSON.stringify(refusal.requestId)}. ${allowedClosers}; ${remainsOpen}, and no pending row was mutated.`
  return jsonResult({
    error,
    refusal: {
      kind: "pending-close-caller-unauthorized",
      caller: refusal.caller,
      owner: refusal.owner,
      request_id: refusal.requestId,
      original_sender: refusal.originalSender,
      batch_size: attemptedIds.length,
    },
    refusal_event_id: refusalEventId,
  })
}

function pendingPruneAuthorityRefusalResult(ctx: TribeContext, owner: string, now: number): ToolResult | undefined {
  const caller = ctx.getName()
  if (caller === owner) return undefined
  const refusalEventId = logEvent(
    ctx,
    "ball.prune-refused",
    undefined,
    { reason: "caller-not-owner", caller, owner, pending_mutation: "none" },
    { ts: now },
  )
  return jsonResult({
    error:
      `tribe.pending: refusing prune before mutation: authenticated caller ${JSON.stringify(caller)} is not ` +
      `owner ${JSON.stringify(owner)}. Public prune is owner-only; no pending row was mutated.`,
    refusal: { kind: "pending-prune-caller-unauthorized", caller, owner },
    refusal_event_id: refusalEventId,
  })
}

function incidentCloseRefusal(
  ctx: TribeContext,
  owner: string,
  attemptedIds: readonly string[],
  closeEvidence?: string,
): string | undefined {
  const incidentId = attemptedIds
    .map((id) => pendingRequestIdForOwner(ctx, owner, id))
    .find((requestId) => {
      const row = ctx.stmts.selectPendingKindForRecipient.get({
        $request_id: requestId,
        $recipient: owner,
      }) as { request_kind: "request" | "incident" | "solicitation" } | null
      return row?.request_kind === "incident"
    })
  if (incidentId === undefined) return undefined
  if (
    attemptedIds.length === 1 &&
    closeEvidence !== undefined &&
    (ctx.getName() === owner || ctx.getName() === CHIEF_SUPERVISOR)
  ) {
    return undefined
  }
  const manualRemedy =
    attemptedIds.length === 1
      ? `The authenticated owner ${JSON.stringify(owner)} or ${CHIEF_SUPERVISOR} may manually clear this incident with nonblank ` +
        `--evidence: \`tribe pending --owner ${JSON.stringify(owner)} --close ${JSON.stringify(incidentId)} --evidence '<attestation>'\`. `
      : ""
  return (
    `tribe.pending: refusing --close for incident ${JSON.stringify(incidentId)}; ` +
    manualRemedy +
    (attemptedIds.length > 1
      ? "only the incident emitter can clear it when the condition ends. "
      : "The incident emitter can also clear it when the condition ends. ") +
    `From the emitter, run \`tribe send ${owner} 'incident cleared' --type notify --summary 'incident cleared' ` +
    `--incident ${JSON.stringify(incidentId)} --incident-cleared\`.`
  )
}

function trackerMissWarning(
  ctx: TribeContext,
  owner: string,
  peers: readonly string[],
  tracker: Tracker | undefined,
): string | undefined {
  if (tracker?.closed !== 0) return undefined
  return pendingCloseMissWarning(ctx, owner, peers, tracker.request_id)
}

/**
 * A declared reply that closed no row did not settle anything. The CLI rail
 * already exits non-zero on this; MCP callers only ever saw `sent: true`, so
 * the close failure needs its own unambiguous field rather than a count they
 * have to notice and interpret.
 */
function replyCloseFailure(tracker: Tracker | undefined): { reply_close_failed: true } | undefined {
  return tracker?.closed === 0 ? { reply_close_failed: true } : undefined
}

/**
 * 27123: an owner `response + reply` on an incident-keyed ball delivers and
 * reports closed 0. That is a kind refusal, not a wrong id, so
 * `reply_close_failed` stays unset and the warning reuses the `--close`
 * `--incident-cleared` breadcrumb. True misses still get the journal cause
 * and `reply_close_failed`.
 */
function committedReplyReport(
  ctx: TribeContext,
  owner: string,
  peers: readonly string[],
  tracker: Tracker | undefined,
): {
  tracker: Tracker | undefined
  warning?: string
  replyCloseFailed?: { reply_close_failed: true }
} {
  if (tracker === undefined || tracker.closed !== 0) return { tracker }
  const incidentWarning = incidentCloseRefusal(ctx, owner, [tracker.request_id])
  if (incidentWarning !== undefined) {
    return { tracker: { ...tracker, cause: incidentWarning }, warning: incidentWarning }
  }
  const withCause = withCloseCause(ctx, owner, tracker)
  const nothingOwed = nothingOwedCause(ctx, owner, peers, withCause)
  if (nothingOwed !== undefined && withCause !== undefined) {
    return { tracker: { ...withCause, cause: nothingOwed, nothing_owed: true }, warning: nothingOwed }
  }
  const warning = trackerMissWarning(ctx, owner, peers, withCause)
  return {
    tracker: withCause === undefined || warning === undefined ? withCause : { ...withCause, cause: warning },
    warning,
    replyCloseFailed: replyCloseFailure(withCause),
  }
}

function nothingOwedCause(
  ctx: TribeContext,
  owner: string,
  peers: readonly string[],
  tracker: Tracker | undefined,
): string | undefined {
  const fact = tracker?.cause_fact
  if (
    tracker !== undefined &&
    fact?.kind === "settled" &&
    fact.settlement === "answered" &&
    fact.settled_by === owner
  ) {
    return `closed 0 rows for ${tracker.request_id}: nothing was owed — you answered it at ${new Date(fact.settled_at).toISOString()}`
  }
  const kind = fact?.kind
  if (tracker === undefined || (kind !== "never-tracked" && kind !== "settled-for-other-owner")) return undefined
  const peerSet = new Set(peers)
  if (pendingBallsForOwner(ctx, owner, Date.now()).some((ball) => peerSet.has(ball.sender))) return undefined
  const head = ctx.stmts.selectMessageHeadById.get({ $id: tracker.request_id }) as {
    type: string
    sender: string
    recipient: string
  } | null
  if (head === null) return undefined
  const what =
    head.sender === owner ? `your own ${head.type} to ${head.recipient}` : `a ${head.type} from ${head.sender}`
  return `closed 0 rows for ${tracker.request_id}: nothing was owed — it is ${what}, and no ball of yours came from it`
}

function allPendingBalls(ctx: TribeContext, now: number): PendingBall[] {
  const rows = ctx.stmts.selectAllPendingRequests.all() as PendingBallRow[]
  return sortPendingBalls(rows.map((row) => pendingBall(row, now)))
}

function allPendingBallsWithContent(ctx: TribeContext, now: number): PendingBallWithContent[] {
  const rows = ctx.stmts.selectAllPendingRequestsWithContent.all() as PendingBallRow[]
  return sortPendingBalls(rows.map((row) => pendingBallWithContent(row, now)))
}

/**
 * F22 (#32907, @cto c14bce06): the one order of owed balls, shared by `tribe pending` and the default
 * fetch's pending_balls. Class first, as /do takes them: incidents first, then requests, queries and assigns,
 * then solicitations; then status (expired, unanswered, active); then oldest first.
 */
function pendingBallClass(ball: PendingBall): number {
  if (ball.request_kind === "incident") return 0
  return ball.request_kind === "solicitation" ? 2 : 1
}

function sortPendingBalls<T extends PendingBall>(rows: readonly T[]): T[] {
  const statusRank = { expired: 0, unanswered: 1, active: 2 } as const
  return rows.toSorted(
    (left, right) =>
      pendingBallClass(left) - pendingBallClass(right) ||
      statusRank[left.status] - statusRank[right.status] ||
      Date.parse(left.opened_at) - Date.parse(right.opened_at) ||
      left.request_id.localeCompare(right.request_id),
  )
}

/**
 * 23188 + F22 (@cto 48c36541): the bounded fetch preview keeps the shared order, but incidents fill at most
 * LIMIT - RESERVED slots while non-incident balls wait, so ten alarms never hide a peer's request. A reserved slot
 * the other kind cannot use goes to incidents: 10 incidents plus 2 requests previews 8 plus 2.
 */
function attentionPendingPreview<T extends PendingBall>(sorted: readonly T[]): T[] {
  const others = sorted.filter((ball) => ball.request_kind !== "incident").length
  const incidentSlots = ATTENTION_PENDING_BALL_LIMIT - Math.min(others, ATTENTION_PENDING_BALL_RESERVED_FOR_REQUESTS)
  let incidents = 0
  return sorted
    .filter((ball) => {
      if (ball.request_kind !== "incident") return true
      incidents += 1
      return incidents <= incidentSlots
    })
    .slice(0, ATTENTION_PENDING_BALL_LIMIT)
}

function pendingOwnerGroups<T extends PendingBall>(
  pending: readonly T[],
  takingReceipts?: ReadonlyMap<string, number>,
) {
  const byOwner = new Map<string, T[]>()
  for (const ball of pending) {
    const rows = byOwner.get(ball.recipient) ?? []
    rows.push(ball)
    byOwner.set(ball.recipient, rows)
  }
  return [...byOwner.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([owner, rows]) => {
      const oldestFirst = sortPendingBalls(rows)
      const oldest = oldestFirst.reduce((older, row) => (row.age_ms > older.age_ms ? row : older))
      const summary = {
        owner,
        count: oldestFirst.length,
        oldest_age_ms: oldestFirst.reduce((max, row) => Math.max(max, row.age_ms), 0),
      }
      if (takingReceipts === undefined) return { ...summary, pending: oldestFirst }
      return {
        ...summary,
        // 27440 — deadline and TAKING receipt both bound to the SAME oldest
        // ball the age above reports; a receipt on a younger ball in the same
        // group must never stand in for it.
        oldest_deadline_at_ms: oldest.expires_at === null ? null : Date.parse(oldest.expires_at),
        oldest_taking_receipt_at_ms: takingReceipts.get(pendingFactKey(oldest)) ?? null,
        owed_count: oldestFirst.filter((row) => ballOwed(row, takingReceipts.has(pendingFactKey(row)))).length,
        pending: oldestFirst,
      }
    })
}

function pendingOwnerSummaries(pending: readonly PendingBall[], takingReceipts?: ReadonlyMap<string, number>) {
  return pendingOwnerGroups(pending, takingReceipts).map(({ pending: _pending, ...summary }) => summary)
}

/**
 * 27440 — the durable TAKING receipts owners sent on their open balls, keyed
 * by original request, recipient and message generation. The health owner summary binds one to the oldest ball it
 * reports, so a consumer can tell "owner took it and promised an ETA" from
 * "nobody answered". Both retention tiers are read; an archived receipt is
 * still the owner's evidence.
 */
function takingReceiptsForOpenBalls(
  ctx: TribeContext,
  statement = ctx.stmts.selectTakingReceiptsForOpenBalls,
): ReadonlyMap<string, number> {
  const rows = statement.all() as Array<{
    request_id: string
    recipient: string
    message_id: string
    taking_receipt_at_ms: number
  }>
  return new Map(rows.map((row) => [pendingFactKey(row), row.taking_receipt_at_ms]))
}

function pendingExplicitOwner(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

type SolicitationMeta = {
  request_id: string
  sender: string
  message_id: string
  owners: string
  declined: string
  claimed_by: string | null
  epoch: number
}

/** #34150: first atomic claim converts a solicitation to one directed ball. */
function claimSolicitation(ctx: TribeContext, caller: string, requestId: string): Record<string, unknown> {
  return ctx.db.transaction(() => {
    const meta = ctx.stmts.selectSolicitationMeta.get({ $request_id: requestId }) as SolicitationMeta | undefined
    if (!meta) return { claimed: false, request_id: requestId, reason: "no such solicitation" }
    if (meta.claimed_by !== null) {
      return meta.claimed_by === caller
        ? { claimed: true, request_id: requestId, claimed_by: caller, already: true }
        : { claimed: false, request_id: requestId, claimed_by: meta.claimed_by }
    }
    const rows = ctx.stmts.selectSolicitationRows.all({ $request_id: requestId }) as Array<{
      recipient: string
      expires_at: number | null
    }>
    const mine = rows.find((row) => row.recipient === caller)
    if (!mine) return { claimed: false, request_id: requestId, reason: "not a recipient of this solicitation" }
    const owners = rows.map((row) => row.recipient)
    ctx.stmts.deleteSolicitationRows.run({ $request_id: requestId })
    ctx.stmts.openPendingRequest.run({
      $request_id: requestId,
      $recipient: caller,
      $sender: meta.sender,
      $opened_at: Date.now(),
      $expires_at: mine.expires_at,
      $message_id: meta.message_id,
      $fanout: "first",
    })
    ctx.stmts.updateSolicitationMeta.run({
      $request_id: requestId,
      $declined: meta.declined,
      $claimed_by: caller,
      $epoch: meta.epoch + 1,
    })
    // Owners snapshot for a possible return-to-open.
    ctx.db
      .prepare("UPDATE solicitation_meta SET owners = ? WHERE request_id = ?")
      .run(JSON.stringify(owners), requestId)
    return { claimed: true, request_id: requestId, claimed_by: caller }
  })()
}

/** #34150: claimant drops the claim, or the sender rejects it — while active. */
function unclaimSolicitation(ctx: TribeContext, caller: string, requestId: string): Record<string, unknown> {
  return ctx.db.transaction(() => {
    const meta = ctx.stmts.selectSolicitationMeta.get({ $request_id: requestId }) as SolicitationMeta | undefined
    if (!meta) return { unclaimed: false, request_id: requestId, reason: "no such solicitation" }
    if (meta.claimed_by === null) return { unclaimed: false, request_id: requestId, reason: "not claimed" }
    const claimant = meta.claimed_by
    const rejected = caller === meta.sender && caller !== claimant
    if (caller !== claimant && !rejected) {
      return { unclaimed: false, request_id: requestId, reason: "only the claimant or the sender may release a claim" }
    }
    const ball = ctx.db
      .prepare(
        "SELECT expires_at FROM pending_request WHERE request_id = ? AND recipient = ? AND request_kind = 'request'",
      )
      .get(requestId, claimant) as { expires_at: number | null } | null
    if (!ball) return { unclaimed: false, request_id: requestId, reason: "claim is no longer active" }
    ctx.stmts.deleteClaimedBallRow.run({ $request_id: requestId, $recipient: claimant })
    const declined = JSON.parse(meta.declined) as string[]
    if (rejected && !declined.includes(claimant)) declined.push(claimant)
    const now = Date.now()
    if (ball.expires_at !== null && ball.expires_at <= now) {
      // Return after the deadline: straight to one sender obligation.
      ctx.stmts.deleteSolicitationMeta.run({ $request_id: requestId })
      ctx.stmts.openPendingRequest.run({
        $request_id: requestId,
        $recipient: meta.sender,
        $sender: meta.sender,
        $opened_at: now,
        $expires_at: null,
        $message_id: meta.message_id,
        $fanout: "first",
      })
      return { unclaimed: true, request_id: requestId, returned_to: "sender" }
    }
    const owners = JSON.parse(meta.owners) as string[]
    for (const owner of owners) {
      if (declined.includes(owner)) continue
      ctx.stmts.openSolicitationRequest.run({
        $request_id: requestId,
        $recipient: owner,
        $sender: meta.sender,
        $opened_at: now,
        $expires_at: ball.expires_at,
        $message_id: meta.message_id,
      })
    }
    ctx.stmts.updateSolicitationMeta.run({
      $request_id: requestId,
      $declined: JSON.stringify(declined),
      $claimed_by: null,
      $epoch: meta.epoch + 1,
    })
    return { unclaimed: true, request_id: requestId, returned_to: "open" }
  })()
}

function handlePending(ctx: TribeContext, a: ToolArgs, opts: HandlerOpts): ToolResult {
  // #34150: sender withdraw of an unclaimed solicitation, before close.
  if (typeof a.close === "string") {
    const meta = ctx.stmts.selectSolicitationMeta.get({ $request_id: a.close }) as SolicitationMeta | undefined
    if (meta && meta.sender === ctx.getName()) {
      if (meta.claimed_by !== null) {
        return jsonResult({
          error:
            "tribe.pending: a claimed solicitation cannot be withdrawn - the directed ball settles or is released by its claimant",
        })
      }
      const rows = ctx.stmts.selectSolicitationRows.all({ $request_id: a.close }) as Array<{ recipient: string }>
      ctx.stmts.deleteSolicitationRows.run({ $request_id: a.close })
      ctx.stmts.deleteSolicitationMeta.run({ $request_id: a.close })
      return jsonResult({ closed: rows.length, request_id: a.close, owner: meta.sender })
    }
  }
  // #34150: solicitation claim / release, before every other pending branch.
  if (typeof a.claim === "string" || typeof a.unclaim === "string") {
    if (a.claim !== undefined && a.unclaim !== undefined) {
      return jsonResult({ error: "tribe.pending: claim and unclaim are mutually exclusive" })
    }
    const caller = ctx.getName()
    return jsonResult(
      typeof a.claim === "string"
        ? claimSolicitation(ctx, caller, a.claim)
        : unclaimSolicitation(ctx, caller, a.unclaim as string),
    )
  }
  if (
    a.close_evidence !== undefined &&
    (typeof a.close_evidence !== "string" ||
      a.close_evidence.trim().length === 0 ||
      typeof a.close !== "string" ||
      a.close.length === 0 ||
      a.prune === true ||
      a.all === true ||
      a.expired === true ||
      a.owed === true ||
      a.stale_ms !== undefined ||
      a.emitter !== undefined)
  ) {
    return jsonResult({
      error:
        "tribe.pending: --evidence requires nonblank attestation text for one incident --close; read, prune and batch operations do not accept evidence.",
    })
  }
  if (a.emitter !== undefined) {
    return jsonResult({
      error:
        "tribe.pending: @gate/wire-incident-removed — --emitter was removed (#31086); alert via a Hab log rule or send a plain type=request (incident holdings live in Hab local alert stores)",
    })
  }
  // Ball-tracker pending-query (@km/tribe/message-ball-tracker Phase 2a):
  // return open requests addressed to the given recipient (the "owner" of
  // the open ball). Default recipient is the caller's own session name.
  // Optional `stale_ms` filters to requests older than that threshold.
  const explicitOwner = pendingExplicitOwner(a.owner)
  const owner = explicitOwner ?? ctx.getName()
  const all = a.all === true
  const expired = a.expired === true
  const owed = a.owed === true
  const staleMs = typeof a.stale_ms === "number" ? a.stale_ms : null

  // Every accepted socket begins under a pending-* placeholder until it
  // authenticates/registers. That transport identity is never a seat and can
  // never own a ball, so an implicit read under it would manufacture the most
  // dangerous possible answer: a well-formed count:0 for nobody. Explicit
  // owner and fleet-wide reads remain valid recovery/diagnostic surfaces.
  if (!all && explicitOwner === undefined && ctx.sessionRole === "pending") {
    return jsonResult({
      owner,
      error:
        `tribe.pending: implicit owner resolved to an unauthenticated one-shot session ${JSON.stringify(owner)}; ` +
        "invoke from a managed launch carrying HAB_ID_TOKEN, or run 'tribe pending --owner <seat>' with the same filters",
    })
  }

  const now = Date.now()
  const closeEvidence = typeof a.close_evidence === "string" ? a.close_evidence : undefined
  const evidenceKind =
    closeEvidence === undefined
      ? null
      : (ctx.stmts.selectPendingKindForRecipient.get({
          $request_id: pendingRequestIdForOwner(ctx, owner, a.close as string),
          $recipient: owner,
        }) as { request_kind: "request" | "incident" | "solicitation" } | null)
  if (closeEvidence !== undefined && evidenceKind !== null && evidenceKind.request_kind !== "incident") {
    return jsonResult({
      error:
        "tribe.pending: --evidence is only accepted for an incident --close; ordinary request closes do not accept evidence.",
    })
  }
  const withOwnerTransport = ownerTransportProjection(ctx, opts, now)

  if (all && typeof a.owner === "string") {
    return jsonResult({ error: "tribe.pending: all and owner are mutually exclusive." })
  }
  if (all && (a.close !== undefined || a.prune === true)) {
    return jsonResult({ error: "tribe.pending: all is read-only; close/prune require one explicit owner." })
  }
  if (expired && (a.close !== undefined || a.prune === true)) {
    return jsonResult({ error: "tribe.pending: expired is a read-only diagnostic view." })
  }
  if (owed && !expired) {
    return jsonResult({ owner, error: "tribe.pending: owed filters the expired view; pass expired: true." })
  }
  // 34169 (@cto 4203a1ab): the unbounded expired view is a refusal, not a slow answer.
  // `expiredPendingBalls` reads every settlement fact and every reply fact in the
  // store, and the daemon runs it on the one thread that serves every seat with
  // synchronous SQLite: a caller that gives up at its 10 s limit does not stop the
  // query, so the shape holds the whole wire for the fold's full duration
  // (measured 13.0 s on the live store, 17.4 s under load). `owed` bounds it by
  // early return when the owner has no live deadline-passed ball; journal-only
  // history is a new ask with an owner and a time window, never this flag back.
  if (expired && !owed) {
    return jsonResult({
      owner,
      error:
        "tribe.pending: refusing the unbounded expired history read before any fold — it reads every settled fact on the live store and holds the shared daemon for the whole fold (13 s measured, past the 10 s client limit), so every other seat waits too. Pass owed: true to bound it to live requests: expired + owed, optionally with all: true or one owner. There is no unbounded history view (34169).",
    })
  }

  // The expired view is read-only and never settles, so it answers before the
  // declared-roster sweep below. Its unbounded form is refused above (34169).
  if (expired) return pendingExpiredRead(ctx, opts, { all, owner, owed, staleMs, now })

  // 24588 row 4: dual expected:false balls cannot be answered, so they must
  // not accrue on the live view.
  // settled_by is declared-roster, not the caller — this is not a third-party
  // owner close (24563). Incident balls stay emitter-owned.
  const declaredRoster = opts.getExpectedMembers?.()
  if (declaredRoster !== undefined) {
    // Eligibility first, transaction second: a read that finds nothing to settle
    // must not open one (34154).
    const due = declaredUnrunRows(ctx, opts, declaredRoster, now)
    if (due.length > 0) {
      ctx.db.transaction(() => {
        settlePendingRows(ctx, due, "gc-expired", "declared-roster", now)
      })()
    }
  }

  // Explicit bounded repair path (@km/tribe/20008): prune stale balls for
  // `owner`. It REQUIRES a stale_ms threshold so it can
  // only ever settle balls older than that age (fresh request/reply balls and
  // other recipients are untouched). It records full gc-expired evidence before
  // removing active ownership and never deletes message history.
  if (a.prune === true) {
    const authorityRefusal = pendingPruneAuthorityRefusalResult(ctx, owner, now)
    if (authorityRefusal !== undefined) return authorityRefusal
    if (staleMs === null) {
      return jsonResult({ error: "prune requires stale_ms (the minimum ball age, in ms, to GC)." })
    }
    const { pruned, kept, unowned } = ctx.db.transaction(() => {
      const rows = ctx.stmts.selectPendingSettlementsForRecipientBefore.all({
        $recipient: owner,
        $cutoff: now - staleMs,
      }) as PendingSettlementRow[]
      // A Hightea wake ball a live AHP host owns is never pruned: kept, and each one named in the answer (@cto
      // pmr-1211-D MED 1). One no live host owns is pruned with its reason as evidence (@cto 8782f679 row 7).
      const kept: Array<{ request_id: string; reason: string }> = []
      const unowned: Array<{ row: PendingSettlementRow; reason: string }> = []
      const plain: PendingSettlementRow[] = []
      for (const row of rows) {
        const wake = highteaWakeClose(ctx, row)
        if (wake === null) plain.push(row)
        else if ("refused" in wake) kept.push({ request_id: row.request_id, reason: wake.refused })
        else unowned.push({ row, reason: wake.unowned })
      }
      let pruned = settlePendingRows(ctx, plain, "gc-expired", ctx.getName(), now)
      for (const { row, reason } of unowned) {
        pruned += settlePendingRows(ctx, [row], "gc-expired", ctx.getName(), now, reason)
      }
      return { pruned, kept, unowned: unowned.map(({ row, reason }) => ({ request_id: row.request_id, reason })) }
    })()
    return jsonResult({
      owner,
      pruned,
      stale_ms: staleMs,
      ...(unowned.length === 0 ? {} : { unowned_wakes: unowned }),
      ...(kept.length === 0
        ? {}
        : { kept, warning: `prune kept ${String(kept.length)} Hightea wake ball(s): ${HIGHTEA_CLOSE_REFUSAL}` }),
    })
  }

  // A backlog drain used to cost one round trip per ball, so a standing
  // "at most five open balls" rule was unsatisfiable against 200 parked ones:
  // 200 spawn+connect+RPC cycles on a rail that one send per 1.5s already
  // saturates. `close` therefore also accepts a LIST, settled in one call and
  // one transaction. Both forms route through the same `closeOneBall` below,
  // so the batch cannot drift from the single close it batches.
  //
  // Note for anyone optimising further: the per-close cost is not the problem.
  // A close that HITS is flat at ~0.047ms whether 20 or 400 balls are open —
  // both lookups are keyed on pending_request's primary key — and a full drain
  // is linear, not quadratic. The win here is collapsing n round trips into 1.
  const closeBatch = Array.isArray(a.close) ? a.close : null
  if (closeBatch !== null) {
    if (closeBatch.length === 0 || !closeBatch.every((id) => typeof id === "string" && id.length > 0)) {
      return jsonResult({
        error: "tribe.pending: close accepts a request id or a non-empty list of non-empty request ids.",
      })
    }
    // Capped. The whole batch runs inside ONE write transaction, on a branch
    // whose subject is event-loop starvation — an unbounded list is a wedge
    // waiting to be submitted. A 200-ball backlog takes two calls, which is
    // still two round trips instead of two hundred.
    if (closeBatch.length > PENDING_CLOSE_BATCH_MAX) {
      return jsonResult({
        error:
          `tribe.pending: close batch of ${closeBatch.length} exceeds the ${PENDING_CLOSE_BATCH_MAX} id limit; ` +
          `split it into batches of at most ${PENDING_CLOSE_BATCH_MAX}.`,
      })
    }
    const ids = closeBatch as string[]
    const transport = ownerTransportObservationProjector(ctx, opts, now, false)
    const authorityRefusal = pendingCloseAuthorityRefusalResult(ctx, owner, ids, now, transport)
    if (authorityRefusal !== undefined) return authorityRefusal
    const refusal = incidentCloseRefusal(ctx, owner, ids)
    if (refusal !== undefined) return jsonResult({ error: refusal })
    // One transaction for the whole batch, but NOT all-or-nothing about
    // MISSES: an id that matches nothing is a reported result row, not a
    // rollback of its peers. A genuine ERROR mid-batch is different — it
    // aborts the transaction, so nothing settles and the caller never sees a
    // `results` array. That is deliberate: on error, no ball was closed.
    const outcomes = ctx.db.transaction(() => ids.map((id) => closeOneBall(ctx, owner, id, now, transport)))()
    deliverOfflineOwnerCloseNotices(ctx, outcomes)
    const results = outcomes.map(({ senderNotice: _notice, refused: _refused, ...row }) => row)
    const closed = results.reduce((total, row) => total + row.closed, 0)
    // The batch composes its OWN summary and never borrows the single-id miss
    // template. That template's text hardcodes "closed 0 rows" and expects a
    // request id where the batch could only supply a count, so a drain that
    // WORKED announced "reply/close 3 of 4 closed 0 rows; owner owns no open
    // balls" — a loud false failure on the primary path, fired precisely
    // because the close succeeded.
    const warning = closed === ids.length ? undefined : pendingCloseBatchWarning(owner, ids.length, closed, results)
    return jsonResult({ owner, closed, results, ...(warning ? { warning } : {}) })
  }

  // An empty string reached neither branch — not an array, and length 0 — so
  // it fell through to the plain pending listing: a close that closed nothing
  // and never said so. Refused here, symmetric with the batch's refusal above.
  if (typeof a.close === "string" && a.close.length === 0) {
    return jsonResult({
      error: "tribe.pending: close requires a non-empty request id.",
    })
  }

  const closeId = typeof a.close === "string" && a.close.length > 0 ? a.close : null
  if (closeId) {
    // The evidence-bearing incident exception is independent of offline
    // deadline custody. All ordinary and batch authority stays on its path.
    const transport = ownerTransportObservationProjector(ctx, opts, now, false)
    const authorityRefusal =
      closeEvidence !== undefined && evidenceKind?.request_kind === "incident" && ctx.getName() === CHIEF_SUPERVISOR
        ? undefined
        : pendingCloseAuthorityRefusalResult(ctx, owner, [closeId], now, transport)
    if (authorityRefusal !== undefined) return authorityRefusal
    const refusal = incidentCloseRefusal(ctx, owner, [closeId], closeEvidence)
    if (refusal !== undefined) return jsonResult({ error: refusal })
    const outcome = ctx.db.transaction(() => closeOneBall(ctx, owner, closeId, now, transport, closeEvidence))()
    if (outcome.refused === true) return jsonResult({ error: `tribe.pending: close refused - ${outcome.reason}` })
    deliverOfflineOwnerCloseNotices(ctx, [outcome])
    const warning = outcome.closed === 0 ? pendingCloseMissWarning(ctx, owner, undefined, closeId) : undefined
    // The one query that ASKS ABOUT a ball: a close aimed at a conflicted id
    // carries every fact in its own result (25654), so the CLI can exit
    // non-zero for that ball alone while every list view keeps answering.
    const cause = outcome.closed === 0 ? pendingCloseCause(ctx, outcome.request_id, owner) : undefined
    const conflict = cause?.kind === "settled" ? cause.conflict : undefined
    return jsonResult({
      owner,
      request_id: outcome.request_id,
      closed: outcome.closed,
      ...(outcome.note === undefined ? {} : { note: outcome.note }),
      ...(warning ? { warning } : {}),
      ...(conflict === undefined ? {} : { settlement_conflict: pendingSettlementConflict(conflict) }),
    })
  }

  // Read rows and receipts in one SQLite snapshot. History and emitter reads
  // keep their existing projections; this fact carries no deadline policy.
  const liveRows = () =>
    ctx.db.transaction(() => {
      const rows = all ? allPendingBallsWithContent(ctx, now) : pendingBallsForOwnerWithContent(ctx, owner, now)
      if (rows.length === 0) return rows
      const receipts = takingReceiptsForOpenBalls(ctx, ctx.stmts.selectTakingReceiptsForPendingBalls)
      // `owed` reads the strict receipt match inbox-status and health read, never this zero fallback, so all three agree.
      const strictReceipts = takingReceiptsForOpenBalls(ctx)
      return rows.map((row) => {
        const key = pendingFactKey(row)
        return { ...row, taking_receipt_at_ms: receipts.get(key) ?? null, owed: ballOwed(row, strictReceipts.has(key)) }
      })
    })()

  if (all) {
    const rows = liveRows().filter((row) => staleMs === null || row.age_ms >= staleMs)
    const pending: PendingBallWithOwnerTransport[] = withOwnerTransport(rows)
    const owners = pendingOwnerGroups(pending)
    return jsonResult({
      all: true,
      expired,
      ...(owed ? { owed: true } : {}),
      scope: "all",
      pending,
      owners,
      owner_count: owners.length,
      oldest_age_ms: pending.reduce((oldest, row) => Math.max(oldest, row.age_ms), 0),
      count: pending.length,
    })
  }

  const rows = liveRows().filter((row) => staleMs === null || row.age_ms >= staleMs)
  const pending: PendingBallWithOwnerTransport[] = withOwnerTransport(rows)
  return jsonResult({
    owner,
    expired,
    ...(owed ? { owed: true } : {}),
    pending,
    count: pending.length,
  })
}

type MembershipSessionRow = {
  id: string
  name: string
  launch_id: string | null
  launch_parent_pid: number | null
  updated_at: number
}

type DurableMembershipSessionRow = MembershipSessionRow & {
  launch_id: string
  launch_parent_pid: number
}

/**
 * Project whether a session can read its own inbox. Transport liveness cannot answer this question: a relay can send
 * and heartbeat while unable to read its own canonical inbox. A session reads by the identity token it registered with
 * (its recorded sid); without one it is unavailable (25074 3d-3: the launcher-minted bearer that also counted is gone).
 */
function projectMailboxReadCapability(session: MailboxAuthorityRow): MailboxReadCapability {
  // #30968 F4b: a participant reads its mailbox only while its grant does. Its row records the verifier's last
  // verdict at every protected call; that verdict, not a connected socket, is what this projects (ruling 4).
  if (session.principal_class === "participant") {
    const grant = readParticipantGrant(session.participant_grant)
    if (grant === null || session.identity_sid === null) {
      return {
        state: "unavailable",
        evidence_kind: "observed",
        reason: "participant-grant-unavailable",
        ...(grant === null ? {} : { grant_checked_at: grant.checked_at }),
      }
    }
    return grant.state === "active"
      ? {
          state: "available",
          evidence_kind: "observed",
          reason: "self-mailbox-authority-token",
          grant_checked_at: grant.checked_at,
        }
      : {
          state: "unavailable",
          evidence_kind: "observed",
          reason: `participant-grant-${grant.state}`,
          grant_checked_at: grant.checked_at,
        }
  }
  return session.identity_sid !== null
    ? { state: "available", evidence_kind: "observed", reason: "self-mailbox-authority-token" }
    : { state: "unavailable", evidence_kind: "observed", reason: "self-mailbox-authority-missing" }
}

/** The columns a mailbox-read projection needs. Every reader selects all three, so a participant row is never read
 *  as an ordinary token row because a query left its class out. */
export type MailboxAuthorityRow = {
  readonly identity_sid: string | null
  readonly principal_class: string | null
  readonly participant_grant: string | null
}

export type ParticipantGrantState = "active" | "revoked" | "expired" | "unavailable"
export type ParticipantGrantRecord = {
  readonly state: ParticipantGrantState
  /** ISO time of the verdict this records. */
  readonly checked_at: string
  /** The grant's token expiry (epoch seconds), from the last verified verdict. */
  readonly exp?: number
  readonly reason?: string
}

/** Parse the `participant_grant` column (#30968 F4b); a value outside its shape is invalid state, said loudly. */
export function readParticipantGrant(value: string | null): ParticipantGrantRecord | null {
  if (value === null) return null
  const parsed = JSON.parse(value) as Partial<ParticipantGrantRecord> | null
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    !["active", "revoked", "expired", "unavailable"].includes(parsed.state as string) ||
    typeof parsed.checked_at !== "string"
  ) {
    throw new Error(`sessions.participant_grant holds a value outside its shape: ${value.slice(0, 200)}`)
  }
  return parsed as ParticipantGrantRecord
}

/** Shared by full diagnostics and the cheap status probe; callers supply current registrations only. */
export function projectMailboxReadIssues(
  sessions: readonly {
    readonly name: string
    readonly launch_id: string | null
    readonly launch_parent_pid: number | null
    readonly identity_sid: string | null | undefined
  }[],
): string[] {
  return sessions.flatMap((session) => {
    if (
      classifySessionRegistrationLifetime({
        launchId: session.launch_id,
        launchParentPid: session.launch_parent_pid,
      }) !== "durable-launch"
    ) {
      return []
    }
    if (session.identity_sid === undefined) {
      return [`mailbox read unavailable for ${session.name}: its connected registration has no stored authority record`]
    }
    // Only durable-launch rows reach here, and a participant row is never one (its lifetime is participant-grant).
    return projectMailboxReadCapability({
      identity_sid: session.identity_sid,
      principal_class: null,
      participant_grant: null,
    }).state === "available"
      ? []
      : [
          `mailbox read unavailable for ${session.name}: no verified authority to read its inbox; ` +
            "inspect this session's registration and the configured identity verifier",
        ]
  })
}

/** The "missing-transport" / "exited-not-remounted" shapes returned directly
 *  by `classifyDisconnectedDurableRow` — everything `missing` carries except
 *  `never-registered`, which has no row to draw an identity from (see
 *  `MissingLaunch` and the roster branch of `projectMembershipDiscrepancy`). */
type MissingTransportOrExited =
  | {
      member_id: string
      name: string
      launch_id: string
      launch_parent_pid: number
      state: "missing-transport"
      last_refusal?: RegisterRefusal | null
    }
  | {
      member_id: string
      name: string
      launch_id: string
      launch_parent_pid: number
      state: "exited-not-remounted"
      left_at: string
      last_refusal?: RegisterRefusal | null
    }

/** A missing-transport row whose only transport attempt the daemon refused
 *  for carrying another seat's identity (24767): the seat is not simply
 *  unconnected, its connector was started as someone else. */
type ForeignIdentityMissing = {
  member_id: string
  name: string
  launch_id: string
  launch_parent_pid: number
  state: "foreign-identity-transport"
  foreign_transport: ForeignIdentityTransport
  last_refusal?: RegisterRefusal | null
}

/** Everything `MembershipDiscrepancy.missing` can carry. `never-registered`
 *  is a declared-expected name with no durable row at all (never launched,
 *  or its row was swept) — there is no registration to draw an identity
 *  from, so it carries only the declared name. */
type MissingLaunch = MissingTransportOrExited | ForeignIdentityMissing | { name: string; state: "never-registered" }

type MembershipDiscrepancy = {
  status: "degraded"
  connected_durable_launches: number
  known_durable_launches: number
  /** Roster mode only: the number of declared names hab expects up, and how
   *  many of those have a live transport. `known_durable_launches` and
   *  `connected_durable_launches` keep their pre-declaration meaning (durable
   *  rows minus finished ones, and connected durable rows) in both modes, so
   *  no field changes meaning when a declaration appears. */
  expected_count?: number
  connected_expected_count?: number
  /** Config identity of the hab JSON this roster was loaded from (file mtime), never parse time. */
  roster_loaded_at?: number
  /** The pin file moved on but could not be re-read (24660): these verdicts come
   *  from the roster stamped `roster_loaded_at`, not from the file as it is now. */
  roster_stale?: { error: string; pin_mtime?: number }
  missing_count: number
  missing: MissingLaunch[]
  /** Count of disconnected durable rows classified `finished` alongside this
   *  discrepancy (present only when at least one exists). A finished launch
   *  is history, not degradation, so it never inflates `missing`/`missing_count`/
   *  `known_durable_launches` — it is surfaced here only as a sibling count. */
  finished_count?: number
  /** Count of on-demand (declared `expected: false`) rows sitting quiet
   *  between uses, alongside this discrepancy (present only when at least
   *  one exists, exactly like `finished_count`). Only ever present when a
   *  declared roster was supplied — see `dormant_launches`. */
  dormant_count?: number
  /** Count of undeclared rows whose name shares a family with at least one
   *  declared name (`why: "undeclared-sibling"` — see `DepartedLaunch`),
   *  alongside this discrepancy (present only when at least one exists,
   *  exactly like `finished_count`). Only ever present when a declared
   *  roster was supplied — see `departed_launches`. */
  departed_sibling_count?: number
  /** Count of undeclared rows whose name shares no declared family
   *  (`why: "undeclared-foreign"`), alongside this discrepancy (present
   *  only when at least one exists, exactly like `finished_count`). Only
   *  ever present when a declared roster was supplied — see
   *  `departed_launches`. */
  departed_foreign_count?: number
  meaning: "missing transport does not establish agent absence"
}

/**
 * A disconnected durable launch whose last-transport-disconnect departure fact
 * (`event.session.left`, selected by `ref = member_id`) is at or after the
 * registration row's own `updated_at` — i.e. the departure was the LAST thing
 * that happened to that row, not something it later re-registered past. This
 * is history, never a degraded seat
 * (@ag/tribe/tribe-membership-projection-counts-permanent-history-as-degraded).
 * Reached both with no declared roster and with one that declares the name
 * on-demand (`expected: false`) — a launch hab pages once and never remounts
 * finishes exactly like one nobody ever declared.
 */
type FinishedLaunch = {
  member_id: string
  name: string
  launch_id: string
  launch_parent_pid: number
  state: "finished"
  left_at: string
}

/**
 * A declared on-demand (`expected: false`) row sitting quiet between uses:
 * hab pages it once on a crash and never remounts it, so silence here is by
 * design, not degradation and not history. Reached only when a declared
 * roster names this row's identity `expected: false` and its departure
 * fact (if any) never settled — see `classifyDisconnectedDurableRow`.
 * `tribe.health` never lists these rows, only their sibling count
 * (`dormant_count`); `tribe.members` lists them under `dormant_launches`.
 */
type DormantLaunch = {
  member_id: string
  name: string
  launch_id: string
  launch_parent_pid: number
  state: "dormant"
  /** ISO of the row's own `updated_at` — when it was last known registered,
   *  independent of whether any departure fact exists. */
  last_seen: string
  /** ISO of the newest keyed `event.session.left` fact for this row, when
   *  one exists — regardless of its reason or freshness relative to
   *  `updated_at` (a dormant row is quiet-by-design either way, so this is
   *  informational, never a classification input). */
  left_at?: string
  /** That fact's `reason`, when it carries one and one exists — any reason,
   *  not only `harness-exited` (e.g. `transport-closed`). */
  reason?: string
}

/**
 * A disconnected durable row whose name is absent from the declared roster
 * entirely — nothing expects it up, so it is neither a discrepancy nor
 * quiet-by-design, just history nobody was watching. Reached only when a
 * declared roster is supplied and does not name this row's identity at all.
 * `tribe.health` never lists these rows, only their sibling/foreign counts
 * (`departed_sibling_count` / `departed_foreign_count`, see `why` below);
 * `tribe.members` lists them under `departed_launches`.
 *
 * `why` says which of two things an undeclared name is likely to be, so an
 * operator doesn't mistake a genuine probe/subagent for a real seat that
 * fell out of the roster by mistake:
 *   - `"undeclared-sibling"`: the name's family (the part before its LAST
 *     `/`, or the whole name when it has none) matches the family of at
 *     least one declared name — a name in a declared family that is itself
 *     undeclared was either retired on purpose or dropped by mistake; check
 *     the declaration.
 *   - `"undeclared-foreign"`: no declared name shares its family — nothing
 *     in the roster's vocabulary claims this name at all, so it is more
 *     likely a probe, a test, or an ad-hoc session.
 */
type DepartedLaunch = {
  member_id: string
  name: string
  launch_id: string
  launch_parent_pid: number
  state: "departed"
  /** ISO of the row's own `updated_at` — when it was last known registered,
   *  independent of whether any departure fact exists. */
  last_seen: string
  /** ISO of the newest keyed `event.session.left` fact for this row, when
   *  one exists — regardless of its reason or freshness relative to
   *  `updated_at` (undeclared rows are `departed` either way, so this is
   *  informational, never a classification input). */
  left_at?: string
  /** That fact's `reason`, when it carries one and one exists. */
  reason?: string
  why: "undeclared-sibling" | "undeclared-foreign"
}

/** The part of a name before its LAST `/`, or the whole name when it has
 *  none — `@dev/0`'s family is `@dev`, `session 1`'s family is `session 1`
 *  itself. Used only to decide `DepartedLaunch.why`. */
function nameFamily(name: string): string {
  const slash = name.lastIndexOf("/")
  return slash === -1 ? name : name.slice(0, slash)
}

/** An undeclared name is a `"sibling"` when its family matches at least one
 *  DECLARED name's family (whether that name is expected or on-demand — the
 *  declaration's vocabulary is what matters, not any one row's policy),
 *  otherwise `"foreign"`. See `DepartedLaunch.why`. */
function classifyUndeclaredWhy(name: string, roster: DeclaredRoster): "undeclared-sibling" | "undeclared-foreign" {
  const family = nameFamily(name)
  for (const declaredName of roster.byName.keys()) {
    if (nameFamily(declaredName) === family) return "undeclared-sibling"
  }
  return "undeclared-foreign"
}

/** The `last_seen`/`left_at`/`reason` fields shared by `DormantLaunch` and
 *  `DepartedLaunch`: `last_seen` is unconditional (the row's own
 *  `updated_at`); `left_at`/`reason` are informational only, populated from
 *  the row's newest keyed fact when ONE EXISTS — any reason, not only
 *  `harness-exited`, and regardless of freshness relative to `updated_at`.
 *  Neither class is a classification gated by fact terminality, so nothing
 *  here re-derives `settled`. */
function describeDepartureActivity(
  row: { updated_at: number },
  fact: { ts: number; content: string } | null,
): { last_seen: string; left_at?: string; reason?: string } {
  const reason = fact !== null ? sessionLeftReason(fact) : undefined
  return {
    last_seen: new Date(row.updated_at).toISOString(),
    ...(fact !== null ? { left_at: new Date(fact.ts).toISOString() } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
  }
}

/** Newest `event.session.left` fact for a member id, or null when none was
 *  ever journaled (either retention tier) — bun:sqlite's `.get()` reports
 *  "no row" as `null`, never `undefined`, so callers must not narrow on
 *  `!== undefined` (that let a real `null` through to a `.ts` read once
 *  already, caught by the "vanished" and "restart" tests). Injected so the
 *  projection stays a pure function of its inputs in tests. */
type SessionLeftFactReader = (row: { id: string; name: string }) => { ts: number; content: string } | null

/**
 * Newest keyed departure fact (`ref = member_id`) for a registration row.
 * Facts written before `session.left` carried keys and a reason cannot be
 * tied to a row or say why the socket closed, so they are never evidence.
 */
function readSessionLeftFact(
  ctx: TribeContext,
  row: { id: string; name: string },
): { ts: number; content: string } | null {
  type Fact = { ts: number; content: string }
  const live = ctx.stmts.selectNewestSessionLeftFactLive.get({ $member_id: row.id }) as Fact | null
  const archived = ctx.stmts.selectNewestSessionLeftFactArchived.get({ $member_id: row.id }) as Fact | null
  if (archived === null) return live
  if (live === null) return archived
  // Equal timestamps are the same fact seen in both tiers; the live copy is
  // the one a later re-tier would keep, so it wins the tie.
  return archived.ts > live.ts ? archived : live
}

/**
 * Health-only reader (#43526, @cto 89b0a458). With a declared roster an
 * undeclared durable row is always `departed`, and health never surfaces the
 * `left_at`/`reason` its fact would dress (the departed lists are members-only).
 * So health skips that read entirely; `tribe.members` keeps it. Nothing the
 * fact could say moves an undeclared row out of `departed`, so the state,
 * the counts and every sibling/foreign count stay identical.
 */
function readSessionLeftFactForHealth(
  ctx: TribeContext,
  row: { id: string; name: string },
  roster: DeclaredRoster | undefined,
): { ts: number; content: string } | null {
  if (roster !== undefined && !roster.byName.has(row.name)) return null
  return readSessionLeftFact(ctx, row)
}

/** The fact's `reason`, when it carries one; a fact without a reason is a
 *  socket close and nothing more. */
function sessionLeftReason(fact: { content: string }): unknown {
  try {
    const parsed = JSON.parse(fact.content) as { reason?: unknown }
    return parsed.reason
  } catch {
    return undefined
  }
}

/**
 * `<name>-dead-<8 hex>` is the daemon's own takeover tombstone (see the
 * rename below and `sweepDeadSessionRows` in session.ts): a registration the
 * daemon itself evicted on positive evidence and later deletes. It is
 * history by construction, never a seat whose transport is missing.
 */
function isTakeoverTombstoneName(name: string): boolean {
  return /-dead-[0-9a-f]{8}$/.test(name)
}

/**
 * The launch ids a currently-connected session holds. `launch_id` is
 * `providerLaunchId::persona` (wire `persona-launch-identity.ts`), so it names
 * one seat of one provider launch — two rows sharing it are the same seat
 * registered twice, never two different seats.
 */
function activeLaunchIdSet(rows: readonly MembershipSessionRow[], activeIds: ReadonlySet<string>): Set<string> {
  const launchIds = new Set<string>()
  for (const row of rows) {
    if (!activeIds.has(row.id)) continue
    if (typeof row.launch_id === "string" && row.launch_id.length > 0) launchIds.add(row.launch_id)
  }
  return launchIds
}

function latestDisconnectedSessionRows<T extends MembershipSessionRow>(
  rows: readonly T[],
  activeIds: ReadonlySet<string>,
): T[] {
  const activeNames = new Set(rows.filter((row) => activeIds.has(row.id)).map((row) => row.name))
  // A seat that comes back while its old row still holds the name registers
  // under an auto-suffixed name (session.ts `registerSession`), so the name
  // check alone leaves the old row standing forever as a phantom wedge — 21
  // of 23 durable launches read as a fleet outage that was not happening.
  // A LIVE claimant for the same launch id is positive evidence that the old
  // registration was replaced. This never concludes absence from a missing
  // transport; it concludes supersession from a present one.
  const supersededLaunchIds = activeLaunchIdSet(rows, activeIds)
  const latestByName = new Map<string, T>()
  for (const row of rows) {
    if (activeIds.has(row.id) || activeNames.has(row.name)) continue
    if (typeof row.launch_id === "string" && supersededLaunchIds.has(row.launch_id)) continue
    const previous = latestByName.get(row.name)
    if (previous === undefined || row.updated_at > previous.updated_at) latestByName.set(row.name, row)
  }
  return [...latestByName.values()]
}

function projectDisconnectedSessionRows<T extends MembershipSessionRow>(
  rows: readonly T[],
  activeIds: ReadonlySet<string>,
): { diagnostic: T[]; anonymousDurable: T[] } {
  const diagnostic: T[] = []
  const anonymousDurable: T[] = []
  for (const row of latestDisconnectedSessionRows(rows, activeIds)) {
    if (isDurableMembershipSessionRow(row) && isUnidentifiedSessionName(row.name)) {
      anonymousDurable.push(row)
    } else {
      diagnostic.push(row)
    }
  }
  return { diagnostic, anonymousDurable }
}

type MembershipProjection = {
  discrepancy: MembershipDiscrepancy | undefined
  /** Every disconnected durable row classified `finished` this call, whether
   *  or not a discrepancy is present. `tribe.members` surfaces these under a
   *  top-level `finished_launches`; `tribe.health` deliberately drops them —
   *  see the call sites. */
  finished: FinishedLaunch[]
  /** Every disconnected durable row classified `dormant` this call. Always
   *  empty with no declared roster. `tribe.members` surfaces these under a
   *  top-level `dormant_launches`; `tribe.health` deliberately drops them —
   *  see the call sites. */
  dormant: DormantLaunch[]
  /** Every disconnected durable row classified `departed` this call. Always
   *  empty with no declared roster. `tribe.members` surfaces these under a
   *  top-level `departed_launches`; `tribe.health` deliberately drops them —
   *  see the call sites. */
  departed: DepartedLaunch[]
}

/**
 * Classify one disconnected durable row against its newest `event.session.left`
 * fact (if any) and, when the composing layer declared one, the roster's
 * plain "is this name expected up" boolean.
 *
 * A departure "settles" when the fact says the harness EXITED (a positive
 * reason the adapter announced before closing — a killed adapter, a crash or
 * a daemon restart leaves only `transport-closed`, which is no evidence) AND
 * `ts >= row.updated_at`, so the departure is the LAST thing that happened to
 * that registration. The second condition is the trap
 * (@ag/tribe/tribe-membership-projection-counts-permanent-history-as-degraded):
 * a re-registration under the same id bumps `updated_at` past a stale left
 * fact, and a seat that then vanishes for good with no NEW fact must stay
 * degraded, not silently read as settled.
 *
 * With no declared roster this is exactly the pre-declaration two-way split
 * (`finished` / `missing-transport`). With one, what a settled-or-not
 * departure MEANS depends on whether the roster expects the name up:
 *   - expected (`expected: true`): settled -> `missing` state
 *     `exited-not-remounted` (hab was supposed to remount it and didn't);
 *     otherwise -> `missing-transport`. Either way it is a live discrepancy —
 *     an expected seat with no live transport is missing regardless of why.
 *   - on-demand (`expected: false`): settled -> `finished` (by design,
 *     identical to the no-roster case); otherwise -> `dormant` (quiet
 *     between uses — a crash page is hab's, once, never a discrepancy).
 *   - undeclared (absent from the roster entirely): always `departed`,
 *     regardless of the fact — nothing expects the name up, so it is history
 *     nobody was watching.
 */
function classifyDisconnectedDurableRow(
  row: DurableMembershipSessionRow,
  getSessionLeftFact: SessionLeftFactReader,
  roster: DeclaredRoster | undefined,
): FinishedLaunch | DormantLaunch | DepartedLaunch | MissingTransportOrExited {
  const fact = getSessionLeftFact(row)
  const settled = fact !== null && isTerminalSessionLeftReason(sessionLeftReason(fact)) && fact.ts >= row.updated_at
  const leftAt = settled ? new Date((fact as { ts: number }).ts).toISOString() : undefined
  const identity = {
    member_id: row.id,
    name: row.name,
    launch_id: row.launch_id,
    launch_parent_pid: row.launch_parent_pid,
  }

  if (roster === undefined) {
    return leftAt !== undefined
      ? { ...identity, state: "finished", left_at: leftAt }
      : { ...identity, state: "missing-transport" }
  }

  const expected = roster.byName.get(row.name)
  if (expected === undefined) {
    // Undeclared: `departed` regardless of the fact — nothing expects this
    // name up, so `left_at`/`reason` are informational only, never gated by
    // `settled` (an undeclared row is never "missing" no matter how fresh a
    // transport-closed fact is).
    return {
      ...identity,
      state: "departed",
      ...describeDepartureActivity(row, fact),
      why: classifyUndeclaredWhy(row.name, roster),
    }
  }
  if (!expected) {
    // On-demand: a settled harness exit is `finished` (by design); anything
    // else is `dormant`, quiet between uses, carrying the same informational
    // last_seen / left_at / reason a departed row does.
    return leftAt !== undefined
      ? { ...identity, state: "finished", left_at: leftAt }
      : { ...identity, state: "dormant", ...describeDepartureActivity(row, fact) }
  }
  // expected === true: hab expects this name up.
  return leftAt !== undefined
    ? { ...identity, state: "exited-not-remounted", left_at: leftAt }
    : { ...identity, state: "missing-transport" }
}

function projectMembershipDiscrepancy(
  rows: readonly MembershipSessionRow[],
  activeIds: ReadonlySet<string>,
  disconnectedRows: readonly MembershipSessionRow[],
  retiredNames: ReadonlySet<string>,
  getSessionLeftFact: SessionLeftFactReader,
  roster: DeclaredRoster | undefined,
  getForeignIdentityTransport?: (sessionId: string) => ForeignIdentityTransport | undefined,
  getLastRefusal?: (sessionId: string) => RegisterRefusal | undefined,
): MembershipProjection {
  const missing: MissingLaunch[] = []
  const finished: FinishedLaunch[] = []
  const dormant: DormantLaunch[] = []
  const departed: DepartedLaunch[] = []
  for (const row of disconnectedRows) {
    if (!isDurableMembershipSessionRow(row)) continue
    if (isTakeoverTombstoneName(row.name)) continue
    const classified = classifyDisconnectedDurableRow(row, getSessionLeftFact, roster)
    if (classified.state === "finished") finished.push(classified)
    else if (classified.state === "dormant") dormant.push(classified)
    else if (classified.state === "departed") departed.push(classified)
    else {
      const foreignTransport =
        classified.state === "missing-transport" ? getForeignIdentityTransport?.(row.id) : undefined
      // 29686 (@cto ruling 3): EVERY missing entry carries the last refusal, the settled exit included —
      // it is the only server-refusing evidence left now that the seat's own stderr record has no live
      // writer. The foreign shape keeps `foreign_transport` and gains this beside it (ruling 1).
      // Rollout (@cto): the key is written on every entry, `null` when this daemon holds no refusal, so a reader can
      // tell "the daemon says it holds none" from "this daemon predates the field". The second is indeterminate
      // evidence, and an absent key must never be read as a dropped bridge.
      const lastRefusal = getLastRefusal?.(row.id)
      const withRefusal: MissingLaunch = { ...classified, last_refusal: lastRefusal ?? null }
      missing.push(
        foreignTransport === undefined
          ? withRefusal
          : { ...withRefusal, state: "foreign-identity-transport", foreign_transport: foreignTransport },
      )
    }
  }

  // The durable-row counts mean the same thing with and without a declaration.
  // Superseded rows are excluded from the denominator, or a seat that
  // re-registered under an auto-suffixed name counts as two known launches and
  // reports "1 of 2 connected" about one live seat.
  const supersededLaunchIds = activeLaunchIdSet(rows, activeIds)
  const durableRows = rows
    .filter(isDurableMembershipSessionRow)
    .filter((row) => !isUnidentifiedSessionName(row.name))
    .filter((row) => activeIds.has(row.id) || !supersededLaunchIds.has(row.launch_id))
    .filter((row) => activeIds.has(row.id) || !retiredNames.has(row.name))
    .filter((row) => activeIds.has(row.id) || !isTakeoverTombstoneName(row.name))
  const finishedIds = new Set(finished.map((row) => row.member_id))
  // A finished row is retired from the "known" denominator too — it is not
  // counted as missing anything, and it is not double-counted against a live
  // successor row that happens to share its name (the restart case: the old
  // launch's id is excluded here while the new launch's own row, active or
  // not, is judged on its own merits).
  const knownNames = new Set(durableRows.filter((row) => !finishedIds.has(row.id)).map((row) => row.name))
  const connectedNames = new Set(durableRows.filter((row) => activeIds.has(row.id)).map((row) => row.name))

  if (roster !== undefined) {
    // The declaration adds a second denominator beside the durable rows: a
    // declared-expected name with NO durable row at all (never launched, or
    // its row was swept) is missing by omission — the loop above never
    // visits it because there is no row to visit.
    const registeredNames = new Set(rows.filter(isDurableMembershipSessionRow).map((row) => row.name))
    for (const name of roster.expectedNames) {
      if (!registeredNames.has(name)) missing.push({ name, state: "never-registered" })
    }
    const connectedExpectedNames = new Set(
      rows.filter((row) => activeIds.has(row.id) && roster.expectedNames.has(row.name)).map((row) => row.name),
    )
    const departedSiblingCount = departed.filter((row) => row.why === "undeclared-sibling").length
    const departedForeignCount = departed.filter((row) => row.why === "undeclared-foreign").length
    // A roster that could not follow its pin file cannot vouch for an all-clear either.
    if (missing.length === 0 && roster.stale === undefined) {
      return { discrepancy: undefined, finished, dormant, departed }
    }
    return {
      discrepancy: {
        status: "degraded",
        connected_durable_launches: connectedNames.size,
        known_durable_launches: knownNames.size,
        expected_count: roster.expectedNames.size,
        connected_expected_count: connectedExpectedNames.size,
        ...(roster.loadedAt === undefined ? {} : { roster_loaded_at: roster.loadedAt }),
        ...(roster.stale === undefined
          ? {}
          : {
              roster_stale: {
                error: roster.stale.error,
                ...(roster.stale.pinMtime === undefined ? {} : { pin_mtime: roster.stale.pinMtime }),
              },
            }),
        missing_count: missing.length,
        missing,
        ...(finished.length > 0 ? { finished_count: finished.length } : {}),
        ...(dormant.length > 0 ? { dormant_count: dormant.length } : {}),
        ...(departedSiblingCount > 0 ? { departed_sibling_count: departedSiblingCount } : {}),
        ...(departedForeignCount > 0 ? { departed_foreign_count: departedForeignCount } : {}),
        meaning: "missing transport does not establish agent absence",
      },
      finished,
      dormant,
      departed,
    }
  }

  if (missing.length === 0) return { discrepancy: undefined, finished, dormant, departed }
  return {
    discrepancy: {
      status: "degraded",
      connected_durable_launches: connectedNames.size,
      known_durable_launches: knownNames.size,
      missing_count: missing.length,
      missing,
      ...(finished.length > 0 ? { finished_count: finished.length } : {}),
      meaning: "missing transport does not establish agent absence",
    },
    finished,
    dormant,
    departed,
  }
}

function isDurableMembershipSessionRow(row: MembershipSessionRow): row is DurableMembershipSessionRow {
  return (
    classifySessionRegistrationLifetime({
      launchId: row.launch_id,
      launchParentPid: row.launch_parent_pid,
    }) === "durable-launch"
  )
}

/**
 * One stored session row's transport, as `tribe members` projects it. A
 * managed seat's launch-scoped inbox read reports its own transport through
 * this same projection (G9 P0 row 7), so the two can never disagree.
 *
 * A registry entry can outlive the process it names — a dead transport
 * adapter, a session mid-restart whose old socket hasn't been pruned yet — so
 * BOTH `transport_state` and `alive` must be confirmed with a pid probe at read
 * time, never read off transport-registry presence alone. Registry presence
 * stays visible as `transport_registered`; it just no longer speaks for the
 * transport. Disconnected rows are deliberately NOT pid-probed: a DB-stored pid
 * is reusable and proves nothing once the transport is gone (session.ts
 * `isPidAlive` docstring) — transport_connected=false already yields
 * alive=false.
 */
export function projectSessionRowTransport(
  row: {
    readonly id: string
    readonly name: string
    readonly updated_at: number
    readonly delivery: string
  } & MailboxAuthorityRow,
  activeIds: ReadonlySet<string>,
  activeInfo: readonly ActiveSessionInfo[],
  mailbox: {
    readonly stmts: TribeContext["stmts"]
    readonly hasLiveWaiter: ((session: string) => boolean) | undefined
  },
  foreignIdentityTransport?: ForeignIdentityTransport,
): {
  readonly active: ActiveSessionInfo | undefined
  readonly transportPids: number[]
  readonly agentPid: number | null
  readonly evidence: SessionTransportEvidence
} {
  const active = activeInfo.find((session) => session.id === row.id)
  const transportPids = active?.transportPids ?? []
  const agentPid = active ? (active.launchParentPid ?? active.pid) : null
  const transportConnected = activeIds.has(row.id)
  const now = Date.now()
  const evidence = projectSessionTransportEvidence({
    transportConnected,
    transportPids,
    agentPid,
    lastSeenSec: Math.round((now - row.updated_at) / 1000),
    probe: (pid) => (pidStillAlive(pid) ? "live" : "dead"),
    foreignIdentityTransport: foreignIdentityTransport !== undefined,
    consumers: observeMailboxConsumers({
      pushTransportPids: active?.pushTransportPids ?? [],
      probe: (pid) => (pidStillAlive(pid) ? "live" : "dead"),
      ownerWaiting: mailbox.hasLiveWaiter?.(row.name) === true,
    }),
    mailboxReadable: projectMailboxReadCapability(row).state === "available",
    lastMailboxReadAt: readLastMailboxReadAt(mailbox.stmts, row.name),
    now,
  })
  return { active, transportPids, agentPid, evidence }
}

/**
 * 29162 — the `tribe members` headline. The reply's `sessions` array lists only
 * CONNECTED rows, so on 2026-10-13 eight seats with no transport sat invisible
 * beside it: a reader counted the connected rows and concluded "0 NOT connected"
 * while `membership_discrepancy.missing` held eight names. Whenever durable
 * launches have no transport, the reply must SAY SO at the top — by count and by
 * name — so the missing seats are not a detail only a careful reader finds.
 */
function membersDiscrepancyHeadline(d: MembershipDiscrepancy): string {
  const scope =
    d.expected_count === undefined
      ? `${d.connected_durable_launches}/${d.known_durable_launches} known launches connected`
      : `${d.connected_expected_count ?? d.connected_durable_launches}/${d.expected_count} expected seats connected`
  const names = d.missing.map((row) => row.name).join(", ")
  return `tribe members: ${d.missing_count} MISSING (no transport) — ${scope}; missing: ${names}`
}

function handleSessions(ctx: TribeContext, a: ToolArgs, opts: HandlerOpts): ToolResult {
  // Membership is sourced from the `room_members` table (Matrix-shape, see
  // km-tribe.matrix-shape). Today every project has exactly one default room
  // and registerSession() populates the join row, so this is functionally a
  // no-op vs the prior `clients` Map sweep — but it exercises the schema so
  // the table stops being inert. Liveness still comes from the daemon's
  // in-memory clients Map (no DB-level tri-state).
  const activeIds = opts.getActiveSessionIds()
  const activeInfo = opts.getActiveSessionInfo()
  const retiredNames = opts.retiredNames ?? new Set<string>()
  // Sessions are read directly. This used to INNER JOIN room_members, which
  // filtered the roster to sessions holding a membership row — and since every
  // session was auto-joined at register, the filter matched everything and was
  // a no-op that had become load-bearing by accident. Deleting the auto-join
  // without this would have blinded `tribe members`: new sessions would have no
  // membership row and the join would drop them. The DISTINCT went with it; it
  // existed only to collapse a session appearing once per room.
  const rows = ctx.db
    .prepare(`
      SELECT s.id, s.name, s.role, s.domains, s.pid, s.cwd,
        s.claude_session_id, s.claude_session_name, s.started_at, s.updated_at,
        s.account, s.provider, s.identity_sid, s.launch_id, s.launch_parent_pid, s.delivery,
        s.adapter_exit_record, s.principal_class, s.participant_grant
      FROM sessions s
      ORDER BY s.started_at, s.id
    `)
    .all() as Array<{
    id: string
    name: string
    role: string
    domains: string
    pid: number
    cwd: string
    claude_session_id: string | null
    claude_session_name: string | null
    started_at: number
    updated_at: number
    account: string | null
    provider: string | null
    identity_sid: string | null
    launch_id: string | null
    launch_parent_pid: number | null
    delivery: "push" | "pull"
    adapter_exit_record: string | null
    principal_class: string | null
    participant_grant: string | null
  }>

  const observedAt = Date.now()
  const roster = opts.getExpectedMembers?.()
  const registrationStates = new Map(
    rows.map((row) => {
      const classification = isDurableMembershipSessionRow(row)
        ? classifyDisconnectedDurableRow(row, (r) => readSessionLeftFact(ctx, r), roster)
        : undefined
      return [row.id, classification] as const
    }),
  )
  // Transport absence does not remove an addressable durable registration.
  // Keep connected siblings; add only the latest nonfinished registration of
  // each otherwise absent name. All adds history without asserting life.
  const representedNames = new Set(rows.filter((row) => activeIds.has(row.id)).map((row) => row.name))
  const retainedIds = new Set<string>()
  for (const row of [...rows].reverse()) {
    const state = registrationStates.get(row.id)?.state
    if (representedNames.has(row.name) || retiredNames.has(row.name) || !isDurableMembershipSessionRow(row)) continue
    if (state === "finished" || state === "exited-not-remounted" || state === "departed") continue
    representedNames.add(row.name)
    retainedIds.add(row.id)
  }
  const visibleRows = a.all ? rows : rows.filter((row) => activeIds.has(row.id) || retainedIds.has(row.id))
  const mailboxReadAt = new Map(
    [...new Set(visibleRows.map((row) => row.name))].map((name) => [name, readLastMailboxReadAt(ctx.stmts, name)]),
  )

  // Build parent map: first session per claudeSessionId is the parent, rest are sub-agents
  const parentMap = new Map<string, string>()
  for (const r of visibleRows) {
    if (!r.claude_session_id) continue
    if (!parentMap.has(r.claude_session_id)) {
      parentMap.set(r.claude_session_id, r.name)
    }
  }

  const sessions = visibleRows.map((r) => {
    const parent = r.claude_session_id ? parentMap.get(r.claude_session_id) : undefined
    const foreignTransport = opts.getForeignIdentityTransport?.(r.id)
    const lastRefusal = opts.getLastRefusal?.(r.id)
    const active = activeInfo.find((session) => session.id === r.id)
    const transportPids = active?.transportPids ?? []
    const consumers = observeMailboxConsumers({
      pushTransportPids: active?.pushTransportPids ?? [],
      probe: (pid) => (pidStillAlive(pid) ? "live" : "dead"),
      ownerWaiting: opts.inboxWait?.hasLiveWaiter(r.name) === true,
    })
    const evidence = projectSessionTransportState({
      transportConnected: activeIds.has(r.id),
      transportPidsAlive: transportPids.length === 0 || transportPids.some((pid) => pidStillAlive(pid)),
      foreignIdentityTransport: foreignTransport !== undefined,
    })
    const protocolVersions = active?.protocolVersions ?? []
    const readAt = mailboxReadAt.get(r.name) ?? null
    const registrationState = registrationStates.get(r.id)?.state
    return {
      member_id: r.id,
      name: r.name,
      role: r.role,
      domains: parseDomains(r.domains),
      launch_id: r.launch_id,
      registration: {
        source: isDurableMembershipSessionRow(r) ? "durable-launch" : "connection",
        state:
          registrationState === "finished" || registrationState === "exited-not-remounted" ? "finished" : "registered",
        registered_at_ms: r.started_at,
      },
      delivery: r.delivery,
      consumers,
      transport_pids: transportPids,
      protocol_versions: protocolVersions,
      version_state:
        protocolVersions.length === 0
          ? "version-unknown"
          : protocolVersions.some((version) => version < TRIBE_PROTOCOL_VERSION)
            ? "version-degraded"
            : "current",
      cwd: r.cwd,
      claude_session_id: r.claude_session_id,
      claude_session_name: r.claude_session_name,
      mailbox_read_capability: projectMailboxReadCapability(r),
      mailbox_progress:
        readAt === null
          ? {
              state: "unobserved",
              scope: "mailbox-name",
              observed_at_ms: observedAt,
              last_attention_read_at_ms: null,
              last_attention_read_age_ms: null,
              reason: "no-canonical-read-receipt",
            }
          : {
              state: "observed",
              scope: "mailbox-name",
              observed_at_ms: observedAt,
              last_attention_read_at_ms: readAt,
              last_attention_read_age_ms: Math.max(0, observedAt - readAt),
            },
      // 25074 3b — how the daemon knows this session is who it says: verified (its identity token) or claimed (its name
      // alone). A facet, never an exit code.
      authority: sessionAuthority(r),
      transport_registered: evidence.transport_registered,
      transport_state: evidence.transport_state,
      // The owner here is the connector process, never the agent.
      owner_state: evidence.owner_state,
      transport_reason: evidence.transport_reason,
      transport_observed_at_ms: observedAt,
      uptime_min: Math.round((Date.now() - r.started_at) / 60_000),
      last_seen_sec: Math.round((Date.now() - r.updated_at) / 1000),
      parent: parent && parent !== r.name ? parent : undefined,
      // @km/infra/15641 Phase 1 — surface per-session account/provider
      // (omit when null so the output stays compact for sessions that
      // weren't spawned through ag).
      ...(r.account ? { account: r.account } : {}),
      ...(r.provider ? { provider: r.provider } : {}),
      // G9 P0 row 7 — the file where this launch's plugin supervisor appends
      // one line per adapter exit; present only for a supervised adapter.
      ...(r.adapter_exit_record ? { adapter_exit_record: r.adapter_exit_record } : {}),
      // 24767 — the transport the daemon refused for this seat: it presented
      // this seat's authority under another seat's name and launch.
      ...(foreignTransport ? { foreign_transport: foreignTransport } : {}),
      // 29686 — the daemon's last register refusal for this session: the only server-refusing
      // evidence on the wire now that the seat's own stderr record has no live writer.
      ...(lastRefusal ? { last_refusal: lastRefusal } : {}),
    } satisfies MemberObservation
  })
  const disconnected = projectDisconnectedSessionRows(rows, activeIds)
  const diagnosticDisconnected = disconnected.diagnostic.filter((row) => !retiredNames.has(row.name))
  const membership = projectMembershipDiscrepancy(
    rows,
    activeIds,
    diagnosticDisconnected,
    retiredNames,
    (row) => readSessionLeftFact(ctx, row),
    roster,
    opts.getForeignIdentityTransport,
    opts.getLastRefusal,
  )
  // Connected rows whose name the roster never mentions at all — probes,
  // subagents, anything not in hab's persona table. Fine to be connected,
  // just not a name the declaration can account for; never a discrepancy
  // signal and never surfaced by tribe.health (see handleHealth).
  const unexpectedConnected =
    roster === undefined
      ? []
      : [...new Set(rows.filter((row) => activeIds.has(row.id) && !roster.byName.has(row.name)).map((row) => row.name))]
  // Internal health projections keep their process identity; the public
  // members envelope contains registration and connector facts only.
  const registrationFact = (row: MissingLaunch | FinishedLaunch | DormantLaunch | DepartedLaunch) => {
    if (!("launch_parent_pid" in row)) return row
    const { launch_parent_pid: _supervisorPid, ...fact } = row
    return fact
  }
  return jsonResult({
    schema: "tribe-members/2",
    sessions,
    ...(membership.discrepancy === undefined
      ? {}
      : {
          // Name missing transports separately; sessions also retains otherwise absent names' latest nonfinished registrations.
          headline: membersDiscrepancyHeadline(membership.discrepancy),
          membership_discrepancy: {
            ...membership.discrepancy,
            missing: membership.discrepancy.missing.map(registrationFact),
          },
        }),
    // History, not alarm: a finished launch never sets membership_discrepancy
    // on its own, but stays visible here so a seat's past is not erased along
    // with its old "degraded" noise (@ag/tribe/tribe-membership-projection-
    // counts-permanent-history-as-degraded). Omitted (not `[]`) when empty.
    ...(membership.finished.length > 0 ? { finished_launches: membership.finished.map(registrationFact) } : {}),
    // Declared-roster-only, both omitted (not `[]`) when empty: a quiet
    // on-demand seat and an undeclared departed one are neither alarms, but
    // an operator reading tribe.members should still be able to find them.
    ...(membership.dormant.length > 0 ? { dormant_launches: membership.dormant.map(registrationFact) } : {}),
    ...(membership.departed.length > 0 ? { departed_launches: membership.departed.map(registrationFact) } : {}),
    ...(unexpectedConnected.length > 0 ? { unexpected_connected: unexpectedConnected } : {}),
  })
}

function handleRename(
  ctx: TribeContext,
  a: ToolArgs,
  opts: {
    userRenamed: boolean
    setUserRenamed: (v: boolean) => void
    /** Participating sessions, used only for user-facing member projections. */
    getActiveSessionIds: () => Set<string>
    /** All connected transports, used to authorize destructive name reclaim. */
    hasActiveTransport: (sessionId: string) => boolean
    /** Optional: opportunistic socket wakeup after a name-claim replay rewind. */
    notifyWakeupForReplay?: (sessionId: string, claimedName: string, targetConnId?: string) => void
  },
): ToolResult {
  const newName = a.new_name as string
  const storedName = ctx.getName()
  const dbRow = ctx.db.prepare("SELECT name FROM sessions WHERE id = $id").get({ $id: ctx.sessionId }) as {
    name: string
  } | null
  const dbName = dbRow?.name ?? storedName

  if (storedName === newName && dbName === newName) {
    return jsonResult({ renamed: false, name: storedName })
  }
  const nameError = validateName(newName)
  if (nameError) {
    return jsonResult({ error: nameError })
  }
  // Check if name is taken. If the holder is a non-active (dead / disconnected)
  // session, reclaim the name — tombstone the old row so journaled messages
  // stay addressable (recipient column still points at the old id) but the
  // unique `name` column is freed. See km-bearly.tribe-session-resume F1-B.
  const existing = ctx.stmts.checkNameTaken.get({ $name: newName, $session_id: ctx.sessionId }) as
    | { id: string }
    | undefined
  if (existing) {
    const selfRow = ctx.db.prepare("SELECT pid FROM sessions WHERE id = $id").get({ $id: ctx.sessionId }) as {
      pid: number
    } | null
    const selfPid = selfRow?.pid ?? 0
    const existingRow = ctx.db
      .prepare("SELECT pid, updated_at FROM sessions WHERE id = $id")
      .get({ $id: existing.id }) as { pid: number; updated_at: number } | null
    const existingPid = existingRow?.pid ?? 0
    const holderIsActive = opts.hasActiveTransport(existing.id)
    const isDifferentLiveProcess =
      existingPid > 0 && (selfPid === 0 || existingPid !== selfPid) && pidStillAlive(existingPid)
    // Rename decides on transport + pid, never on reconnect grace: the registry's
    // grace also covers daemon-startup adoption, where every row is protected, so
    // consulting it would refuse a legitimate reclaim of a dead holder's name
    // (34069 — this hook was never wired in production and stays out).
    const holderIsAlive = holderIsActive || isDifferentLiveProcess
    if (holderIsAlive) {
      const activeIds = opts.getActiveSessionIds()
      const existing_names = listActiveSessionNames(ctx, activeIds)
      return jsonResult({ error: `Name "${newName}" is already taken`, existing_names })
    }
    // Tombstone the dead holder's name so the current session can claim it.
    // Format: `<name>-dead-<8-char-id-prefix>` — deterministic, preserves the
    // old row (message journal stays valid), avoids collisions between
    // multiple sequential reclaims.
    const tombstoneName = `${newName}-dead-${existing.id.slice(0, 8)}`
    ctx.db
      .prepare("UPDATE sessions SET name = $tomb, updated_at = $now WHERE id = $id")
      .run({ $tomb: tombstoneName, $now: Date.now(), $id: existing.id })
    log.info?.(`reclaimed name "${newName}" from dead session ${existing.id} (tombstoned as "${tombstoneName}")`)
  }
  const oldName = dbName
  // A rename is the same session (same pid, same socket, same ctx.sessionId).
  // The tribe-wire daemon is role-agnostic (F12) — there is no chief claim to
  // carry across the rename, so a rename can no longer flap a coordination
  // identity. Chief-ness is an L3 fact (the `@chief` bead lease).
  ctx.stmts.renameSession.run({ $new_name: newName, $session_id: ctx.sessionId, $now: Date.now() })
  ctx.setName(newName)
  opts.setUserRenamed(true) // Explicit rename — name is now sticky, won't be overridden
  // 21454, #43635: the row's name IS the label; a reconnect finds this row by its launch and keeps it.
  // Attention-mailbox recovery (19442, 21757): the mailbox travels with the
  // NAME. Any unacknowledged attention directs addressed to `newName` surface on
  // the next default `tribe.fetch` (injected ahead of the ambient window) —
  // no cursor rewind, no ambient replay. Here we only count and nudge.
  const recoveredAttention = countUnackedAttention(ctx, newName)
  if (recoveredAttention > 0) {
    log.info?.(`attention-recovery: ${recoveredAttention} unacked row(s) await "${newName}" (rename)`)
    opts.notifyWakeupForReplay?.(ctx.sessionId, newName)
  }
  // Broadcast the rename (topic-scoped so routine renames stay ambient).
  sendMessage(ctx, "*", `Member "${oldName}" is now "${newName}"`, "notify", undefined, undefined, "broadcast", {
    topic: "session:renamed",
  })
  logEvent(ctx, "session.renamed", undefined, { old_name: oldName, new_name: newName })
  return jsonResult({
    renamed: true,
    old_name: oldName,
    new_name: newName,
    ...(recoveredAttention > 0 ? { recovered_actionables: recoveredAttention } : {}),
  })
}

/** Resolve the name the join handler will actually write, including inactive-session token adoption. */
export function resolveRuntimeJoinIdentity(
  ctx: TribeContext,
  a: ToolArgs,
  hasActiveTransport: HandlerOpts["hasActiveTransport"],
): { joinName: string; joinRole: string; identityToken: string | null } {
  // #37247 (@cto ruling): the required-argument boundary in handleToolCall guarantees `name` is a non-empty
  // string here; a nameless join is refused before any identity is touched, so there is no placeholder fallback.
  let joinName = a.name as string
  const joinRole = (a.role as string) ?? ctx.sessionRole
  const identityToken = (a.identity_token as string) ?? (a.identityToken as string) ?? null
  // Identity-token adoption: if the caller supplies a token that matches a
  // non-active prior session, inherit its name when the caller didn't pass
  // one explicitly. The connection keeps its own role, as on register.
  if (identityToken) {
    const prior = ctx.db
      .prepare(
        "SELECT id, name FROM sessions WHERE identity_token = $tok AND id != $id ORDER BY updated_at DESC LIMIT 1",
      )
      .get({ $tok: identityToken, $id: ctx.sessionId }) as {
      id: string
      name: string
    } | null
    if (prior && !hasActiveTransport(prior.id)) {
      if (!a.name) joinName = prior.name
    }
  }
  return { joinName, joinRole, identityToken }
}

function handleJoin(ctx: TribeContext, a: ToolArgs, opts: HandlerOpts): ToolResult {
  if (a.delivery !== undefined && a.delivery !== "push" && a.delivery !== "pull") {
    return jsonResult({ error: "tribe.join delivery must be push or pull" })
  }
  if (a.delivery !== undefined && !opts.declareTransportDelivery) {
    return jsonResult({ error: "tribe.join delivery needs a registered transport; invoke through the dispatcher" })
  }
  const { joinName, joinRole, identityToken } = resolveRuntimeJoinIdentity(ctx, a, opts.hasActiveTransport)
  const joinDomains = (a.domains as string[]) ?? ctx.domains
  // @km/tribe/19975 — a join/refresh is authoritative for the session's
  // account/provider label. ag sets these from TRIBE_ACCOUNT / TRIBE_PROVIDER
  // and the stdio-adapter forwards them on every join, so re-joining (which
  // /up does each session start) self-corrects a stale label. NULL when the
  // launch context didn't set them — `updateSessionMeta` COALESCEs so an
  // unlabelled join never wipes a good label.
  const joinAccount = (a.account as string) ?? null
  const joinProvider = (a.provider as string) ?? null
  const selfInfo = opts.getActiveSessionInfo().find((session) => session.id === ctx.sessionId)

  // Validate name format
  const joinNameError = validateName(joinName)
  if (joinNameError) {
    return jsonResult({ error: joinNameError })
  }

  const hasSelfRow = ctx.db.prepare("SELECT 1 FROM sessions WHERE id = $id LIMIT 1").get({ $id: ctx.sessionId }) as {
    1: number
  } | null
  if (!hasSelfRow) {
    const requestedDelivery = a.delivery === "push" || a.delivery === "pull" ? a.delivery : undefined
    // 21052 — carry the connected client's metadata into the late-registration
    // row. Daemon-local pid/cwd values make the persisted member identity sticky
    // to the broker rather than the client that owns the session.
    registerSession(
      ctx,
      undefined,
      (sessionId) => opts.hasActiveTransport(sessionId),
      identityToken,
      selfInfo?.pid ?? 0,
      requestedDelivery ?? "pull",
      selfInfo?.cwd ?? process.cwd(),
      joinAccount,
      joinProvider,
    )
    const tail = (ctx.stmts.getMessageTailSeq.get() as { seq: number } | null)?.seq ?? 0
    ctx.stmts.resetSessionDeliveryOffsets.run({ $id: ctx.sessionId, $seq: tail, $ts: Date.now() })
  }

  // Check if name is taken. Like handleRename, reclaim from non-active holders
  // by tombstoning the dead row (preserves message journal addressability).
  const taken = ctx.stmts.checkNameTaken.get({ $name: joinName, $session_id: ctx.sessionId }) as
    | { id: string }
    | undefined
  if (taken) {
    const selfPid =
      selfInfo?.pid ??
      (ctx.db.prepare("SELECT pid FROM sessions WHERE id = $id").get({ $id: ctx.sessionId }) as { pid: number } | null)
        ?.pid ??
      0
    const takenRow = ctx.db.prepare("SELECT pid, updated_at FROM sessions WHERE id = $id").get({ $id: taken.id }) as {
      pid: number
      updated_at: number
    } | null
    const takenPid = takenRow?.pid ?? 0
    const holderIsActive = opts.hasActiveTransport(taken.id)
    const isDifferentLiveProcess = takenPid > 0 && (selfPid === 0 || takenPid !== selfPid) && pidStillAlive(takenPid)
    // See the reclaim arm above: rename never consults reconnect grace.
    const holderIsAlive = holderIsActive || isDifferentLiveProcess
    if (!holderIsAlive) {
      // Dead session — tombstone and reclaim.
      const tombstoneName = `${joinName}-dead-${taken.id.slice(0, 8)}`
      ctx.db
        .prepare("UPDATE sessions SET name = $tomb, updated_at = $now WHERE id = $id")
        .run({ $tomb: tombstoneName, $now: Date.now(), $id: taken.id })
      log.info?.(`reclaimed name "${joinName}" from dead session ${taken.id} (tombstoned as "${tombstoneName}")`)
    } else {
      // A connected holder owns the name until the dispatcher performs an
      // explicit whole-transport takeover. DB-only tombstoning leaves the old
      // socket/context live under a different persisted name, producing
      // `-dead-*` members that are still connected and cannot rename-repair.
      const existing_names = listActiveSessionNames(ctx, opts.getActiveSessionIds())
      return jsonResult({ error: `Name "${joinName}" is already taken`, existing_names })
    }
  }

  const prevName = ctx.getName()
  // Note: renames are in-place; the old name is not preserved.

  ctx.stmts.updateSessionMeta.run({
    $id: ctx.sessionId,
    $name: joinName,
    $role: joinRole,
    $domains: JSON.stringify(joinDomains),
    $account: joinAccount,
    $provider: joinProvider,
    $pid: selfInfo?.pid ?? null,
    $cwd: selfInfo?.cwd ?? null,
    $now: Date.now(),
  })
  ctx.setName(joinName)
  ctx.setRole(joinRole as TribeRole)

  // km-bearly.tribe-dm-delivery-gap: declare delivery mode. `push` (default)
  // means the daemon fans events out on the MCP channel; `pull` queues them
  // and the agent drains via tribe.fetch. MCP-only clients (codex, gemini,
  // etc.) without a notification reader should join with `pull`.
  const acknowledged = opts.declareTransportDelivery?.(a.delivery as "push" | "pull" | undefined)
  const row = ctx.db.prepare("SELECT delivery FROM sessions WHERE id = ?").get(ctx.sessionId) as {
    delivery: "push" | "pull"
  } | null
  if (!row) throw new Error(`tribe.join lost session row ${ctx.sessionId}`)
  const delivery = acknowledged?.delivery ?? row.delivery

  // Attention-mailbox recovery (19442, 21757): claiming a name inherits its
  // durable mailbox — any unacknowledged attention directs surface on the next
  // default `tribe.fetch` without touching the ambient session cursor. A
  // same-name join is only a refresh, and the mailbox cursor already reflects
  // everything this session has acknowledged, so counting is claim-only.
  const recoveredAttention = prevName === joinName ? 0 : countUnackedAttention(ctx, joinName)
  if (recoveredAttention > 0) {
    log.info?.(`attention-recovery: ${recoveredAttention} unacked row(s) await "${joinName}" (join)`)
    opts.notifyWakeupForReplay?.(ctx.sessionId, joinName)
  }

  logEvent(ctx, "session.joined", undefined, {
    name: joinName,
    role: joinRole,
    domains: joinDomains,
    delivery,
    rejoin: true,
  })

  return jsonResult({
    joined: true,
    name: joinName,
    role: joinRole,
    domains: joinDomains,
    delivery,
    previous_name: joinName !== prevName ? prevName : undefined,
    // 15654 Part 1 — notification-semantics primer. See TRIBE_JOIN_PRIMER docstring.
    primer: TRIBE_JOIN_PRIMER,
    ...(acknowledged ? { transportDelivery: acknowledged.transportDelivery } : {}),
    ...(recoveredAttention > 0 ? { recovered_actionables: recoveredAttention } : {}),
  })
}

type HealthSessionRow = {
  id: string
  name: string
  role: string
  domains: string
  pid: number
  started_at: number
  updated_at: number
  identity_sid: string | null
  principal_class: string | null
  participant_grant: string | null
  launch_id: string | null
  launch_parent_pid: number | null
  launch_parent_start_time: string | null
  provider: string | null
}

/** The membership read tribe.health answers from. Liveness comes from the daemon's in-memory clients Map: dead
 *  sessions are simply absent from activeSessionInfo, no DB pruning required. The bridge-lost check (25662) reads
 *  the same projection through readSeatTransportFacts, so the page and tribe.health never disagree. */
function projectHealthMembership(ctx: TribeContext, opts: HandlerOpts) {
  const activeInfo = opts.getActiveSessionInfo()
  const retiredNames = opts.retiredNames ?? new Set<string>()
  const byId = new Map(activeInfo.map((s) => [s.id, s]))
  const rows = ctx.stmts.allSessions.all() as HealthSessionRow[]
  const liveSessions = rows.filter((r) => byId.has(r.id))
  const activeIds = new Set(byId.keys())
  const disconnected = projectDisconnectedSessionRows(rows, activeIds)
  const diagnosticDisconnected = disconnected.diagnostic.filter((session) => !retiredNames.has(session.name))
  // `.finished`/`.dormant`/`.departed` are deliberately unused here —
  // tribe.health stays a pure liveness/degradation surface and never grows
  // `finished_launches`/`dormant_launches`/`departed_launches` lists (or
  // `unexpected_connected` — that is a members-only concern, see
  // handleSessions above); their sibling counts still ride inside
  // `membershipDiscrepancy` (finished_count/dormant_count/
  // departed_sibling_count/departed_foreign_count).
  const healthRoster = opts.getExpectedMembers?.()
  const { discrepancy } = projectMembershipDiscrepancy(
    rows,
    activeIds,
    diagnosticDisconnected,
    retiredNames,
    (row) => readSessionLeftFactForHealth(ctx, row, healthRoster),
    healthRoster,
    opts.getForeignIdentityTransport,
    opts.getLastRefusal,
  )
  return { retiredNames, byId, rows, liveSessions, activeIds, disconnected, diagnosticDisconnected, discrepancy }
}

/** Seats by transport for the bridge-lost check (25662): lost bridges, settled exits, and live names. */
export function readSeatTransportFacts(
  ctx: TribeContext,
  opts: HandlerOpts,
): {
  missing: Array<{
    name: string
    launchParentPid: number | null
    expectedRecord?: string
    lastCallAt?: number
    provider?: string | null
  }>
  exited: Map<string, string>
  connected: Set<string>
  unreachable: Map<string, string>
} {
  const { liveSessions, discrepancy, rows } = projectHealthMembership(ctx, opts)
  const rowById = new Map(rows.map((row) => [row.id, row]))
  const isAlive = opts.isPidAlive ?? pidStillAlive
  // 30649: a pid is not owner identity — judge a launch parent by the kernel birth time it registered with, so a
  // recycled pid reads as the launch it replaced instead of as a lost bridge.
  const judgeParent = (pid: number, startTime: string | null) =>
    judgeLaunchParentSafely(pid, startTime, {
      isAlive,
      ...(opts.readProcessStartTime === undefined ? {} : { readStartTime: opts.readProcessStartTime }),
    })
  const roster = opts.getExpectedMembers?.()
  const expectedRecord = roster?.loadedAt
    ? `declared roster tribe-expected-members.json loaded ${new Date(roster.loadedAt).toISOString()}`
    : roster !== undefined
      ? "declared roster TRIBE_EXPECTED_MEMBERS"
      : undefined

  const missing: Array<{
    name: string
    launchParentPid: number | null
    expectedRecord?: string
    lastCallAt?: number
    provider?: string | null
  }> = []
  const exited = new Map<string, string>()
  const unreachable = new Map<string, string>()
  for (const launch of discrepancy?.missing ?? []) {
    if (launch.state === "missing-transport") {
      const pid = launch.launch_parent_pid
      const row = rowById.get(launch.member_id)
      const parent = pid !== null && pid > 0 ? judgeParent(pid, row?.launch_parent_start_time ?? null) : null
      if (parent?.state === "gone") {
        exited.set(launch.name, parent.reused === true ? `launch parent ${pid} recycled` : `launch parent ${pid} dead`)
      } else {
        // updated_at is the presence heartbeat every authenticated call touches (19784): a pull seat that answers by
        // calls holds no transport, and its last call is what says its bridge is serving (#30614).
        missing.push({
          name: launch.name,
          launchParentPid: pid,
          ...(expectedRecord !== undefined ? { expectedRecord } : {}),
          ...(row !== undefined ? { lastCallAt: row.updated_at, provider: row.provider } : {}),
        })
      }
    }
    // The only settled left-fact is a harness exit (isTerminalSessionLeftReason).
    else if (launch.state === "exited-not-remounted") exited.set(launch.name, `harness-exited at ${launch.left_at}`)
    // Still no live transport, but not a page on its own: it keeps an open incident open (review-adhoc5 P3 2).
    else unreachable.set(launch.name, launch.state)
  }
  return { missing, exited, unreachable, connected: new Set(liveSessions.map((session) => session.name)) }
}

function handleHealth(ctx: TribeContext, a: ToolArgs, opts: HandlerOpts): ToolResult {
  if (
    a.sessions !== undefined &&
    (!Array.isArray(a.sessions) || a.sessions.some((name) => typeof name !== "string" || name.trim().length === 0))
  ) {
    throw new Error("tribe.health sessions must be an array of nonempty exact session names")
  }
  if (
    a.unread_sessions !== undefined &&
    (!Array.isArray(a.unread_sessions) ||
      a.unread_sessions.some((name) => typeof name !== "string" || name.trim().length === 0))
  ) {
    throw new Error("tribe.health unread_sessions must be an array of nonempty exact session names")
  }
  const unreadNames = a.unread_sessions === undefined ? undefined : [...new Set(a.unread_sessions as string[])]
  if (a.fresh !== undefined && typeof a.fresh !== "boolean") {
    throw new Error("tribe.health fresh must be a boolean")
  }
  const fresh = a.fresh === true
  const now = Date.now()
  const silentThreshold = now - 300_000 // 5 minutes

  const {
    retiredNames,
    byId,
    liveSessions,
    disconnected,
    diagnosticDisconnected,
    discrepancy: membershipDiscrepancy,
  } = projectHealthMembership(ctx, opts)
  // 21669, @cto 5a5a3914 — one rule in one place: every disconnected row is
  // judged by the SAME classifier the reap sweep and its preview walk, so this
  // document cannot call a row litter that the delete walk would preserve.
  const classifyCtx: TransportRowClassifyContext = {
    hasActiveTransport: (sessionId) => opts.hasActiveTransport(sessionId),
    // 34069 (@cto): required by `HandlerOpts`, so the wiring cannot be missing;
    // the type carries the guarantee that the runtime throw used to carry.
    isReconnectGraceProtected: (sessionId, atMs) => opts.isReconnectGraceProtected(sessionId, atMs),
    getActiveLaunchIds: () => activeLaunchIds(opts.getActiveSessionInfo()),
    judgeLaunchParent: judgeLaunchParentSafely,
  }
  const classified = diagnosticDisconnected.map((session) => {
    const lifetime = classifySessionRegistrationLifetime({
      launchId: session.launch_id,
      launchParentPid: session.launch_parent_pid,
      principalClass: session.principal_class,
    })
    const row = {
      id: session.id,
      launch_id: session.launch_id,
      launch_parent_pid: session.launch_parent_pid,
      launch_parent_start_time: session.launch_parent_start_time,
      principal_class: session.principal_class,
    }
    return { session, lifetime, verdict: classifyTransportRow(row, classifyCtx, now) }
  })
  // A wedge is a seat whose launch may still be running — durable or malformed
  // identity the classifier KEEPS. A row the classifier would reap is litter,
  // and a row the reconnect grace holds is neither: it is not evidence of a
  // live seat, and it is not litter either, so it is reported on its own line
  // rather than being called one of the other two.
  const transportWedges = classified
    .filter(
      ({ verdict }) =>
        verdict.disposition === "keep" &&
        verdict.reason !== "reconnect_grace" &&
        // @cto: a row the classifier keeps because a transport is live is not a
        // wedge, even if the disconnected projection and the registry disagree.
        verdict.reason !== "active_transport",
    )
    .map(({ session, lifetime, verdict }) => {
      const owner = verdict.owner
      const ownerJudged = owner !== null && owner.state !== "unjudged"
      return {
        member_id: session.id,
        name: session.name,
        pid: session.pid,
        launch_id: session.launch_id,
        launch_parent_pid: session.launch_parent_pid,
        registration_lifetime: lifetime,
        wedge_reason: lifetime === "durable-launch" ? "durable-launch-no-transport" : "malformed-launch-identity",
        // An unreadable process is `unknown`, not `gone`: the row stays a wedge,
        // and the reason the probe could not answer travels with it.
        owner_process: ownerJudged ? owner.state : "unknown",
        ...(ownerJudged ? { owner_process_comparison: owner.comparison } : {}),
        ...(owner !== null && owner.state === "unjudged" ? { owner_process_unjudged_reason: owner.reason } : {}),
        registration_age_ms: Math.max(0, now - session.started_at),
        ...projectSessionTransportState({ transportConnected: false }),
      }
    })
  const liveTransportWedges = transportWedges
  const reapableRows = classified.filter(({ verdict }) => verdict.disposition === "reap")
  const graceKeptRows = classified.filter(
    ({ verdict }) => verdict.disposition === "keep" && verdict.reason === "reconnect_grace",
  )
  const ages = (rows: typeof classified): number =>
    rows.reduce((oldest, { session }) => Math.max(oldest, Math.max(0, now - session.started_at)), 0)
  // Always present, even at zero: an absent key cannot be told apart from a
  // projection that never ran, and this count is the evidence that the wedge
  // list was filtered rather than simply short.
  const staleTransportRows = {
    count: reapableRows.length,
    oldest_age_ms: ages(reapableRows),
    names: reapableRows.map(({ session }) => session.name),
    meaning: "the reap sweep removes these rows on its next pass — the classifier keeps nothing here",
  }
  const reconnectGraceRows = {
    count: graceKeptRows.length,
    oldest_age_ms: ages(graceKeptRows),
    names: graceKeptRows.map(({ session }) => session.name),
    meaning: "launch parent is gone or the row is transport-only, but the reconnect grace still holds it",
  }
  const members = liveSessions.map((s) => {
    const active = byId.get(s.id)
    if (active === undefined) throw new Error(`active session ${s.id} disappeared during membership projection`)
    // Find last message from this member
    const lastMsg = ctx.db
      .prepare("SELECT ts FROM messages WHERE sender = $name ORDER BY ts DESC LIMIT 1")
      .get({ $name: s.name }) as { ts: number } | null

    const lastMsgAge = lastMsg ? now - lastMsg.ts : null
    const warnings: string[] = []
    if (lastMsgAge && lastMsgAge > silentThreshold) {
      warnings.push(`no message in ${Math.round(lastMsgAge / 60_000)} min`)
    }
    if (!lastMsg) warnings.push("never sent a message")
    if (retiredNames.has(s.name)) warnings.push("retired identity is connected")

    // Spawn-time identity binding (@km/tribe/spawn-time-identity-binding):
    // a session whose stored PID is dead is a structural zombie — the
    // daemon thinks it's connected but the owning OS process is gone.
    // Surface this so health checks + chief reconciliation can detect
    // and clean up before a second `claude --name @agent/N` collides.
    const transportPids = active.transportPids
    const pidAlive = transportPids.length === 0 || transportPids.some((pid) => pidStillAlive(pid))
    if (!pidAlive) {
      warnings.push(`transport pids ${transportPids.join(",")} are dead — session is a zombie`)
    }
    // The zombie warning above and `transport_state` used to disagree inside
    // one row: the warning said the pids were dead while the projection still
    // reported `connected` off registry presence. Feed the same probe into the
    // projection so both read from one fact.
    const transport = projectSessionTransportState({ transportConnected: true, transportPidsAlive: pidAlive })
    const agentPid = active.launchParentPid ?? active.pid
    const agentPidAlive = agentPid ? pidStillAlive(agentPid) : pidAlive
    const lastSeenSec = lastMsgAge ? Math.round(lastMsgAge / 1000) : Math.round((Date.now() - s.started_at) / 1000)
    const liveness = projectSessionLiveness({
      transportConnected: true,
      pidAlive,
      agentPidAlive,
      lastSeenSec,
    })
    if (liveness.is_silent) {
      warnings.push(`silent for ${Math.round(lastSeenSec / 60)} min`)
    }

    return {
      member_id: s.id,
      name: s.name,
      role: s.role,
      domains: parseDomains(s.domains),
      pid: active.pid,
      agent_pid: agentPid,
      launch_id: active.launchId,
      launch_parent_pid: active.launchParentPid,
      transport_pids: transportPids,
      mailbox_read_capability: projectMailboxReadCapability(s),
      authority: sessionAuthority(s),
      ...transport,
      ...liveness,
      last_message: lastMsgAge ? `${Math.round(lastMsgAge / 60_000)} min ago` : "never",
      warnings,
    }
  })

  // Default-wake/stop-line count is the same projection inbox status/fetch use:
  // unread direct actionables plus untaken tracked direct/broadcast actionables.
  // Pending-only incidents remain visible below without inflating this count.
  // #43526: the global unread list reads every direct recipient in the journal
  // (about 59 MB on the live copy), so it shares the in-process memo and names
  // its age; a caller naming unread_sessions gets live per-name counts.
  const globalUnread =
    unreadNames === undefined
      ? globalUnreadMemo.read(
          ctx.db,
          { now, key: "all", fresh },
          () => ctx.stmts.getAllUnreadDms.all() as Array<{ recipient: string; count: number }>,
        )
      : null
  const unread =
    globalUnread !== null
      ? globalUnread.value
      : unreadNames === undefined
        ? []
        : unreadNames.flatMap((recipient) => {
            const { count } = ctx.stmts.getUnreadDms.get({ $name: recipient }) as { count: number }
            return count > 0 ? [{ recipient, count }] : []
          })

  // 20876 / 17199: fleet-wide open-ball attention is derived from the one
  // existing pending_request authority. A per-owner sample can be empty while
  // another role is blocked, so health carries the all-owner projection and a
  // bounded aggregate warning for active rows older than two hours.
  const pending = allPendingBalls(ctx, now)
  const takingReceipts = takingReceiptsForOpenBalls(ctx)
  const pendingOwners = pendingOwnerSummaries(pending, takingReceipts)
  const requests = pending.filter((ball) => ball.request_kind === "request")
  const transport = ownerTransportObservationProjector(ctx, opts, now, false)
  const requestOwners = pendingOwnerGroups(
    requests.map((ball) => ({
      ...ball,
      ...transport.observe(ball.recipient),
      taking_receipt_at_ms: takingReceipts.get(pendingFactKey(ball)) ?? null,
    })),
    takingReceipts,
  )
  const projectedRequestCount = requestOwners.reduce((count, owner) => count + owner.pending.length, 0)
  // The tracker holds the expected set; the projection is what health can
  // report. A disagreement is a fact about this page, not a reason to throw
  // away everything else health already computed.
  const storedRequestCount = (ctx.stmts.countPendingRequests.get() as { n: unknown } | undefined)?.n
  const projectionIncomplete: string[] = []
  if (typeof storedRequestCount !== "number" || !Number.isFinite(storedRequestCount)) {
    // A COUNT that produced no usable row is not a measured zero: say the
    // evidence is missing rather than reporting an empty fleet.
    projectionIncomplete.push(
      `projection_incomplete: stored pending request count unavailable, projected ${projectedRequestCount}`,
    )
  } else if (
    projectedRequestCount !== storedRequestCount ||
    requestOwners.some((owner) => owner.count !== owner.pending.length)
  ) {
    projectionIncomplete.push(
      `projection_incomplete: expected ${storedRequestCount} pending requests, projected ${projectedRequestCount}`,
    )
  }
  // 31092: a taken ball whose end is still ahead is not stale, however old; staleness counts owed balls only.
  const stalePending = pending.filter(
    (ball) => ball.age_ms >= 2 * 60 * 60 * 1000 && ballOwed(ball, takingReceipts.has(pendingFactKey(ball))),
  )
  const staleOwnerCount = new Set(stalePending.map((ball) => ball.recipient)).size
  const oldestStaleAgeMs = stalePending.reduce((oldest, ball) => Math.max(oldest, ball.age_ms), 0)
  const pendingIssues =
    stalePending.length === 0
      ? []
      : [
          `${stalePending.length} stale pending ${stalePending.length === 1 ? "ball" : "balls"} across ${staleOwnerCount} ${staleOwnerCount === 1 ? "owner" : "owners"}; oldest is ${Math.floor(oldestStaleAgeMs / 60_000)}m old; ${stalePending.length === 1 ? "row remains" : "rows remain"} open and owned`,
        ]
  const retiredMemberIssues = [...new Set(liveSessions.map((session) => session.name))]
    .filter((name) => retiredNames.has(name))
    .map((name) => `retired member connected ${name}`)
  const cadence = healthCadenceMemo.project(
    ctx.db,
    {
      now,
      connectedSessionNames: liveSessions.map((session) => session.name),
      ...(a.sessions === undefined ? {} : { requestedSessionNames: a.sessions as string[] }),
      dbGrowthWarning: parseDbGrowthWarningBytes(process.env.TRIBE_HEALTH_DB_GROWTH_WARN_BYTES),
    },
    fresh,
  )
  const mailboxReadIssues = projectMailboxReadIssues(liveSessions)
  const identityVerifierFault = opts.getIdentityVerifierFault?.()

  // Stale-code detector (@km/tribe/20033): surface whether the running daemon
  // is provably older than the on-disk / superproject-pinned tribe code, so a
  // stale daemon serving old handlers is observable (not silent) to any
  // tribe.health() reader and the health-monitor.
  const result: Record<string, unknown> = {
    members,
    unread,
    ...(globalUnread === null
      ? {}
      : {
          unread_computed_at: new Date(globalUnread.computedAtMs).toISOString(),
          unread_age_ms: Math.max(0, now - globalUnread.computedAtMs),
        }),
    ...(unreadNames === undefined ? {} : { unread_scope: { kind: "sessions", names: unreadNames } }),
    pending_balls: {
      count: pending.length,
      owner_count: pendingOwners.length,
      oldest_age_ms: pending.reduce((oldest, ball) => Math.max(oldest, ball.age_ms), 0),
      owners: pendingOwners,
      requests: {
        count: requests.length,
        owner_count: requestOwners.length,
        oldest_age_ms: requests.reduce((oldest, ball) => Math.max(oldest, ball.age_ms), 0),
        owners: requestOwners,
      },
      stale: {
        count: stalePending.length,
        owner_count: staleOwnerCount,
        oldest_age_ms: oldestStaleAgeMs,
      },
    },
    transport_wedges: liveTransportWedges,
    stale_transport_rows: staleTransportRows,
    reconnect_grace_rows: reconnectGraceRows,
    ...(opts.startupReconnectGraceRemainingMs === undefined
      ? {}
      : { startup_reconnect_grace_remaining_ms: Math.max(0, Math.round(opts.startupReconnectGraceRemainingMs(now))) }),
    // Retain unidentified durable history without manufacturing named-seat
    // alarms. One known producer is @ag/tribe/no-tribe-flag-does-not-gate-the-join.
    anonymous_disconnected: disconnected.anonymousDurable.length,
    ...(membershipDiscrepancy === undefined ? {} : { membership_discrepancy: membershipDiscrepancy }),
    ...(opts.recallVaultRefusal ? { recall_vault: { state: "refused", ...opts.recallVaultRefusal } } : {}),
    // 25074 3b — the verifier the daemon booted with and how many live sessions each authority serves; tokenless
    // (claimed) sessions stay visible, never an exit code. The bearer count went with the bearer (3d-3).
    identity: {
      verifier: opts.identityVerifierPath ?? null,
      supplies_gen: opts.identityVerifierSuppliesGen ?? null,
      ...(opts.getTokenlessByLaunchRefusals === undefined
        ? {}
        : { tokenless_by_launch_refusals: opts.getTokenlessByLaunchRefusals() }),
      authority: liveSessions.reduce<Record<SessionAuthority, number>>(
        (counts, session) => {
          counts[sessionAuthority(session)] += 1
          return counts
        },
        { verified: 0, claimed: 0 },
      ),
    },
    issues: [
      ...(opts.recallVaultRefusal ? [`recall vault REFUSED: --vault-db ${opts.recallVaultRefusal.reason}`] : []),
      ...liveTransportWedges.map(
        (wedge) =>
          `transport wedge ${wedge.name}: transport_state=${wedge.transport_state} owner_state=${wedge.owner_state} reason=${wedge.wedge_reason} owner_process=${wedge.owner_process}`,
      ),
      ...mailboxReadIssues,
      ...(identityVerifierFault === undefined || identityVerifierFault === null ? [] : [identityVerifierFault]),
      ...retiredMemberIssues,
      ...projectionIncomplete,
      ...pendingIssues,
      ...cadence.warnings,
    ],
    cadence,
    code_pin: gatherCodePin(),
    checked_at: new Date().toISOString(),
  }
  return jsonResult(result)
}

function handleRestart(ctx: TribeContext, a: ToolArgs, cleanup: () => void): ToolResult {
  const reason = (a.reason as string) ?? "manual restart"
  logEvent(ctx, "session.restart", undefined, { name: ctx.getName(), reason })
  log.info?.(`restarting: ${reason}`)

  // Schedule the re-exec after the tool response is flushed.
  //
  // We deliberately do NOT spawn the replacement daemon here. A naive
  // `Bun.spawn([execPath, ...process.argv])` re-exec races the old daemon to
  // re-bind the socket, sees "Another daemon is already listening", and exits
  // immediately; meanwhile the old daemon also exits. Net result: NO daemon,
  // and every session sees "No daemon running". (Reproduced 2026-05-21 — a
  // session calling `tribe.restart` repeatedly killed the daemon.)
  //
  // Instead we SIGHUP ourselves. The daemon's `withSignals` factory routes
  // SIGHUP → `withHotReload.reload()`, which asks the declared lifecycle owner
  // for a replacement. A directly launched standalone daemon first installs
  // that stable owner; successor daemons never detach themselves. This is the
  // same hardened path `tribe restart` (the CLI) already uses.
  setTimeout(() => {
    cleanup()
    log.info?.(`SIGHUP self (pid=${process.pid}) — restart via lifecycle owner`)
    process.kill(process.pid, "SIGHUP")
  }, 100) // small delay so the tool response gets sent first

  return jsonResult({ restarting: true, reason, pid: process.pid })
}

/**
 * `tribe.stop` — clean daemon shutdown: drain long-polls, close the socket,
 * exit 0. Mirrors handleRestart's flush-then-act shape but routes to the
 * plain shutdown path, NOT the SIGHUP → lifecycle-owner re-exec: no successor
 * is asked for. This is the sanctioned alternative to killing the process
 * externally (the socket-squatter kill era).
 *
 * Guarded: stopping halts coordination for every registered session, so a
 * casual caller must not be able to do it by accident. The daemon refuses
 * without an explicit `force: true`; the CLI (`tribe stop`) supplies it for
 * `--force` or a hab-supervisor context (HAB_SERVICE_NAME in the caller's
 * environment). There is deliberately NO command descriptor for this method —
 * it never appears on the MCP tool surface, so a bridge session cannot reach
 * it at all; the force gate covers raw socket callers.
 */
function handleStop(ctx: TribeContext, a: ToolArgs, opts: HandlerOpts): ToolResult {
  if (a.force !== true) {
    return jsonResult({
      error:
        "tribe.stop refused: stopping halts the shared coordination daemon for every registered session. " +
        "Pass force: true (CLI: `tribe stop --force`) — or run the CLI from the hab supervisor context — " +
        "if you really mean to stop the rail.",
    })
  }
  const triggerStop = opts.triggerStop
  if (!triggerStop) {
    return jsonResult({
      error: "tribe.stop unavailable: this handler surface has no daemon shutdown hook (direct handler harness?)",
    })
  }
  const reason = (a.reason as string) ?? "manual stop"
  logEvent(ctx, "daemon.stop", undefined, { name: ctx.getName(), reason })
  log.info?.(`stopping: ${reason} (requested by ${ctx.getName()})`)
  // Schedule after the tool response is flushed — same shape as handleRestart.
  setTimeout(() => {
    opts.cleanup()
    log.info?.(`clean shutdown (pid=${process.pid}) — tribe.stop, no successor`)
    triggerStop()
  }, 100)
  return jsonResult({ stopping: true, reason, pid: process.pid })
}

async function handleRetro(ctx: TribeContext, a: ToolArgs): Promise<ToolResult> {
  const { generateRetro, formatMarkdown, parseDuration } = await import("../../../wire/src/lib/retro.ts")
  const sinceStr = a.since as string | undefined
  let sinceMs: number | undefined
  if (sinceStr) {
    try {
      sinceMs = parseDuration(sinceStr)
    } catch {
      return jsonResult({ error: `Invalid duration: "${sinceStr}"` })
    }
  }
  const fmt = (a.format as string) ?? "markdown"
  const report = generateRetro(ctx.db, sinceMs)
  // Retro is one of the two string-typed tool results (markdown vs json) —
  // we still emit `structuredContent: { text }` so the shape contract is
  // uniform; chat-surface shows the markdown / pretty JSON as-is.
  if (fmt === "json") {
    return jsonResult(report)
  }
  const markdown = formatMarkdown(report)
  return jsonResult({ text: markdown }, { text: markdown })
}

function handleDebug(_ctx: TribeContext, _a: ToolArgs, opts: HandlerOpts): ToolResult {
  // Prefer the daemon-provided dump when available (richest snapshot: clients
  // Map, per-session cursors). Otherwise synthesize a minimal view from the
  // generic accessors so in-process tests still get meaningful output without
  // wiring getDebugState.
  const state = opts.getDebugState
    ? opts.getDebugState()
    : {
        clients: opts.getActiveSessionInfo(),
        cursors: [],
      }
  return jsonResult(state)
}

function handleRepair(ctx: TribeContext, a: ToolArgs, opts: HandlerOpts): ToolResult {
  const repairMode = (a.inbox_cursor ?? a.inboxCursor) as unknown
  const reapMode = a.reap_stale_transports ?? a.reapStaleTransports
  if (repairMode !== undefined && reapMode === true) {
    return jsonResult({ error: "repair modes are mutually exclusive; choose inbox_cursor or reap_stale_transports" })
  }
  if (reapMode !== undefined && reapMode !== true) {
    return jsonResult({ error: "reap_stale_transports must be true when selected" })
  }
  if (reapMode === true) {
    if (!opts.reapStaleTransports) {
      return jsonResult({ error: "stale transport repair is unavailable in this handler context" })
    }
    const dryRunArg = a.dry_run ?? a.dryRun
    if (dryRunArg !== undefined && typeof dryRunArg !== "boolean") {
      return jsonResult({ error: "dry_run must be a boolean when given" })
    }
    const dryRun = dryRunArg === true
    return jsonResult({
      ...(dryRun ? {} : { repaired: true }),
      repair: "reap_stale_transports",
      ...opts.reapStaleTransports(dryRun),
    })
  }
  if (repairMode !== "tail" && repairMode !== "reconcile") {
    return jsonResult({ error: 'repair requires inbox_cursor: "tail" or "reconcile"' })
  }
  // 21757 — "reconcile" moved nothing and answered with a success shape
  // (repaired:false inside a 200), which is a silent error: an operator
  // reaching for a mailbox-cursor lever learned nothing. The mailbox cursor
  // is advance-only and has no set/rewind lever by design (a rewind would
  // re-announce rows a model already received; an advance on a seat's
  // behalf is what `tribe inbox-drain --session <name>` does explicitly).
  // Refuse, and name the levers that exist.
  if (repairMode === "reconcile") {
    return jsonResult({
      error:
        "repair inbox_cursor=reconcile does nothing and is refused (21757): the mailbox cursor is advance-only and has no reconcile lever. " +
        "To acknowledge a seat's unread actionables on its behalf, run `tribe inbox-drain --session <name>` (explicit, journaled as a drain; `--peek` to look first). " +
        "To advance only the ambient cursor, use inbox_cursor=tail. To see what a seat is owed, `tribe inbox-status --session <name> --json`.",
    })
  }

  const sessionName = typeof a.session === "string" && a.session.length > 0 ? a.session : ctx.getName()
  const tail = (ctx.stmts.getMessageTailSeq.get() as { seq: number } | null)?.seq ?? 0
  let createdSession = false
  let row = ctx.db
    .prepare("SELECT id, last_inbox_pull_seq FROM sessions WHERE name = $name LIMIT 1")
    .get({ $name: sessionName }) as { id: string; last_inbox_pull_seq: number } | null
  if (!row) {
    const now = Date.now()
    const id = `repair-${randomUUID()}`
    ctx.stmts.upsertSession.run({
      $id: id,
      $name: sessionName,
      $role: "member",
      $domains: "[]",
      $pid: 0,
      $cwd: process.cwd(),
      $project_id: null,
      $claude_session_id: null,
      $claude_session_name: null,
      $identity_token: null,
      $launch_id: null,
      $launch_parent_pid: null,
      $now: now,
      $delivery: "pull",
      $account: null,
      $provider: null,
    })
    row = { id, last_inbox_pull_seq: 0 }
    createdSession = true
  }

  if (repairMode === "tail") {
    ctx.stmts.advanceInboxCursor.run({ $id: row.id, $seq: tail, $now: Date.now() })
  }
  const after = ctx.stmts.getInboxCursor.get({ $id: row.id }) as { last_inbox_pull_seq: number } | null

  const mbCurrent =
    (
      ctx.db.prepare("SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = ?").get(sessionName) as {
        last_actionable_seq: number
      } | null
    )?.last_actionable_seq ?? 0
  const cursorAfter = after?.last_inbox_pull_seq ?? row.last_inbox_pull_seq
  const repaired = createdSession || cursorAfter > row.last_inbox_pull_seq

  return jsonResult({
    repaired,
    created_session: createdSession,
    session: sessionName,
    repair: repairMode === "tail" ? "inbox_cursor_to_tail" : "inbox_cursor_reconcile",
    cursor_before: row.last_inbox_pull_seq,
    cursor_after: cursorAfter,
    tail,
    mailbox_cursor_before: mbCurrent,
    mailbox_cursor_after: mbCurrent,
    mailbox_reconciled: false,
    mailbox_reconcile_reason:
      "mailbox cursor is advance-only; untaken tracked actionables are projected from pending ownership",
  })
}

function handleInboxWait(
  ctx: TribeContext,
  a: ToolArgs,
  opts: HandlerOpts,
  connId: string | undefined,
): ToolResult | Promise<ToolResult> {
  const { session, timeoutMs, wakeOnCorrelatedReply } = resolveInboxWaitOptions(a, {
    defaultSession: ctx.getName(),
  })
  if (!opts.inboxWait || connId === undefined) {
    return jsonResult({ error: "inbox wait requires a connection-owned handler context" })
  }
  // A caller waiting on its own mailbox is consumer evidence (24664).
  const consumesMailbox = session === ctx.getName()
  return opts.inboxWait.wait(session, connId, timeoutMs, { wakeOnCorrelatedReply, consumesMailbox }).then((result) => {
    const publicResult = { ...result } as InboxWaitResult & {
      baseline_seq?: number
    }
    delete publicResult.baseline_seq
    return jsonResult(publicResult)
  })
}

// ---------------------------------------------------------------------------
// km-tribe.event-classification handlers
// ---------------------------------------------------------------------------

export type FetchRow = {
  id: string
  rowid: number
  type: string
  sender: string
  recipient: string
  content: string
  bead_id: string | null
  ref: string | null
  reply: string | null
  ts: number
  delivery: string
  topic: string | null
  room_id: string | null
  summary: string | null
  attention_required: number
  /** 25662 P3 3 — an incident edge: it woke the owner, so the owner's fetch that returns it acknowledges it. */
  wakes_owner: number
  /** The durable incident classification (27488 phase 1). A fact fixed at insert, never inferred from the sender. */
  is_incident?: number
  /** 25074 3d-1a — the sender's authority at insert, 'unrecorded' before v37; null for the daemon's own voice. */
  sender_authority?: SenderAuthority | null
  /** Daemon session that inserted this message. It is stable even after that session leaves. */
  session_id?: string | null
  /**
   * 29327 -- the request id this row opened a ball with, null when the row
   * never tracked one (an anonymous or untracked direct actionable). It is the
   * only column that distinguishes "this row's ball has closed" from "this row
   * never had a ball", which is why the settled label keys on it.
   */
  request?: string | null
  /** IDs snapshots retain archived member metadata without reading its body. */
  body_archived?: number
}

export type FetchEvent = {
  id: string
  rowid: number
  type: string
  from: string
  to: string
  content: string
  bead: string | null
  ref: string | null
  reply: string | null
  ts: string
  delivery: string
  topic: string | null
  room_id: string | null
  summary: string | null
  /**
   * 27488 phase 1 — the row's KIND: an incident row is a live condition (its
   * obligations live in `pending_balls`), never a message the pane is handed as
   * an envelope. The durable `is_incident` column decides; no sender list. The
   * attention projection excludes incidents by construction (selectAttention
   * via noOpenIncidentAttentionPredicateSql), so this is false on every row
   * there and the flag matters on the ambient/recovered event rows.
   */
  is_incident: boolean
  /**
   * Whether the sender was verified or only claimed its name (25074 3d-1a, @cto 2bfc1935 Q0); 'bearer' on a message
   * written before 3d-3 deleted the bearer, 'unrecorded' for one older than that record, null for the daemon's voice.
   */
  from_authority: SenderAuthority | null
  /** Correlate a reply to the member_id captured from a verified current launch. */
  from_session_id: string | null
  /**
   * 27346 - true when the mailbox cursor is already past this row, so the seat
   * has been shown it before and its re-presentation is a replay, not news.
   * Set on attention rows only: the tracked branch of selectAttention keeps an
   * untaken ball visible past the cursor (22203), so a re-presented row must
   * say so instead of reading as a fresh instruction. `ts` is the original
   * send time. Absent on ambient window rows, which are new by construction.
   */
  replay?: boolean
  /** 29327 - present only when this row's ball has closed: the row stays
   *  presented (never dropped silently) and says so instead of reading as
   *  owed work. Absent on a row whose ball is still open, and on a row that
   *  never had one. */
  settled?: true
  /** Who closed it and when, from the durable settlement fact; see
   *  AttentionSettlement. */
  settled_by?: string
  settled_at?: string
  settlement_reason?: BallSettlementReason
  by_another_owner?: true
  /**
   * 29327 — the daemon's verdict for this row's ball, present on EVERY row an
   * ids read (`fetch --ids`) returns. That read is the ag host's PRE-DRAIN
   * settlement read, so the four answers are always explicit: `open` owns a
   * ball, `settled`'s ball has closed (naming it above when the fact survives),
   * `untracked` never opened one, and `undecided` is what a stopped or failed
   * lookup answers for EVERY row of its batch. A consumer must never read a
   * MISSING label as a state — absent means this read did not answer for that
   * row, which is the shape that once let settled work read as owed.
   */
  settlement?: MessageIdSettlementState
}

/** 29327 - the settled rendering of one attention row whose ball has closed.
 *  `settled` is decided by the tracker alone (no `pending_request` row for
 *  that exact id); the name and time are attached only when the daemon's own
 *  `event.ball.settled` fact still says so. */
export type AttentionSettlement = {
  settled: true
  /** Who closed it, from the durable settlement fact: the recipient's reply,
   *  another owner's answer under fanout=first, the emitter's clear, a manual
   *  close or the pruner. Absent when no fact survives to name them. */
  settled_by?: string
  settled_at?: string
  settlement_reason?: BallSettlementReason
  /** True when the settler is not the ball's own owner (the same reading
   *  `pendingCloseCause` reports): fanout=first closes the shared request for
   *  every snapshotted owner, so the row a seat never answered is settled by
   *  someone else's reply, the emitter's clear or the pruner. */
  by_another_owner?: true
}

export function fetchEvent(row: FetchRow, replay?: boolean, settlement?: AttentionSettlement): FetchEvent {
  return {
    id: row.id,
    rowid: row.rowid,
    type: row.type,
    from: row.sender,
    to: row.recipient,
    content: row.content,
    bead: row.bead_id,
    ref: row.ref,
    reply: row.reply,
    ts: new Date(row.ts).toISOString(),
    delivery: row.delivery,
    topic: row.topic,
    room_id: row.room_id,
    summary: row.summary,
    is_incident: row.is_incident === 1,
    from_authority: row.sender_authority ?? null,
    from_session_id: row.sender_authority === null ? null : (row.session_id ?? null),
    ...(replay === undefined ? {} : { replay }),
    ...(settlement === undefined ? {} : settlement),
  }
}

type SnapshotFilters = {
  currentName: string
  limit: number
  topics: string[]
  since: number | null
  before: number | null
  withPeer: string | null
  from: string | null
  to: string | null
}

function sessionRoster(ctx: TribeContext): SessionRoster {
  return ctx.stmts.sessionRoster.all() as Array<{ name: string; role: string | null }>
}

function filterRowsByTrust<Row extends Pick<FetchRow, "sender" | "topic">>(ctx: TribeContext, rows: Row[]): Row[] {
  if (rows.length === 0) return rows
  // `senderMayUseRegisteredTrustTopic` consults the roster only for a topic in
  // the registered trust set, and returns true without reading it for every
  // other topic. Reading the roster up front therefore compiled a statement
  // and scanned the whole `sessions` table on every attention read, almost
  // always to answer a question no row was asking. Materialise it only when a
  // row actually carries a registered trust topic; the filter below is
  // unchanged, so the admitted set is identical either way.
  if (!rows.some((r) => registeredTrustTierForTopic(r.topic))) return rows
  const roster = sessionRoster(ctx)
  return rows.filter((r) => senderMayUseRegisteredTrustTopic(r.topic, r.sender, roster))
}

function readUnackedDirectAttentionRows(ctx: TribeContext, owner: string, upto: number, limit: number): FetchRow[] {
  return ctx.stmts.selectUnackedAttention.all({
    $name: owner,
    $upto: upto,
    $limit: limit,
    ...readActedAfterBind(ctx.db, owner),
  }) as FetchRow[]
}

export function readUnackedAttentionRows(ctx: TribeContext, owner: string, upto: number, limit: number): FetchRow[] {
  return readUnackedDirectAttentionRows(ctx, owner, upto, limit)
}

/** 29327 - how many open balls one attention batch reads before it stops and
 *  reports the lookup unavailable. `pending_request` holds only OPEN balls (a
 *  close DELETEs the row), so a seat at this bound is pathological, not busy:
 *  the bound exists so a presentation never pays an unbounded read, and
 *  crossing it is REPORTED, never silently read as "owed". */
export const SETTLEMENT_LOOKUP_BUDGET = 500

type SettlementBatch = {
  labels: Map<string, AttentionSettlement>
  /** Present when the batch could not decide every row. A consumer must not
   *  read an unlabeled request row as owed work when it is set. */
  unavailable?: { status: "unavailable" | "partial"; budget: number; detail: string }
}

/** 29327 - one bounded indexed lookup per presentation batch that decides
 *  "still owed" from the TRACKER ALONE, then names the settler from the
 *  daemon's own settlement fact when one survives.
 *
 *  Only rows carrying a request id are decided: a row that never had a ball is
 *  ambient and keeps its existing rendering, and a row whose ball is still open
 *  keeps reading as owed. Everything else is the reported defect -
 *  `closePendingRequest` DELETEs the tracker row, so the copy that remains in
 *  `selectAttention`'s untracked branch is a closed ball presented as owed.
 *
 *  Nothing here re-derives settlement: the missing tracker row is the ONLY
 *  authority, and a settlement fact can change the name, never the obligation.
 *  The settler is read from `event.ball.settled`, the fact the daemon itself
 *  journals on every close, so no report row becomes a second authority. */
function settlementBatch(ctx: TribeContext, owner: string, rows: readonly FetchRow[]): SettlementBatch {
  const labels = new Map<string, AttentionSettlement>()
  const balled = rows.filter(
    (row): row is FetchRow & { request: string } => typeof row.request === "string" && row.request.length > 0,
  )
  if (balled.length === 0) return { labels }
  let open: Set<string>
  try {
    // 29327 — owner-scoped ON PURPOSE, and provably safe here: selectAttention
    // returns a row only when it is addressed to $name. Its untracked branch
    // filters `m.recipient = $name`; its tracked branch filters
    // `p.recipient = $name` (trackedAttentionPredicateSql). So every row in this
    // batch is $name-addressed and the ball that answers it belongs to $name.
    // The read where this was wrong is the fetch-ids one below, whose ids come
    // from the CLIENT and can name messages addressed to another seat (a
    // watch-role host): that one keys on the recipients the messages name.
    const openRows = ctx.stmts.selectOpenBallIdsForRecipient.all({
      $name: owner,
      $limit: SETTLEMENT_LOOKUP_BUDGET + 1,
    }) as Array<{ request_id: string; message_id: string }>
    if (openRows.length > SETTLEMENT_LOOKUP_BUDGET) {
      const detail = `${openRows.length} open balls for ${owner} exceed the settlement lookup budget`
      // 29327 (@cto): this is a FALLBACK, and a fallback without a cause is a
      // silent error. The batch could not decide every row because the read
      // stopped at the budget — the caller must never read that absence as
      // "nothing is owed", and the daemon's own log must say why it happened.
      log.warn?.(`attention settlement lookup stopped for "${owner}": ${detail}`)
      return { labels, unavailable: { status: "unavailable", budget: SETTLEMENT_LOOKUP_BUDGET, detail } }
    }
    open = new Set<string>()
    for (const row of openRows) {
      open.add(row.request_id)
      open.add(row.message_id)
    }
  } catch (error) {
    const detail = `open-ball read failed: ${error instanceof Error ? error.message : String(error)}`
    log.warn?.(`attention settlement lookup failed for "${owner}": ${detail}`)
    return { labels, unavailable: { status: "unavailable", budget: SETTLEMENT_LOOKUP_BUDGET, detail } }
  }
  const closed = balled.filter((row) => !open.has(row.id) && !open.has(row.request))
  for (const row of closed) labels.set(row.id, { settled: true })
  if (closed.length === 0) return { labels }
  const naming = closed.slice(0, SETTLEMENT_LOOKUP_BUDGET)
  let detail =
    naming.length < closed.length
      ? `settler naming covered ${naming.length} of ${closed.length} closed balls in this batch`
      : undefined
  if (detail !== undefined) log.warn?.(`attention settler naming is partial for "${owner}": ${detail}`)
  try {
    const factRows = ctx.stmts.selectSettlementFactsForRequests.all({
      $request_ids: JSON.stringify(naming.map((row) => row.request)),
    }) as BallOutcomeFactRow[]
    for (const factRow of factRows) {
      const fact = parseBallOutcomeFact(factRow)
      if (fact.kind !== "settled") continue
      const previous = labels.get(fact.message_id)
      if (previous === undefined) continue
      if (previous.settled_at !== undefined && Date.parse(previous.settled_at) > fact.settled_at) continue
      labels.set(fact.message_id, {
        settled: true,
        settled_by: fact.settled_by,
        settled_at: new Date(fact.settled_at).toISOString(),
        settlement_reason: fact.settlement,
        ...(fact.settled_by === fact.recipient ? {} : { by_another_owner: true as const }),
      })
    }
  } catch (error) {
    detail = `settlement naming failed: ${error instanceof Error ? error.message : String(error)}`
    log.warn?.(`attention settler naming failed for "${owner}": ${detail}`)
  }
  return detail === undefined
    ? { labels }
    : { labels, unavailable: { status: "partial", budget: SETTLEMENT_LOOKUP_BUDGET, detail } }
}

/** 29327 — the four answers one ids read may give about a message's ball. */
export type MessageIdSettlementState = "open" | "settled" | "untracked" | "undecided"

/** One row's verdict from an ids read, plus the settler naming that rides the
 *  SAME durable fact `settlementBatch` reads for the attention projection. */
export type MessageIdSettlementRead =
  | {
      settlement: "open"
      /** WHO holds an OPEN ball for this id. REQUIRED here: the consumer labels
       *  the row owed only when the identity it drains for is in this set, and
       *  presents it as "open under <owner>" otherwise. A set, not a scalar: a
       *  per-owner broadcast carries one ball per owner for one message id. */
      owners: string[]
      /** Settlement facts already recorded for this ball, from the SAME
       *  snapshot as `owners`. `owner` is the recipient whose ball closed;
       *  `reason` is the fact's own settlement reason, so the reader can tell
       *  an answer from a manual close, an incident clear, a gc expiry, a
       *  sender withdrawal or an offline-owner close. Present on `open` only,
       *  when at least one owner's row of a shared ball has closed. */
      settlements?: Array<{ owner: string; settled_by: string; settled_at: string; reason: string }>
    }
  | {
      settlement: "settled"
      settled_by?: string
      settled_at?: string
      settlement_reason?: BallSettlementReason
      by_another_owner?: true
    }
  | { settlement: "untracked" | "undecided" }

/** What one ids read answered: a verdict for every row it returns, the ids it
 *  was asked about and the daemon knows nothing of, and — when it could not
 *  decide — the bounded cause the caller must render and log. */
export type MessageIdSettlementBatch = {
  verdicts: Map<string, MessageIdSettlementRead>
  unresolved: string[]
  unavailable?: SettlementBatch["unavailable"]
}

/**
 * One batched, budgeted verdict for a set of message ids, for ONE owner: the
 * pre-drain settlement read the ag host makes before it
 * offers a batch of channel events to a turn.
 *
 * `open` / `settled` / `untracked` are decided from the same two durable facts
 * the attention projection uses, never from a synthesis: `pending_request` holds
 * every OPEN ball (a close DELETEs the row, so a balled message with no open row
 * for this owner has closed — the same reading `settlementBatch` reports), and
 * the daemon's own `event.ball.settled` fact names the settler. `untracked` is
 * `messages.request` being NULL — the message never opened a ball — and it is
 * reported EXPLICITLY, because a consumer that inferred state from a missing
 * label would read an untracked request as owed.
 *
 * `undecided` is not a fifth fact: it is what EVERY row of the batch answers
 * when the read stops at its budget or a query fails, and the caller receives
 * the cause. Report nothing silently: an id the daemon has no message for lands
 * in `unresolved` rather than being answered as `untracked`.
 *
 * The owner set and the settlement facts that name a settler come from ONE
 * snapshot. A close landing between the open-ball read and the fact read would
 * otherwise let a row report a live owner AND a settler at once. SQLite gives a
 * snapshot per transaction, so the whole read runs inside one.
 */
function settlementReadForMessageIds(
  ctx: TribeContext,
  owner: string,
  messageIds: readonly string[],
): MessageIdSettlementBatch {
  try {
    return ctx.db.transaction(() => settlementReadInOneSnapshot(ctx, owner, messageIds))()
  } catch (error) {
    const detail = `settlement snapshot failed: ${error instanceof Error ? error.message : String(error)}`
    const verdicts = new Map<string, MessageIdSettlementRead>()
    for (const id of messageIds) verdicts.set(id, { settlement: "undecided" })
    log.warn?.(`attention settlement read could not decide ${messageIds.length} id(s) for "${owner}": ${detail}`)
    return {
      verdicts,
      unresolved: [],
      unavailable: { status: "unavailable", budget: SETTLEMENT_LOOKUP_BUDGET, detail },
    }
  }
}

function settlementReadInOneSnapshot(
  ctx: TribeContext,
  owner: string,
  messageIds: readonly string[],
): MessageIdSettlementBatch {
  const verdicts = new Map<string, MessageIdSettlementRead>()
  const unresolved: string[] = []
  if (messageIds.length === 0) return { verdicts, unresolved }
  const undecidedEverywhere = (detail: string): MessageIdSettlementBatch => {
    for (const id of messageIds) verdicts.set(id, { settlement: "undecided" })
    log.warn?.(`attention settlement read could not decide ${messageIds.length} id(s) for "${owner}": ${detail}`)
    return { verdicts, unresolved, unavailable: { status: "unavailable", budget: SETTLEMENT_LOOKUP_BUDGET, detail } }
  }
  const requests = new Map<string, string>()
  try {
    const placeholders = messageIds.map(() => "?").join(", ")
    const rows = ctx.db
      .prepare(
        assertSingleStatement(`
        SELECT id, request
        FROM messages
        WHERE id IN (${placeholders})
          AND kind != 'event'
        UNION
        SELECT id, request
        FROM messages_archive
        WHERE id IN (${placeholders})
          AND kind != 'event'
      `),
      )
      .all(...messageIds, ...messageIds) as Array<{ id: string; request: string | null }>
    for (const row of rows) requests.set(row.id, row.request ?? "")
  } catch (error) {
    return undecidedEverywhere(`message-id read failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  for (const id of messageIds) if (!requests.has(id)) unresolved.push(id)
  try {
    // 29327 (@cto verdict 2026-10-17, ruling 2, corrected against C1) — decide
    // owed-ness from the IDS ALONE. Owner-scoping fails for a watch-role adapter
    // (the ball belongs to the target persona, not to the seat asking), and
    // recipient-scoping fails for a `*` broadcast, whose ball is opened once per
    // owner and so never carries `*` as a recipient. The ids are what the batch
    // is actually asking about; ask the tracker about exactly those.
    const askedRequestIds = [...new Set([...requests.values()].filter((request) => request !== ""))]
    const openRows = ctx.stmts.selectOpenBallIdsForMessageIds.all({
      $request_ids: JSON.stringify(askedRequestIds),
      $message_ids: JSON.stringify(messageIds),
      $limit: SETTLEMENT_LOOKUP_BUDGET + 1,
    }) as Array<{ request_id: string; message_id: string; owner: string }>
    if (openRows.length > SETTLEMENT_LOOKUP_BUDGET) {
      return undecidedEverywhere(
        `${openRows.length} open balls for the ids in this batch exceed the settlement lookup budget (asked by "${owner}")`,
      )
    }
    // The SAME rows also say WHO holds each open ball. The verdict stays the
    // tracker's (`open`); the owner set is a FACT, never a label, and the
    // reader compares it against the identity it drains for. A set, not a
    // scalar: a per-owner broadcast opens one ball per owner for one message id.
    const ownersByKey = new Map<string, Set<string>>()
    for (const row of openRows) {
      for (const key of [row.request_id, row.message_id]) {
        const owners = ownersByKey.get(key) ?? new Set<string>()
        owners.add(row.owner)
        ownersByKey.set(key, owners)
      }
    }
    const ownersOfOpenBall = (id: string, request: string): string[] => {
      const owners = new Set<string>()
      for (const key of request === "" ? [id] : [id, request]) {
        for (const name of ownersByKey.get(key) ?? []) owners.add(name)
      }
      return [...owners].sort()
    }
    for (const [id, request] of requests) {
      const owners = ownersOfOpenBall(id, request)
      if (request === "") verdicts.set(id, { settlement: "untracked" })
      else if (owners.length > 0) verdicts.set(id, { settlement: "open", owners })
      else verdicts.set(id, { settlement: "settled" })
    }
    // The facts ride the OPEN rows too, from this same transaction. A per-owner
    // broadcast shares one request id, so owner A's closed ball and owner B's
    // still-open one are the same request: without the facts, "open under B" and
    // "A already answered" are indistinguishable and a consumer would tell A its
    // answered row was reassigned.
    const factRequestIds = [
      ...new Set(
        [...requests.entries()]
          .filter(([id]) => {
            const state = verdicts.get(id)?.settlement
            return state === "open" || state === "settled"
          })
          .map(([, request]) => request)
          .filter((request) => request !== ""),
      ),
    ]
    if (factRequestIds.length === 0) return { verdicts, unresolved }
    const factRows = ctx.stmts.selectSettlementFactsForRequests.all({
      $request_ids: JSON.stringify(factRequestIds),
    }) as BallOutcomeFactRow[]
    // Every fact row is accounted for and said out loud at debug, never dropped
    // in silence. Only ONE shape is skipped: a row naming a request this batch
    // was not asked about (the read answers only about the ids it was asked
    // about). The other two are DELIVERED in the request's `settlements` and
    // only decline to name the settler: no settled verdict for that message in
    // this batch, or a newer fact already won the naming.
    let offBatchFacts = 0
    let unsettledFacts = 0
    let supersededFacts = 0
    const askedRequests = new Set(factRequestIds)
    const newestSettledAt = new Map<string, number>()
    const settlementsByRequest = new Map<
      string,
      Array<{ owner: string; settled_by: string; settled_at: string; reason: string }>
    >()
    for (const factRow of factRows) {
      const fact = parseBallOutcomeFact(factRow)
      if (fact.kind !== "settled") continue
      // A fact is admitted by the key this read indexes by, its request id: a
      // shared request carries one fact per owner, and a fact recorded under
      // another message of the same request still belongs to this ball.
      if (!askedRequests.has(fact.request_id)) {
        offBatchFacts += 1
        continue
      }
      settlementsByRequest.set(fact.request_id, [
        ...(settlementsByRequest.get(fact.request_id) ?? []),
        {
          owner: fact.recipient,
          settled_by: fact.settled_by,
          settled_at: new Date(fact.settled_at).toISOString(),
          reason: fact.settlement,
        },
      ])
      const current = verdicts.get(fact.message_id)
      // Admitted above, so the fact still rides its request's `settlements`;
      // it just cannot name the settler, because this batch carries no settled
      // verdict for its message id. A shared open ball's facts land here.
      if (current === undefined || current.settlement !== "settled") {
        unsettledFacts += 1
        continue
      }
      const newest = newestSettledAt.get(fact.message_id)
      if (newest !== undefined && newest >= fact.settled_at) {
        supersededFacts += 1
        continue
      }
      newestSettledAt.set(fact.message_id, fact.settled_at)
      verdicts.set(fact.message_id, {
        settlement: "settled",
        settled_by: fact.settled_by,
        settled_at: new Date(fact.settled_at).toISOString(),
        settlement_reason: fact.settlement,
        ...(fact.settled_by === fact.recipient ? {} : { by_another_owner: true as const }),
      })
    }
    for (const [id, request] of requests) {
      const current = verdicts.get(id)
      if (current?.settlement !== "open" || request === "") continue
      const listed = settlementsByRequest.get(request)
      if (listed !== undefined && listed.length > 0) verdicts.set(id, { ...current, settlements: listed })
    }
    if (offBatchFacts > 0 || unsettledFacts > 0 || supersededFacts > 0) {
      log.debug?.(
        `settlement facts for "${owner}": ${offBatchFacts} of ${factRows.length} skipped (a request this batch was not asked about); ${unsettledFacts} delivered but naming no settler (no settled verdict for that message in this batch); ${supersededFacts} delivered but naming no settler (a newer fact won the naming)`,
      )
    }
  } catch (error) {
    return undecidedEverywhere(`open-ball read failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { verdicts, unresolved }
}

/** One canonical attention projection for fetch and inbox-wait carriage.
 * Untracked direct rows retire on delivery acknowledgement. Every owned
 * tracked actionable remains until its pending owner sends TAKING or settles
 * the ball. Incident notifications stay visible only in pending_balls. */
export function readAttentionProjection(
  ctx: TribeContext,
  owner: string,
  now = Date.now(),
  alreadyDeliveredSeq = 0,
  transportOpts?: Pick<HandlerOpts, "getActiveSessionInfo" | "inboxWait">,
): {
  attentionRows: FetchRow[]
  /** 38730 (@cto e324926d): the rows that are still OWED. A hand-closed ball's
   *  row stays in `attentionRows` so the fetch still presents it labeled
   *  `settled` (29327), but it is no longer unread work: counts and the Stop
   *  hook's inbox-status read this set, never the presentation set. */
  unreadRows: FetchRow[]
  pendingBalls: PendingBall[]
  untakenPendingBalls: PendingBall[]
  owedPendingBalls: PendingBall[]
  actionableCount: number
  /** 33312: owned incidents whose quiet-until has not passed. Owned, not owed --
   *  the count is a named exclusion, never part of `owedPendingBalls`. */
  acknowledgedIncidentCount: number
  attention: AttentionProjection
} {
  // #38555: the acted-after rule (acted-after.ts) binds this seat's push high-water mark and its last action.
  const params = { $name: owner, ...readActedAfterBind(ctx.db, owner) }
  const attentionRows = filterRowsByTrust(ctx, ctx.stmts.selectAttention.all(params) as FetchRow[])
  // 29327 - the tracker's own answer for this batch: which of these rows still
  // own an open ball. A closed ball leaves no tracker row, so what remains is
  // settled work and must say so rather than reading as owed.
  const settlement = settlementBatch(ctx, owner, attentionRows)
  // 27346 - what the mailbox cursor has already shown this seat. The tracked
  // branch of selectAttention keeps an untaken ball visible past the cursor on
  // purpose (22203), so a row at or below it is being RE-presented: it must say
  // so instead of reading as a fresh instruction. The untracked branch is
  // already gated above the cursor by SQL, so those rows mark replay=false.
  const mailboxCursor = ctx.stmts.getMailboxCursor.get({ $recipient: owner }) as {
    last_actionable_seq: number
  } | null
  const lastActionableSeq = mailboxCursor?.last_actionable_seq ?? 0
  // 27346 - "already shown" has two delivery records, and the row is a replay
  // once either is past it: the mailbox cursor (a MODEL read acknowledged it)
  // and the ambient session cursor (this seat's transport was handed it). The
  // pane drain reads with `receipt:false` (21757), so it never advances the
  // mailbox cursor — yet it does deliver every returned row to the pane and
  // advance the ambient cursor. Consulting only the mailbox cursor made the
  // second drain re-forward the same unacknowledged row as `replay=false`
  // (@dev/11 review1837 counterexample: an OPEN tracked row above the cursor,
  // and a settled row the cursor never reached, both read as new).
  const shownThrough = Math.max(lastActionableSeq, alreadyDeliveredSeq)
  const pendingBalls = pendingBallsForOwner(ctx, owner, now)
  const sentRows = ctx.stmts.selectPendingForSender.all({ $sender: owner }) as PendingBallRow[]
  const transport =
    sentRows.length === 0 || transportOpts === undefined
      ? null
      : ownerTransportObservationProjector(ctx, transportOpts, now, false)
  // With no transport source wired, liveness was not measured. Serve the sent
  // rows with an explicit `unknown` state instead of refusing the read: the
  // alternative is that a seat sees none of what it sent.
  const sentBalls = sortPendingBalls(sentRows.map((row) => pendingBall(row, now))).map((ball) => ({
    ...ball,
    ...(transport === null ? unmeasuredTransportObservation(now) : transport.observe(ball.recipient)),
  }))
  const sentOfflineBalls = transport === null ? sentBalls : sentBalls.filter((ball) => !ball.owner_transport_live)
  const sentPreview = sentOfflineBalls.slice(0, ATTENTION_PENDING_BALL_LIMIT)
  const untakenRequestIds = untakenPendingRequestIds(ctx, owner)
  const untakenPendingBalls = pendingBalls.filter((ball) => untakenRequestIds.has(ball.request_id))
  const owedPendingBalls: PendingBall[] = []
  let acknowledgedIncidentCount = 0
  for (const ball of pendingBalls) {
    if (ballOwed(ball, !untakenRequestIds.has(ball.request_id))) {
      owedPendingBalls.push(ball)
    } else if (ball.request_kind === "incident") {
      acknowledgedIncidentCount++
    }
  }
  // 38730: the count is "what is owed". Applied here, after the one settlement
  // decision above, so count and presentation cannot disagree about `settled`.
  const unreadRows = attentionRows.filter((row) => settlement.labels.get(row.id)?.settled !== true)
  const actionableCount = unreadRows.length
  // pendingBalls is already in the shared order (sortPendingBalls); the preview only bounds it.
  const pendingPreview = attentionPendingPreview(pendingBalls)
  const shown = new Set(pendingPreview)
  const withheld = pendingBalls.filter((ball) => !shown.has(ball))
  const withheldRequests = withheld.filter((ball) => ball.request_kind !== "incident").length
  const withheldIncidents = withheld.length - withheldRequests
  // wake removal 1 (@cto 8daafaf6 item 1, then 4d3f3a83 REVISE) — the bounded
  // preview cannot carry a due transition for a ball outside it: with 10 older
  // overdue balls filling the 10-row preview, an 11th ball that newly passes
  // its due is withheld and its transition is silent. The adapter's new-due
  // decision needs one fact over the COMPLETE owned set, before the cap: the
  // LATEST overdue due time. A monotone watermark rises whenever any ball newly
  // passes its due, and never falls, so settling a preview row cannot expose an
  // already-overdue hidden row as falsely new. The preview stays a display bound.
  const newestOverdueDueAt = pendingBalls.reduce<number | null>((latest, ball) => {
    if (ball.status !== "expired" || ball.expires_at === null) return latest
    const due = Date.parse(ball.expires_at)
    if (!Number.isFinite(due)) return latest
    return latest === null || due > latest ? due : latest
  }, null)
  // 21757 — retention's prune notice rides every projection of this owner's
  // attention until a canonical read clears it (handleFetch, at the
  // touchMailboxAttentionRead site). A dormant seat that returns is told
  // what it can no longer see; it never starts silently at a new floor.
  const prune = ctx.stmts.selectMailboxPrune.get({ $recipient: owner }) as {
    pruned_count: number
    pruned_before: number
    recorded_at: number
  } | null
  const pruned =
    prune === null
      ? {}
      : {
          pruned: {
            count: prune.pruned_count,
            before: new Date(prune.pruned_before).toISOString(),
            recorded_at: new Date(prune.recorded_at).toISOString(),
          },
        }
  return {
    attentionRows,
    unreadRows,
    pendingBalls,
    untakenPendingBalls,
    owedPendingBalls,
    actionableCount,
    acknowledgedIncidentCount,
    attention: {
      ...pruned,
      actionable_unread: attentionRows.map((row) =>
        fetchEvent(row, row.rowid <= shownThrough, settlement.labels.get(row.id)),
      ),
      ...(settlement.unavailable === undefined ? {} : { settlement_lookup: settlement.unavailable }),
      pending_balls: pendingPreview,
      sent_offline_balls: sentPreview,
      sent_offline_balls_summary: {
        total: sentOfflineBalls.length,
        oldest_age_ms: sentOfflineBalls.reduce((oldest, ball) => Math.max(oldest, ball.age_ms), 0),
        truncated: sentPreview.length < sentOfflineBalls.length,
      },
      pending_balls_summary: {
        total: pendingBalls.length,
        owed_count: owedPendingBalls.length,
        acknowledged_incident_count: acknowledgedIncidentCount,
        oldest_age_ms: pendingBalls.reduce((oldest, ball) => Math.max(oldest, ball.age_ms), 0),
        truncated: withheld.length > 0,
        newest_overdue_due_at: newestOverdueDueAt,
        ...(withheld.length === 0
          ? {}
          : {
              withheld: {
                total: withheld.length,
                by_kind: { request: withheldRequests, incident: withheldIncidents },
              },
            }),
      },
    },
  }
}

/**
 * 44817 — the SQL side of a topic-filtered snapshot read. `matchesGlob` used to
 * run only in JS after paging `messages` by rowid, so a topic with no rows
 * walked every non-event row (~690 ms warm on a copy of the live database) and
 * the live call passed the 10 s client timeout. Each literal topic becomes
 * `topic = ?`; each glob its literal prefix as `topic GLOB '<prefix>*'`, which
 * `idx_messages_topic_rowid_nonevent` seeks. Both are supersets of what
 * `matchesGlob` accepts (the JS check still runs on the returned rows), so an
 * interior wildcard or an escaped metachar only widens the seek. A multi-topic
 * read composes them into an OR; SQLite's OR optimization skips partial
 * indexes, so it seeks the older non-partial (topic, ts) index instead — still
 * bounded per topic, never a table scan.
 */
export function topicPreFilter(topics: string[]): { conditions: string[]; params: Record<string, string> } | null {
  if (topics.includes("*")) return null
  const literals: string[] = []
  const prefixes: string[] = []
  for (const topic of topics) {
    const star = topic.indexOf("*")
    if (star === -1) literals.push(topic)
    else if (star === 0) return null
    else prefixes.push(topic.slice(0, star))
  }
  const conditions: string[] = []
  const params: Record<string, string> = {}
  if (literals.length === 1) {
    conditions.push("topic = $topic0")
    params.$topic0 = literals[0]!
  } else if (literals.length > 1) {
    conditions.push(`topic IN (${literals.map((_, i) => `$topic${i}`).join(", ")})`)
    literals.forEach((literal, i) => {
      params[`$topic${i}`] = literal
    })
  }
  prefixes.forEach((prefix, i) => {
    conditions.push(`topic GLOB $topicGlob${i}`)
    // GLOB reads `?` and `[` as metachars even on the literal part.
    params[`$topicGlob${i}`] = `${prefix.replace(/[?[]/g, (c) => (c === "?" ? "[?]" : "[[]"))}*`
  })
  return conditions.length === 0 ? null : { conditions, params }
}

function querySnapshotRows(
  ctx: TribeContext,
  filters: SnapshotFilters,
  eligiblePage: boolean,
): { rows: FetchRow[]; hasMore: boolean } {
  // Advancing reads keep their original selection budget: excluded rows
  // contribute cursor progress. Only history snapshots need eligible lookahead.
  const scanMatches = eligiblePage || filters.topics.length > 0
  const budget = filters.limit + (eligiblePage ? 1 : 0)
  const conditions = ["kind != 'event'"]
  const params: Record<string, number | string> = {
    $limit: scanMatches ? TRIBE_FETCH_TOPICS_WINDOW : filters.limit,
  }

  if (filters.since !== null) {
    conditions.push("rowid > $since")
    params.$since = filters.since
  }
  // 29947 — an older bound. A `--before` read starts BELOW the newest visible
  // row, so a caller's floor is reachable without a second paging
  // implementation; the rows still come back chronologically (DESC then
  // reversed), matching every other snapshot read.
  if (filters.before !== null) {
    conditions.push("rowid < $before")
    params.$before = filters.before
  } else if (filters.since === null && scanMatches) {
    conditions.push("rowid < $before")
    params.$before = Number.MAX_SAFE_INTEGER
  }
  if (filters.withPeer !== null) {
    conditions.push("((sender = $self AND recipient = $peer) OR (sender = $peer AND recipient = $self))")
    params.$self = filters.currentName
    params.$peer = filters.withPeer
  }
  if (filters.from !== null) {
    conditions.push("sender = $from")
    params.$from = filters.from
  }
  if (filters.to !== null) {
    conditions.push("recipient = $to")
    params.$to = filters.to
  }
  // 44817 — topics are a SQL pre-filter, not a post-scan. The glob itself
  // stays in JS below; what goes into SQL is a SUPERSET of its matches, so no
  // matching row is dropped and an unsupported glob only costs a wider seek.
  const topicFilter = filters.topics.length > 0 ? topicPreFilter(filters.topics) : null
  if (topicFilter !== null) {
    conditions.push(`(${topicFilter.conditions.join(" OR ")})`)
    Object.assign(params, topicFilter.params)
  }

  const order = filters.since !== null ? "ASC" : "DESC"
  const query = ctx.db.prepare(
    assertSingleStatement(`
      SELECT id, rowid, type, sender, recipient, content, bead_id, ref, reply, ts, delivery, topic, room_id, summary,
             attention_required, wakes_owner, is_incident, sender_authority, session_id, request
      FROM messages
      WHERE ${conditions.join("\n        AND ")}
      ORDER BY rowid ${order}
      LIMIT $limit
    `),
  )
  const rows: FetchRow[] = []
  // The limit is a MATCH budget, never a scan cap. Unrelated traffic must not
  // turn a retained topic into an empty result (28539).
  while (true) {
    const page = query.all(params) as FetchRow[]
    const trusted = scanMatches ? filterRowsByTrust(ctx, page) : page
    rows.push(
      ...(filters.topics.length > 0 ? trusted.filter((row) => matchesGlob(filters.topics, row.topic)) : trusted),
    )
    const lastRow = page.at(-1)
    if (!lastRow || !scanMatches || rows.length >= budget || page.length < Number(params.$limit)) {
      break
    }
    params[filters.since !== null ? "$since" : "$before"] = lastRow.rowid
  }
  // Remove lookahead before reversal and before the caller computes cursors.
  const selected = rows.slice(0, filters.limit)
  return { rows: filters.since !== null ? selected : selected.reverse(), hasMore: rows.length > filters.limit }
}

function rowMatchesSnapshotFilters(row: FetchRow, filters: Omit<SnapshotFilters, "limit">): boolean {
  if (filters.since !== null && row.rowid <= filters.since) return false
  if (filters.before !== null && row.rowid >= filters.before) return false
  if (
    filters.withPeer !== null &&
    !(
      (row.sender === filters.currentName && row.recipient === filters.withPeer) ||
      (row.sender === filters.withPeer && row.recipient === filters.currentName)
    )
  ) {
    return false
  }
  if (filters.from !== null && row.sender !== filters.from) return false
  if (filters.to !== null && row.recipient !== filters.to) return false
  return true
}

/**
 * The session's stored subscription, as bound parameters for `getInboxRows`.
 *
 * Deliberately mirrors `shouldDeliver` in with-broadcast.ts, which governs the
 * push wakeup — the two must agree or a seat's subscription would mean one thing
 * when pushed and another when pulled. A session with no row yet defaults to
 * `normal` with no mute, matching that function's `if (!filter) return true`.
 */
function inboxFilterParams(ctx: TribeContext): {
  $filter_mode: string
  $filter_mute: string | null
  $filter_until: number | null
  $now: number
} {
  const filter = ctx.stmts.getSessionFilter.get({ $id: ctx.sessionId }) as
    | { filter_mode: string | null; filter_mute: string | null; filter_until: number | null }
    | undefined
  return {
    $filter_mode: filter?.filter_mode || "normal",
    $filter_mute: filter?.filter_mute ?? null,
    $filter_until: filter?.filter_until ?? null,
    $now: Date.now(),
  }
}

function handleFetch(ctx: TribeContext, a: ToolArgs, opts?: HandlerOpts): ToolResult {
  // 24284 — acknowledgement rides delivery. Read once here; the socket can die
  // between now and the write, which is exactly the case this gate covers.
  const deliveryAlive = (): boolean => opts?.callerDeliveryAlive?.() ?? true
  // 39440 — and the write has to HAPPEN: `deliveryAlive()` alone cannot see a
  // caller whose 10 s CLI deadline expired while this handler was blocked in a
  // SQLite write (the destroyed flag only flips when the event loop runs).
  // With a delivery queue the acknowledgement waits for a successful write.
  const deliver = (acknowledge: () => void): void => {
    const queue = opts?.onDelivered
    if (queue === undefined) acknowledge()
    else queue(acknowledge)
  }
  // 28909 — the bound lives in ONE place (tribe-wire/lib/fetch-limits, shared
  // with the CLI's pre-connect check) and an out-of-range limit is REFUSED by
  // name, never silently clamped to the default: `limit: 1000` used to return
  // exactly the 50 rows of `limit: 50` with no word said, for every MCP caller
  // (the measured complaint of this bead).
  const limitRefusal = fetchLimitOutOfRangeMessage(a.limit)
  if (limitRefusal !== undefined) return jsonResult({ error: limitRefusal })
  const limit = typeof a.limit === "number" ? a.limit : TRIBE_FETCH_DEFAULT_LIMIT
  const topics = normalizeStringArray(a.topics)
  if (a.topics !== undefined && topics === null) {
    return jsonResult({ error: "topics must be an array of strings." })
  }

  // Topic-filtered reads are SNAPSHOTS (@km/tribe/19785): filters = views,
  // the default drain is the ONE cursor-advancing consumer. The old behavior
  // advanced past the last MATCHING row, silently consuming non-matching rows
  // in the gap — message loss (NO SILENT ERRORS class). An explicit
  // advance:true with topics would be that loss on request — reject it loudly.
  const topicsAreSnapshot = topics !== null && topics.length > 0
  // 21757 — `receipt:false` says no model is behind this read: an adapter
  // wake-up drain or a host-stream relay that forwards fire-and-forget and
  // can never know the model saw a row. Such a read still returns the
  // attention projection and may advance the AMBIENT cursor (delivery
  // progress for events), but it must not acknowledge the mailbox cursor
  // and must not count as the seat's attention read: acknowledgement is
  // reserved for a read that delivers rows into the context of the model
  // that will act on them, and the read receipt is what health:inbox-stale
  // measures a dark seat by. Default true: every model-initiated read is a
  // receipt, as before.
  if (a.receipt !== undefined && typeof a.receipt !== "boolean") {
    return jsonResult({ error: "receipt must be a boolean when given (21757)." })
  }
  const isReceipt = a.receipt !== false
  if (topicsAreSnapshot && a.advance === true) {
    return jsonResult({
      error: "topics reads are snapshots and never advance the cursor — drain without topics to advance (19785).",
    })
  }

  const cursor = ctx.stmts.getInboxCursor.get({ $id: ctx.sessionId }) as { last_inbox_pull_seq: number } | null
  const currentName = ctx.getName()
  let rows: FetchRow[]
  let attentionRows: FetchRow[] = []
  let attention: AttentionProjection | null = null
  let shouldAdvance = false
  let historyPage: { has_more: boolean; next: { before: number } | { since: number } | null } | undefined
  let exhaustedTo: number | null = null
  let cursorBase = cursor?.last_inbox_pull_seq ?? 0
  const since = typeof a.since === "number" ? a.since : null
  if (since !== null) cursorBase = since
  // 29947 — the older bound. Refused by name rather than read as an empty
  // window: a caller that passed a bad value and got `events: []` would read
  // "nothing older exists", which is the NO SILENT ERRORS class.
  if (a.before !== undefined && (typeof a.before !== "number" || !Number.isFinite(a.before) || a.before < 0)) {
    return jsonResult({ error: "before must be a finite non-negative row id." })
  }
  const before = typeof a.before === "number" ? a.before : null
  // @cto API GO on 29947, condition 1: a before read never advances, refused
  // by name the way topics + advance is (19785), rather than silently ignoring
  // the request while since + before + advance would have advanced.
  if (before !== null && a.advance === true) {
    return jsonResult({
      error: "before reads are snapshots and never advance the cursor — omit advance with a before bound (29947).",
    })
  }
  // Condition 2: a bound that can select NO row is refused by name, never
  // answered as an empty list. Row ids start at 1, so before <= 1 selects
  // nothing, and the open range (since, before) holds a row id only when
  // before - since >= 2.
  if (before !== null && before <= 1) {
    return jsonResult({ error: `before ${before} selects no row: row ids start at 1; pass a bound above 1.` })
  }
  if (since !== null && before !== null) {
    // A row id is an INTEGER, so a fractional range can still hold one:
    // since 1.5 .. before 3 contains row 2, and since 0.5 .. before 1.5
    // contains row 1. Refuse only when no integer k with k >= 1 and
    // since < k < before can exist (review 4dd81b0b).
    const firstRow = Math.max(1, Math.floor(since) + 1)
    if (firstRow >= before) {
      return jsonResult({
        error: `since ${since} and before ${before} select no row id: no integer row lies strictly between them.`,
      })
    }
  }
  const withPeer = typeof a.with === "string" && a.with.length > 0 ? a.with : null
  const from = typeof a.from === "string" && a.from.length > 0 ? a.from : null
  const to = typeof a.to === "string" && a.to.length > 0 ? a.to : null
  const snapshotFilters = { currentName, since, before, withPeer, from, to, topics: topics ?? [] }

  // 29327 — an ids read is a SNAPSHOT the caller may ask about specific
  // messages with, so it is also where the ag host reads the state of the balls
  // behind the batch it is about to present. One verdict per returned row.
  let idsSettlement: MessageIdSettlementBatch | undefined
  const ids = normalizeStringArray(a.ids)
  if (a.ids !== undefined && ids === null) {
    return jsonResult({ error: "ids must be an array of strings." })
  }

  if (ids && ids.length > 0) {
    const snapshot = ctx.db.transaction(() => {
      const placeholders = ids.map(() => "?").join(", ")
      // 27425 — requested-id EXISTENCE is decided over EVERY requested id, with no result
      // window: the response `LIMIT` below must not make a persisted custom (non-uuid) id
      // look like an abbreviation. The rows that come back keep their existing limit,
      // filter and order — only this existence set is independent of them.
      const persistedIds = new Set(
        (
          ctx.db
            .prepare(
              assertSingleStatement(`
            SELECT id
            FROM messages
            WHERE id IN (${placeholders})
              AND kind != 'event'
            UNION
            SELECT id FROM messages_archive
            WHERE id IN (${placeholders}) AND kind != 'event'
          `),
            )
            .all(...ids, ...ids) as Array<{ id: string }>
        ).map((r) => r.id),
      )
      // Both retention tiers keep closed request membership; the tracker also
      // carries correlations whose key differs from the original message's key.
      const memberSql = `
      SELECT id, request FROM messages
      WHERE request IN (SELECT value FROM json_each($ids)) AND kind != 'event'
      UNION
      SELECT id, request FROM messages_archive
      WHERE request IN (SELECT value FROM json_each($ids)) AND kind != 'event'
      UNION
      SELECT message_id AS id, request_id AS request FROM pending_request
      WHERE request_id IN (SELECT value FROM json_each($ids))
    `
      const requestSizes = new Map(
        (
          ctx.db
            .prepare(
              assertSingleStatement(`
        SELECT request, COUNT(*) AS total FROM (${memberSql}) GROUP BY request
      `),
            )
            .all({ $ids: JSON.stringify(ids) }) as Array<{ request: string; total: number }>
        ).map((row) => [row.request, row.total]),
      )
      // 28909 — a requested id that is neither persisted nor a canonical uuid is
      // a PREFIX, not a typo: resolve it when it names exactly one persisted id
      // and refuse it BY NAME when it is too short, matches nothing, or matches
      // several ids (listing the candidates). This preserves 27425 — an
      // abbreviation is never answered as an empty list the caller reads as "no
      // such message" (NO SILENT ERRORS). The exact-match set above runs FIRST, so
      // a persisted id that is not a uuid (tribe.send accepts any non-empty client
      // id) still resolves and is never treated as a prefix.
      const lookupIds: string[] = []
      const prefixRefusals: string[] = []
      for (const id of ids) {
        if (persistedIds.has(id) || requestSizes.has(id) || isFullMessageId(id)) {
          lookupIds.push(id)
          continue
        }
        const outcome = resolveMessageIdPrefix(ctx, id)
        if (outcome.kind === "resolved") lookupIds.push(outcome.id)
        else prefixRefusals.push(outcome.message)
      }
      if (prefixRefusals.length > 0) {
        return { error: prefixRefusals.join(" ") }
      }
      const expanded = new Map<string, number>()
      const messageIds = new Set<string>()
      const unknownIds = new Set<string>()
      for (const id of lookupIds) {
        const total = requestSizes.get(id)
        if (persistedIds.has(id) || total === undefined) {
          messageIds.add(id)
          if (!persistedIds.has(id)) unknownIds.add(id)
          continue
        }
        expanded.set(id, total)
      }
      if (expanded.size > 0) {
        const members = ctx.db
          .prepare(
            assertSingleStatement(`
        SELECT DISTINCT members.id, COALESCE(hot.rowid, archived.seq) AS sequence FROM (${memberSql}) AS members
        LEFT JOIN messages AS hot ON hot.id = members.id
        LEFT JOIN messages_archive AS archived ON archived.id = members.id
        WHERE members.request IN (SELECT value FROM json_each($requests))
        ORDER BY sequence, members.id
        LIMIT $limit
      `),
          )
          .all({ $ids: JSON.stringify(ids), $requests: JSON.stringify([...expanded.keys()]), $limit: limit }) as Array<{
          id: string
        }>
        for (const member of members) messageIds.add(member.id)
      }
      const resolvedIds = [...messageIds]
      if (resolvedIds.length === 0) {
        return {
          rows: [] as FetchRow[],
          settlement: {
            verdicts: new Map<string, MessageIdSettlementRead>(),
            unresolved: [...unknownIds],
          } as MessageIdSettlementBatch,
        }
      }
      const lookupPlaceholders = resolvedIds.map(() => "?").join(", ")
      const selected = ctx.db
        .prepare(
          assertSingleStatement(`
        SELECT id, rowid, type, sender, recipient, content, bead_id, ref, reply, ts, delivery, topic, room_id, summary,
               attention_required, wakes_owner, is_incident, sender_authority, session_id, request,
               0 AS body_archived
        FROM messages
        WHERE id IN (${lookupPlaceholders})
          AND kind != 'event'
        UNION ALL
        SELECT id, seq AS rowid, type, sender, recipient, '' AS content, bead_id, ref, reply, ts, delivery, topic, room_id, summary,
               attention_required, 0 AS wakes_owner, is_incident, sender_authority, session_id, request,
               1 AS body_archived
        FROM messages_archive AS archived
        WHERE id IN (${lookupPlaceholders}) AND kind != 'event'
          AND NOT EXISTS (SELECT 1 FROM messages AS hot WHERE hot.id = archived.id AND hot.kind != 'event')
        ORDER BY rowid ASC
        LIMIT ?
      `),
        )
        .all(...resolvedIds, ...resolvedIds, limit) as FetchRow[]
      const byId = new Map(selected.map((r) => [r.id, r]))
      const selectedRows = resolvedIds
        .map((id) => byId.get(id))
        .filter((r): r is FetchRow => !!r)
        .filter((r) => rowMatchesSnapshotFilters(r, snapshotFilters))
      const settlement = settlementReadForMessageIds(ctx, currentName, resolvedIds)
      settlement.unresolved = [...unknownIds].filter((id) => settlement.unresolved.includes(id))
      const partial: string[] = []
      const partialRequests: string[] = []
      const returned = new Map(
        (
          ctx.db
            .prepare(
              assertSingleStatement(`
          SELECT request, COUNT(*) AS total FROM (${memberSql})
          WHERE id IN (SELECT value FROM json_each($returned)) GROUP BY request
        `),
            )
            .all({ $ids: JSON.stringify(ids), $returned: JSON.stringify([...byId.keys()]) }) as Array<{
            request: string
            total: number
          }>
        ).map((row) => [row.request, row.total]),
      )
      for (const [requestId, total] of expanded) {
        const omitted = total - (returned.get(requestId) ?? 0)
        if (omitted === 0) continue
        partial.push(`request ${requestId}: ${omitted} of ${total} member(s) not returned at limit ${limit}`)
        partialRequests.push(requestId)
      }
      if (partial.length > 0) {
        const affected = ctx.db
          .prepare(
            assertSingleStatement(`
          SELECT DISTINCT id FROM (${memberSql})
          WHERE request IN (SELECT value FROM json_each($partial))
            AND id IN (SELECT value FROM json_each($returned))
        `),
          )
          .all({
            $ids: JSON.stringify(ids),
            $partial: JSON.stringify(partialRequests),
            $returned: JSON.stringify([...byId.keys()]),
          }) as Array<{ id: string }>
        for (const row of affected) settlement.verdicts.set(row.id, { settlement: "undecided" })
        const detail = partial.join("; ")
        log.warn?.(`attention settlement request expansion is partial: ${detail}`)
        const priorCause = settlement.unavailable?.detail
        settlement.unavailable = {
          status: "partial",
          budget: limit,
          detail: priorCause === undefined ? detail : `${detail}; ${priorCause}`,
        }
      }
      return { rows: selectedRows, settlement }
    })()
    if (snapshot.error !== undefined) return jsonResult({ error: snapshot.error }, { isError: true })
    rows = snapshot.rows
    idsSettlement = snapshot.settlement
  } else if (
    withPeer !== null ||
    from !== null ||
    to !== null ||
    since !== null ||
    before !== null ||
    topicsAreSnapshot
  ) {
    shouldAdvance = !topicsAreSnapshot && since !== null && a.advance === true
    const page = querySnapshotRows(ctx, { ...snapshotFilters, limit }, !shouldAdvance)
    rows = page.rows
    if (!shouldAdvance) {
      const boundary = since !== null ? rows.at(-1) : rows[0]
      historyPage = {
        has_more: page.hasMore,
        next:
          page.hasMore && boundary !== undefined
            ? since !== null
              ? { since: boundary.rowid }
              : { before: boundary.rowid }
            : null,
      }
    }
  } else {
    if (!topicsAreSnapshot) {
      // 27346 - the ambient session cursor is this caller's delivery record:
      // rows at or below it were already handed to this seat's transport, so a
      // re-presentation names itself a replay. Read before the advance below,
      // so the first delivery of a row still reads as fresh.
      const projected = readAttentionProjection(ctx, currentName, Date.now(), cursor?.last_inbox_pull_seq ?? 0, opts)
      attentionRows = projected.attentionRows
      attention = projected.attention
    }
    // 19442 / 21757 — inject unacknowledged attention directs (the durable mailbox)
    // ahead of the ambient window. Owned tracked broadcasts already remain in
    // actionable_unread until TAKING/settlement; reinjecting one below the
    // ambient cursor would duplicate its event after an explicit advancing
    // snapshot. Operator inbox-drain uses the same direct-only recovery and
    // excludes tracked broadcasts: their durable ownership stays in
    // actionable_unread until TAKING/settlement instead of being replayed as events.
    const recovered = readUnackedDirectAttentionRows(ctx, currentName, cursorBase, limit)
    const windowBudget = limit - recovered.length
    // Read the high-water mark BEFORE the window so it can only be
    // conservative: a row inserted between the two reads is above it and is
    // picked up on the next drain rather than skipped.
    const highWater = (ctx.stmts.getMaxMessageRowid.get() as { max_rowid: number }).max_rowid
    const windowRows =
      windowBudget > 0
        ? (ctx.stmts.getInboxRows.all({
            $since: cursorBase,
            $name: currentName,
            $limit: windowBudget,
            ...inboxFilterParams(ctx),
          }) as FetchRow[])
        : []
    // A short window means the predicate exhausted the tail: every row above the
    // cursor is either in this result or excluded by this seat's subscription.
    if (windowBudget > 0 && windowRows.length < windowBudget) exhaustedTo = highWater
    rows = [...recovered, ...windowRows]
    shouldAdvance = !topicsAreSnapshot && a.advance !== false
  }

  const visibleRows = rows
  rows = filterRowsByTrust(ctx, visibleRows)
  const filtered = topics && topics.length > 0 ? rows.filter((r) => matchesGlob(topics, r.topic)) : rows
  const cursorRows = topics && topics.length > 0 ? visibleRows.filter((r) => matchesGlob(topics, r.topic)) : visibleRows
  let outputCursor = Math.max(cursorBase, filtered.at(-1)?.rowid ?? cursorBase)

  if (shouldAdvance) {
    let seq = Math.max(cursorBase, cursorRows.at(-1)?.rowid ?? cursorBase)
    // Excluded rows still advance the cursor. Parking it on a seat whose whole
    // window was filtered would leave the excluded tail to be re-scanned on
    // every fetch — unbounded growth on the hot path.
    if (exhaustedTo !== null) seq = Math.max(seq, exhaustedTo)
    if (seq > cursorBase) {
      ctx.stmts.advanceInboxCursor.run({ $id: ctx.sessionId, $seq: seq, $now: Date.now() })
      outputCursor = seq
    }
  }

  // 19442 / 21757 — acknowledge every canonical attention row this fetch
  // returns. Default drains carry the full attention projection; explicit
  // since+advance reads acknowledge their returned direct rows. Owned tracked
  // broadcasts remain actionable until TAKING/settlement and retain ambient
  // delivery progress on the separate session cursor. The persisted classifier
  // keeps newly surfaced responses distinct from legacy ambient responses.
  // 21757 — a receipt:false read never acknowledges: the rows it returns stay
  // in actionable_unread until the model's own read returns them.
  if (shouldAdvance && isReceipt) {
    let lastAttention = 0
    const returnedAttentionIds: string[] = []
    const projectedAttentionIds = new Set(attentionRows.map((row) => row.id))
    for (const row of [...attentionRows, ...filtered]) {
      if (
        (row.recipient === currentName ||
          (row.recipient === "*" &&
            (projectedAttentionIds.has(row.id) || (row.attention_required === 1 && row.request == null)))) &&
        row.sender !== currentName &&
        (ACTIONABLE_TYPES_SET.has(row.type) || row.attention_required === 1)
      ) {
        lastAttention = Math.max(lastAttention, row.rowid)
        returnedAttentionIds.push(row.id)
      }
    }
    // 24284 — a read whose response never reaches the caller must not retire
    // the rows it "returned".
    // #38796 (@cto 7767f5fe): on an empty canonical default drain (`exhaustedTo !== null`
    // and `since === undefined`), advance `mailbox_cursors.last_actionable_seq` up to
    // `exhaustedTo` (still capped by `selectUnreturnedAttention`) so the seat holds a
    // durable non-zero cursor that survives daemon restarts even before its first DM.
    const ackTarget = lastAttention > 0 ? lastAttention : exhaustedTo !== null && since === null ? exhaustedTo : 0
    if (ackTarget > 0 && deliveryAlive()) {
      // 31840 — the cursor is a HIGH-WATER MARK: acknowledging the highest
      // returned row retires EVERY row below it, including direct attention
      // this read never handed the caller (a `from`/`to`/`with`-narrowed
      // since+advance page). A seat that
      // read one peer's thread could then find a verdict from another sender
      // neither counted unread nor a wake, recoverable only by an explicit
      // fetch --ids. Acknowledge only the contiguous prefix this caller
      // actually received; the first skipped row caps the move.
      const unreturned = ctx.stmts.selectUnreturnedAttention.all({
        $name: currentName,
        $upto: ackTarget,
        $returned: JSON.stringify(returnedAttentionIds),
        ...readActedAfterBind(ctx.db, currentName),
      }) as Array<Pick<FetchRow, "rowid" | "sender" | "topic">>
      const skipped = filterRowsByTrust(ctx, unreturned)[0]
      const acknowledged = skipped === undefined ? ackTarget : Math.min(ackTarget, skipped.rowid - 1)
      if (acknowledged > 0) {
        deliver(() => {
          ctx.stmts.advanceMailboxCursor.run({ $recipient: currentName, $seq: acknowledged, $now: Date.now() })
        })
      }
    }
  }
  if (isReceipt && deliveryAlive() && (attention !== null || (ids && ids.length > 0))) {
    // A tracked request stays in attention until settlement, even after the owner has read it.
    // Record the delivered body against this recipient, independent of the mailbox cursor (#44360).
    const readRows =
      attention === null
        ? filtered
        : [...attentionRows, ...filtered].filter(
            (row) => row.type === "request" && row.request != null && row.recipient === currentName,
          )
    // #38555 slice 3 (@cto 8c2f07eb): a receipt-bearing id-fetch marks each
    // returned actionable row read for its own recipient without moving the
    // high-water mailbox cursor (which would swallow older unread rows, #31840)
    // or touching last_attention_read_at. Open tracked balls still stay owed in
    // pending_balls / Branch 2 until TAKING or reply.
    const readIds = readRows
      .filter(
        (row) =>
          (row.recipient === currentName || (row.recipient === "*" && row.attention_required === 1)) &&
          row.sender !== currentName &&
          row.body_archived !== 1 &&
          (ACTIONABLE_TYPES_SET.has(row.type) || row.attention_required === 1),
      )
      .map((row) => row.id)
    if (readIds.length > 0) {
      const readAt = Date.now()
      deliver(() => {
        ctx.db.transaction(() => {
          for (const messageId of new Set(readIds)) {
            ctx.stmts.upsertMessageRead.run({ $recipient: currentName, $message_id: messageId, $read_at: readAt })
          }
        })()
      })
    }
  }

  // 21626 — only the canonical, identity-bound attention projection is a
  // mailbox-read receipt. Filtered/snapshot fetches omit attention and do not
  // let a narrow history query masquerade as checking the owned inbox.
  // 21757 — and only a read a model is behind (receipt:true) is one: a
  // wake-up drain that touched this stamp would reset the staleness clock
  // health:inbox-stale pages a dark seat by, and would clear a prune notice
  // no model ever saw.
  if (attention !== null && isReceipt && deliveryAlive()) {
    const pruneNotice = attention.pruned === undefined ? null : currentName
    deliver(() => {
      ctx.stmts.touchMailboxAttentionRead.run({ $recipient: currentName, $now: Date.now() })
      // 21757 — the prune notice was delivered in this canonical read (it rides
      // the projection built above); one notice per pruning episode.
      if (pruneNotice !== null) ctx.stmts.deleteMailboxPrune.run({ $recipient: pruneNotice })
    })
  }

  // 27488 must-hold A — one body per read. A row already in
  // attention.actionable_unread is not repeated in the chronological events
  // window, so a body appears once per response. The cursor move above uses
  // `filtered`, so this changes only what the caller sees, never what the read
  // acknowledges.
  const attentionIds = new Set((attention?.actionable_unread ?? []).map((row) => row.id))
  const events = filtered
    .filter((row) => !attentionIds.has(row.id))
    .map((row) => {
      const event = fetchEvent(row)
      const ballState = idsSettlement?.verdicts.get(row.id)
      if (row.body_archived === 1) {
        const { content: _content, ...metadata } = event
        return { ...metadata, body_archived: true, ...ballState }
      }
      return ballState === undefined ? event : { ...event, ...ballState }
    })
  // 29327 — an ids read answers for the batch as well as for its rows: the
  // cause when it could not decide, and the ids it knows no message for. Both
  // are named here rather than silently folded into an absence.
  const settlementBatch =
    idsSettlement === undefined
      ? {}
      : {
          ...(idsSettlement.unavailable === undefined ? {} : { settlement_lookup: idsSettlement.unavailable }),
          ...(idsSettlement.unresolved.length === 0 ? {} : { settlement_unknown_ids: idsSettlement.unresolved }),
        }
  return jsonResult(
    attention === null
      ? { events, cursor: outputCursor, ...settlementBatch, ...historyPage }
      : { attention, events, cursor: outputCursor, ...settlementBatch },
  )
}

function normalizeStringArray(value: unknown): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((s) => typeof s !== "string")) return null
  return value as string[]
}

/**
 * 27425 — a message id is a canonical uuid (`randomUUID` at insert). The fetch
 * `ids` lookup matches `id IN (...)` EXACTLY, so anything shorter matched
 * nothing and must be refused by name instead of answered as an empty list.
 */
const FULL_MESSAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
function isFullMessageId(value: string): boolean {
  return FULL_MESSAGE_ID_PATTERN.test(value)
}

/**
 * 28909 — the shortest prefix a message-id lookup resolves. Eight hex
 * characters already carry enough entropy to name one uuid; a shorter one reads
 * as a typo and is refused outright.
 */
const MIN_MESSAGE_ID_PREFIX = 8

type MessageIdPrefixOutcome = { kind: "resolved"; id: string } | { kind: "refused"; message: string }

/**
 * 28909 — resolve a non-uuid message id as a PREFIX against the persisted ids.
 * Exactly one match resolves; a too-short, unmatched, or ambiguous prefix is
 * refused by name (an ambiguity lists its candidates) so the caller can retry
 * with a full id or a longer prefix. It NEVER answers an empty list — the 27425
 * rule — because "not found" and "you abbreviated it" must not read alike.
 *
 * Both retention tiers are searched, matching the persisted-id set and the row selection below,
 * which already union `messages_archive`: a prefix of an archived message responded "no message id
 * starts with" — the same string as an id that never existed — even though the full id resolved and
 * came back marked `body_archived`. A requester asking a seat to answer a ball whose request row had
 * been archived therefore told it the ball did not exist.
 */
function resolveMessageIdPrefix(ctx: TribeContext, prefix: string): MessageIdPrefixOutcome {
  const requirement = `pass a full message id, or a unique prefix of at least ${MIN_MESSAGE_ID_PREFIX} characters`
  if (prefix.length < MIN_MESSAGE_ID_PREFIX) {
    return { kind: "refused", message: `message id '${prefix}' is too short to resolve (${requirement}).` }
  }
  // `id` carries a UNIQUE index, so the half-open range is an indexed seek; the
  // startsWith filter below keeps it exact, since a range upper bound can admit
  // a neighbour that shares the lower bound without sharing the prefix.
  const upper = `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`
  const matches = (
    ctx.db
      .prepare(
        assertSingleStatement(`
        SELECT id FROM messages
        WHERE id >= ?
          AND id < ?
          AND kind != 'event'
        UNION
        SELECT id FROM messages_archive
        WHERE id >= ?
          AND id < ?
          AND kind != 'event'
        ORDER BY id ASC
      `),
      )
      .all(prefix, upper, prefix, upper) as Array<{ id: string }>
  )
    .map((row) => row.id)
    .filter((id) => id.startsWith(prefix))
  const only = matches.length === 1 ? matches[0] : undefined
  if (only !== undefined) return { kind: "resolved", id: only }
  if (matches.length === 0) {
    return {
      kind: "refused",
      message: `no message id starts with '${prefix}' in live or archived messages (${requirement}).`,
    }
  }
  const shown = matches.slice(0, MISS_WARNING_EXAMPLES)
  const elided = matches.length - shown.length
  const more = elided > 0 ? `, and ${elided} more` : ""
  return {
    kind: "refused",
    message:
      `message id prefix '${prefix}' is ambiguous — it names ${matches.length} messages: ${shown.join(", ")}${more}. ` +
      `Pass a full message id, or a longer prefix that names exactly one.`,
  }
}

export function matchesGlob(globs: string[], value: string | null): boolean {
  if (!value) return false
  for (const g of globs) {
    if (g === "*") return true
    if (!g.includes("*") && g === value) return true
    if (g.includes("*")) {
      const re: RegExp = new RegExp("^" + g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$")
      if (re.test(value)) return true
    }
  }
  return false
}

/**
 * Apply a session-level event filter — combines persistent mode + time-bounded
 * mute + per-topic glob list into a single tool call.
 *
 * Empty args clear the filter (mode → 'normal', mute + until → null).
 * `until` is an absolute unix-ms timestamp. `mute` without `until` is persistent.
 *
 * Direct messages always bypass mute/until — only `mode: 'focus'` filters DMs.
 */
function handleFilter(ctx: TribeContext, a: ToolArgs): ToolResult {
  const rawMode = a.mode
  if (rawMode !== undefined && rawMode !== "focus" && rawMode !== "normal" && rawMode !== "ambient") {
    return jsonResult({ error: `Invalid mode: "${String(rawMode)}". Use focus|normal|ambient.` })
  }
  const mode = (rawMode as string | undefined) ?? "normal"

  const rawUntil = a.until
  if (rawUntil !== undefined && (typeof rawUntil !== "number" || rawUntil < 0)) {
    return jsonResult({ error: "until must be a non-negative unix-ms timestamp." })
  }
  const until = (rawUntil as number | undefined) ?? null

  const rawMute = a.mute
  if (rawMute !== undefined && (!Array.isArray(rawMute) || rawMute.some((topic) => typeof topic !== "string"))) {
    return jsonResult({ error: "mute must be an array of strings." })
  }
  const mute = Array.isArray(rawMute) && rawMute.length > 0 ? JSON.stringify(rawMute) : null

  ctx.stmts.setSessionFilter.run({
    $id: ctx.sessionId,
    $mode: mode,
    $until: until,
    $mute: mute,
    $now: Date.now(),
  })

  return jsonResult({
    set: true,
    mode,
    until: until !== null ? new Date(until).toISOString() : null,
    mute: Array.isArray(rawMute) ? rawMute : null,
  })
}

// ---------------------------------------------------------------------------
// Lifecycle snapshots — per-session diagnostic cache.
//
// A session publishes its tool-call-lifecycle snapshot on every state
// transition (S1 of `@km/infra/15630-stuck-agent-observability`); chief
// / observers read the latest snapshot to diagnose stuck-agent situations.
// The daemon is opaque about the payload shape — the publisher owns the
// schema. See `lifecycle-store.ts` for the in-memory store, and the bead
// body for the larger architecture (S1 reducer, S2 observer, S3 typed
// diagnostic ChatEvent, S4 = this surface + chief introspection).
// ---------------------------------------------------------------------------

function lifecycleSnapshotJson(record: LifecycleSnapshotRecord): Record<string, unknown> {
  return {
    sessionName: record.sessionName,
    sessionId: record.sessionId,
    receivedAt: new Date(record.receivedAt).toISOString(),
    payload: record.payload,
  }
}

function handleLifecyclePublish(ctx: TribeContext, a: ToolArgs, opts: HandlerOpts): ToolResult {
  const store = opts.getLifecycleStore?.()
  if (!store) {
    return jsonResult({ error: "lifecycle store unavailable (daemon required)" })
  }
  const payload = a.snapshot
  if (payload === undefined || payload === null) {
    return jsonResult({ error: "snapshot field is required" })
  }
  // A publisher MAY attribute the snapshot to an explicit session name. This is
  // required for multiplexing observers (one silvercode host watches many agent
  // sessions over a single daemon connection): the connection name is the host,
  // not the agent, so without this every host's snapshots collapse onto one
  // shared name and `tribe.lifecycle("@agent/N")` can't find them (bead 20080).
  // Falls back to the connection's own name for single-identity publishers.
  const explicitName = a.sessionName
  if (explicitName !== undefined && typeof explicitName !== "string") {
    return jsonResult({ error: "sessionName field must be a string when provided" })
  }
  const sessionName = typeof explicitName === "string" && explicitName.length > 0 ? explicitName : ctx.getName()
  const record = store.set(sessionName, ctx.sessionId, payload, Date.now())
  return jsonResult({
    published: true,
    sessionName: record.sessionName,
    receivedAt: new Date(record.receivedAt).toISOString(),
  })
}

/**
 * km @ag/super/20324-chain-refactor/20327 gap-4 — publish an agent recovery
 * (force-settle / restart / rotation) as an ambient `health:recovery` broadcast.
 *
 * Why a dedicated tool (not tribe.send): the send tool deliberately omits topic
 * (clients cannot set arbitrary topics — trust.ts gates registered topics), and
 * `health:*` topics are daemon-classified (the accountly-plugin emits them
 * server-side). This is the host-facing seam for that same server-side
 * classification, mirroring tribe.lifecycle.publish. The recovering agent's
 * identity travels in `content` (and `agent`/`seq` metadata) — the connection is
 * the host, not the agent.
 */
function handleHealthPublish(ctx: TribeContext, a: ToolArgs, _opts: HandlerOpts): ToolResult {
  const content = a.content
  if (typeof content !== "string" || content.length === 0) {
    return jsonResult({ error: "content field is required (a non-empty string)" })
  }
  // Optional metadata for consumer dedup/ordering — the per-agent monotonic seq
  // from the lateral producer. Never load-bearing for the emit itself.
  const agent = typeof a.agent === "string" ? a.agent : undefined
  const seq = typeof a.seq === "number" ? a.seq : undefined
  const truncation = sanitizeMessageWithReport(content)
  const result = sendMessage(
    ctx,
    "*",
    truncation.content,
    HEALTH_RECOVERY_TOPIC, // type == topic, mirroring the accountly-plugin's health:* broadcasts
    undefined,
    undefined,
    "broadcast",
    { delivery: "pull", topic: HEALTH_RECOVERY_TOPIC },
    {},
    { sender: "daemon", senderRole: "daemon" },
  )
  logEvent(ctx, `message.sent.${HEALTH_RECOVERY_TOPIC}`, undefined, { agent, seq, message_id: result.id })
  const warning = maybeTruncationWarning(truncation)
  return jsonResult({
    published: true,
    id: result.id,
    agent,
    seq,
    ...truncationReport(truncation),
    ...(warning ? { warning } : {}),
  })
}

function handleLifecycle(a: ToolArgs, opts: HandlerOpts): ToolResult {
  const store = opts.getLifecycleStore?.()
  if (!store) {
    return jsonResult({ error: "lifecycle store unavailable (daemon required)" })
  }
  const sessionArg = a.session
  if (sessionArg !== undefined && typeof sessionArg !== "string") {
    return jsonResult({ error: "session field must be a string when provided" })
  }
  if (typeof sessionArg === "string" && sessionArg.length > 0) {
    const record = store.get(sessionArg)
    if (!record) {
      return jsonResult({ session: sessionArg, snapshot: null })
    }
    return jsonResult({ session: sessionArg, snapshot: lifecycleSnapshotJson(record) })
  }
  // No session arg → return all known snapshots, newest first.
  return jsonResult({ snapshots: store.list().map(lifecycleSnapshotJson) })
}
