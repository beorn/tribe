import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import {
  ATTENTION_PREDICATE_SQL,
  NON_EVENT_KINDS_SQL,
  directPushWakePredicateSql,
  noOpenIncidentAttentionPredicateSql,
  unretiredAttentionPredicateSql,
  unsettledAttentionPredicateSql,
} from "./database.ts"
import { TRIBE_SLA_ROLE_ENV } from "tribe-wire/lib/session-identity-env"
import { parseBallOutcomeFact, type BallOutcomeFactRow } from "tribe-wire"
import {
  type ActedAfterFacts,
  actedSinceDeliverySql,
  BALL_OPENING_TYPES_SQL,
  deliveredInlineRowSql,
  readActedAfterFacts,
} from "./acted-after.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const RESPONSE_WARNING_MS = 30 * MINUTE
/** Exported for retention.ts, whose live window must not undercut it (21757). */
export const CURSOR_WARNING_MS = 30 * MINUTE
/**
 * 26523 (@cto 55a8b9fc): a connected pull seat (`connected-no-consumer`) whose
 * last attention read is within the fleet's 10-minute in-progress ceiling
 * (AGENTS.md: a request older than ten minutes is broken) reports `online` in
 * `deliveryReport`; `null` or above the ceiling reports `offline`.
 */
export const CONNECTED_PULL_READ_CEILING_MS = 10 * MINUTE
/**
 * 33213 (@cto 52e27942): how long a direct row written to a push seat socket
 * WITH its body may go unfetched before it counts as attention lag.
 *
 * A socket write proves the adapter took the row, not that the model read it, so
 * the health reader must not page on delivery alone — that is the false page
 * 33213 reproduced (a verdict written to its socket 56 ms after send, paged within
 * minutes while the seat was still inside the turn it woke). Ten minutes is the
 * fleet's in-progress ceiling (AGENTS.md: a request older than ten minutes is
 * broken), so the grace cannot hide a row for longer than the ceiling that
 * already governs every other waiting seat. Directive rows (BALL_OPENING_TYPES,
 * written body-less) and never-written rows skip the grace entirely — their
 * transport state is unknown, so only the row's own age may speak for them.
 */
const INLINE_DELIVERY_LAG_GRACE_MS = 10 * MINUTE
const DEFAULT_SLA_TARGET_MS = MINUTE

/** SQL list for the ball-opening types, derived from their one definition. */

// ---------------------------------------------------------------------------
// Actionable-response SLA — OPT-IN, host-agnostic.
//
// A coordination fleet (e.g. hh's chief/agent tribe) can track how promptly a
// specific coordinator seat answers actionable work by naming that seat in the
// `TRIBE_SLA_ROLE` env var (value is a session NAME, e.g. `@chief`). When it is
// unset the whole `role_actionable_response` projection — and its threshold
// warnings — are ABSENT from tribe.health(), so the daemon stays free of any
// project-specific workflow concept (matches packages/daemon/README.md §
// Boundary).
//
// `TRIBE_SLA_SECONDS` optionally overrides the default 60s target.
// ---------------------------------------------------------------------------
const INBOX_LAG_EVIDENCE = {
  source: "tribe-mailbox-cursors",
  scope: "connected-session cursor backlog",
  excludes: ["pane", "turn", "seat-liveness"],
  verdict: "projection-only",
} as const

type DbGrowthWarning = { kind: "unset" } | { kind: "valid"; bytes: number } | { kind: "invalid"; raw: string }

export type HealthCadenceOptions = {
  now: number
  connectedSessionNames: string[]
  requestedSessionNames?: string[]
  dbGrowthWarning?: DbGrowthWarning
  /**
   * Session NAME whose actionable-response SLA to project (e.g. `@chief`).
   * `undefined` → fall back to `process.env.TRIBE_SLA_ROLE`; `null`/empty →
   * feature off. This is the injection seam that keeps tests deterministic
   * without touching the process environment.
   */
  slaRole?: string | null
  /** Explicit SLA target in ms; `undefined` → `TRIBE_SLA_SECONDS` or the 60s default. */
  slaTargetMs?: number | null
}

type ProjectionStamp = {
  as_of_ms: number
}

type LatencySummary = {
  count: number
  p50_ms: number | null
  p95_ms: number | null
  max_ms: number | null
}

type ResponseLatencyGroup = LatencySummary & {
  role: string
  message_type: string
}

type ActionableCompletedSummary = LatencySummary & {
  within_target: number
  missed_target: number
}

type ActionableOpenSummary = {
  count: number
  oldest_age_ms: number
  over_target_count: number
}

export type RoleActionableResponseProjection = ProjectionStamp & {
  role: string
  target_ms: number
  status: "ok" | "breached"
  completed: ActionableCompletedSummary
  open: ActionableOpenSummary
}

export type HealthCadenceProjection = ProjectionStamp & {
  /**
   * #43526 (@cto 195e588a guard 2): when the journal-only half below (response
   * latency, open balls, 7d growth, optional SLA) was computed. Equal to
   * as_of_ms on an uncached read; behind it by at most
   * HEALTH_CADENCE_MEMO_TTL_MS on a warm memo hit. A reader that needs the
   * journal now asks for a fresh read instead of trusting this age.
   */
  cadence_computed_at: string
  /** Age of cadence_computed_at at this read, clamped at zero. */
  cadence_age_ms: number
  /** inbox_lag is projected live at as_of_ms on every read, never from the memo. */
  inbox_lag_live: true
  /** Present only when an actionable-response SLA role is configured (opt-in). */
  role_actionable_response?: RoleActionableResponseProjection
  response_latency: ProjectionStamp &
    LatencySummary & {
      window_ms: number
      /**
       * Request/response pairs whose request row is an incident edge, excluded
       * from every series above. An alarm's lifetime is how long a condition
       * lasted, never how long a seat took to answer: counting the two together
       * made a p95 of days that no fleet change could lower. The count is
       * reported because an excluded population that is not counted is a
       * silent filter.
       */
      incident_pairs_excluded: number
      by_role_and_type: ResponseLatencyGroup[]
    }
  open_balls: ProjectionStamp & {
    count: number
    oldest_age_ms: number
  }
  inbox_lag: Array<
    ProjectionStamp & {
      session: string
      /** #45037 (@cto b535023c): the seat's delivery class from its durable session row. A pull seat legitimately
       *  holds no live transport between calls, so a reader judging "no live transport" needs this to tell a dropped
       *  push bridge from a pull seat that is working. */
      delivery: "push" | "pull"
      transport_state?: "connected" | "disconnected"
      rows: number
      oldest_age_ms: number
      actionable_rows: number
      actionable_oldest_age_ms: number
      /** 33213: actionable rows written to this push seat socket and still inside the grace. */
      actionable_held_rows: number
      /** Which case put each counted row in `actionable_rows` — never-delivered, directive-unread, or delivered-inline-unfetched. */
      actionable_causes: Array<{ cause: ActionableLagCause; rows: number; oldest_age_ms: number }>
      /** Actionable rows push would wake the owner for under its filter mode (#42663: the one wake rule). */
      waking_rows: number
      waking_oldest_age_ms: number
      /** #42663: literal message ID of the exact row whose age is `waking_oldest_age_ms`; null when `waking_rows` is 0. */
      waking_oldest_id: string | null
      /** When this connected seat began being observable for read silence. */
      tracking_since_ms: number
      /** Null until the seat receives a canonical fetch/inbox-wait attention projection. */
      last_attention_read_at_ms: number | null
      last_attention_read_age_ms: number | null
      /** Latest current-table non-event send by this exact name; archive is excluded. Zero is observed. */
      last_non_event_send_at_ms: number | null
      /** Bounded literal identity of the oldest unread actionable, never a log parse. */
      oldest_actionable: {
        id: string
        type: string
        sender: string
        summary: string | null
        ts_ms: number
      } | null
      evidence: typeof INBOX_LAG_EVIDENCE
    }
  >
  /** Known service principals without an observed canonical READ; excluded from lag, not reported as zero. */
  inbox_lag_excluded?: Array<{ session: string; reason: "service-never-read" }>
  unknown_sessions?: string[]
  // 33643 (@cto f7202cee): no whole-history row counts. Each was a COUNT(*) over a whole journal, read on every
  // health call, growing with history; `bytes` (page count) and the 7-day window carry the size signal.
  database: ProjectionStamp & {
    bytes: number
    growth_7d: {
      message_rows: number
      archive_rows: number
    } & (
      | { estimated_bytes: number }
      | {
          estimated_bytes: null
          estimated_bytes_not_collected: {
            reason: "warning-threshold-unset" | "warning-threshold-invalid"
            setting: "TRIBE_HEALTH_DB_GROWTH_WARN_BYTES"
            observed: string | null
          }
        }
    )
    growth_warning_bytes: number | null
  }
  warnings: string[]
}

type ResponseLatencyRow = {
  role: string
  sender: string
  message_type: string
  latency_ms: number
  /** The request row this pair settles is an incident edge (messages.is_incident). */
  is_incident: number
}

type LagRow = {
  rows: number
  oldest_ts: number | null
}

function percentile(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? null
}

function summarizeLatencies(values: number[]): LatencySummary {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50_ms: percentile(sorted, 0.5),
    p95_ms: percentile(sorted, 0.95),
    max_ms: sorted.at(-1) ?? null,
  }
}

function durationLabel(ms: number): string {
  if (ms >= DAY) return `${Math.floor(ms / DAY)}d`
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)}h`
  if (ms >= MINUTE) return `${Math.floor(ms / MINUTE)}m`
  return `${Math.floor(ms / 1_000)}s`
}

/** SLA targets are naturally sub-minute, so render them in whole seconds. */
function targetLabel(ms: number): string {
  return `${Math.round(ms / 1_000)}s`
}

function ageFrom(now: number, oldestTs: number | null): number {
  return oldestTs === null ? 0 : Math.max(0, now - oldestTs)
}

/**
 * Recombines the messages/messages_archive halves of a `COUNT(*)`/`MIN(ts)`
 * pair that used to run once against the `journal` CTE. `MIN` over an empty
 * set is NULL in SQL, so a half with zero matching rows reports `oldest_ts:
 * null`; the combined oldest_ts is null only when BOTH halves are — matching
 * what `MIN(ts)` over the union would have produced.
 */
function combineJournalCount(messagesHalf: LagRow, archiveHalf: LagRow): LagRow {
  const oldestCandidates = [messagesHalf.oldest_ts, archiveHalf.oldest_ts].filter((ts): ts is number => ts !== null)
  return {
    rows: messagesHalf.rows + archiveHalf.rows,
    oldest_ts: oldestCandidates.length === 0 ? null : Math.min(...oldestCandidates),
  }
}

/**
 * Both readings share the same underlying attention rows. The waking reading also asks
 * whether push would wake the seat for the row under its filter mode (#42663).
 */
function attentionWhereSql(table: "messages" | "messages_archive", extraPredicate: string): string {
  const sequence = table === "messages" ? "rowid" : "seq"
  return `m.${sequence} > COALESCE(
      (SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $session),
      0
    )
      AND m.recipient = $session
      AND m.kind = 'direct'
      AND m.sender != $session
      AND ${ATTENTION_PREDICATE_SQL}
      AND ${noOpenIncidentAttentionPredicateSql("m")}
      AND ${unsettledAttentionPredicateSql("m")}
      AND ${unretiredAttentionPredicateSql("m", { relation: "journal", sequence })}${extraPredicate}`
}

export function attentionLagSql(
  table: "messages" | "messages_archive",
  extraPredicate: string,
  options: { excludeInlineGrace?: boolean } = {},
): string {
  const sequence = table === "messages" ? "rowid" : "seq"
  // 33213: a subset reading of the actionable count must drop the same grace-held
  // rows, or it can exceed the count it is a subset of (`waking_rows` vs
  // `actionable_rows` — coordination-watch refuses that shape as malformed).
  const grace = options.excludeInlineGrace === true ? `\n      AND NOT (${inlineGraceExemptSql(sequence)})` : ""
  return `
    SELECT COUNT(*) AS rows, MIN(ts) AS oldest_ts
    FROM ${table} AS m
    WHERE ${attentionWhereSql(table, `${extraPredicate}${grace}`)}
  `
}

/** #42663: literal identity + timestamp of the exact oldest waking row (same predicate as `waking_rows`). */
function oldestWakingSql(table: "messages" | "messages_archive", extraPredicate: string): string {
  const sequence = table === "messages" ? "rowid" : "seq"
  const grace = `\n      AND NOT (${inlineGraceExemptSql(sequence)})`
  return `
    SELECT m.id, m.ts, m.${sequence} AS seq
    FROM ${table} AS m
    WHERE ${attentionWhereSql(table, `${extraPredicate}${grace}`)}
    ORDER BY m.ts ASC, m.${sequence} ASC
    LIMIT 1
  `
}

/**
 * Inside the grace: written to its socket with its body and still younger than the window, so
 * the seat still has time to read it. `m.ts` (send time) is the bound, not the
 * delivery write, because the journal keeps no per-row delivery timestamp —
 * `sessions.last_delivered_ts` is the newest delivery for the whole seat and would
 * make an older row look fresher every time another one landed. Send time is never
 * later than delivery, so the grace can only end early, never late.
 */
function inlineGraceExemptSql(sequence: string): string {
  return `${deliveredInlineRowSql(sequence)}
      AND m.ts > $graceCutoff`
}

/** Written to its socket with its body, and the grace is over: this row counts, as today. */
function inlineGraceExpiredSql(sequence: string): string {
  return `${deliveredInlineRowSql(sequence)}
      AND m.ts <= $graceCutoff`
}

/** What the page names as the reason: the three disjoint ways a row reaches the count. */
export type ActionableLagCause =
  | "never-delivered"
  | "directive-unread"
  | "delivered-inline-unfetched"
  | "pull-unfetched"

export type ActionableLagReading = LagRow & {
  /** Rows inside the inline-delivery grace: not counted, and not yet a page. */
  grace_exempt_rows: number
  /** Oldest counted row; null when every actionable row is inside the grace. */
  paged_oldest_ts: number | null
  causes: Array<{ cause: ActionableLagCause; rows: number; oldest_ts: number | null }>
}

/**
 * 33213 (@cto 52e27942): the actionable reading the health projection pages on.
 * Same attention set as `attentionLagSql`, plus the grace split — the count is
 * returned whole so a caller can show both "counts now" and "held", and the
 * four causes partition it: directive, delivered-inline-past-grace, never written to this seat
 * (a push row above a push seat's cursor, which no socket carried), and inbox-only by class (a pull
 * row, or any row on a pull seat, which by design is never fanned out and waits for the seat to fetch).
 */
function actionableLagSql(table: "messages" | "messages_archive"): string {
  const sequence = table === "messages" ? "rowid" : "seq"
  // 30649: an inline-delivered non-ball row the seat already acted after is not
  // demand at all — it is neither counted nor held by the grace.
  const retired = `\n      AND NOT (${actedSinceDeliverySql(sequence)})`
  const graceExempt = inlineGraceExemptSql(sequence)
  const directive = `m.type IN (${BALL_OPENING_TYPES_SQL})`
  const expiredInline = inlineGraceExpiredSql(sequence)
  // #38676: a pull row is never written to a socket BY DESIGN, so calling it "never written" alarmed
  // fleet health on healthy pull seats (@dev/3: 2 rows, delivery:pull, connected). It gets its own
  // cause and its own words; only a push row above the cursor is a delivery that did not happen.
  // #38676 residual: the SEAT's delivery mode decides what a socket could have carried. A pull seat
  // drains by fetch, so a row sent to it with the default delivery='push' was never going to be
  // written either; blaming the transport for it paged fleet health on a live codex seat (@dev/10:
  // 5 such rows at 18:55Z while its own read cursor moved and its turn was live).
  const seatIsPull = `$seatDelivery = \x27pull\x27`
  const pullOnly = `(${seatIsPull} OR m.delivery = \x27pull\x27) AND NOT (${directive})`
  const neverDelivered = `$seatDelivery = \x27push\x27 AND m.delivery = \x27push\x27 AND NOT (${directive}) AND NOT (${deliveredInlineRowSql(sequence)})`
  return `
    SELECT
      COUNT(*) AS rows,
      MIN(m.ts) AS oldest_ts,
      COALESCE(SUM(CASE WHEN ${graceExempt} THEN 1 ELSE 0 END), 0) AS grace_exempt_rows,
      MIN(CASE WHEN ${graceExempt} THEN NULL ELSE m.ts END) AS paged_oldest_ts,
      COALESCE(SUM(CASE WHEN ${directive} THEN 1 ELSE 0 END), 0) AS cause_directive_rows,
      MIN(CASE WHEN ${directive} THEN m.ts END) AS cause_directive_oldest_ts,
      COALESCE(SUM(CASE WHEN ${expiredInline} THEN 1 ELSE 0 END), 0) AS cause_inline_rows,
      MIN(CASE WHEN ${expiredInline} THEN m.ts END) AS cause_inline_oldest_ts,
      COALESCE(SUM(CASE WHEN ${neverDelivered} THEN 1 ELSE 0 END), 0) AS cause_undelivered_rows,
      MIN(CASE WHEN ${neverDelivered} THEN m.ts END) AS cause_undelivered_oldest_ts,
      COALESCE(SUM(CASE WHEN ${pullOnly} THEN 1 ELSE 0 END), 0) AS cause_pull_rows,
      MIN(CASE WHEN ${pullOnly} THEN m.ts END) AS cause_pull_oldest_ts
    FROM ${table} AS m
    WHERE ${attentionWhereSql(table, retired)}
  `
}

const preparedActionableLagQueries = new WeakMap<
  Database,
  { messages: ReturnType<Database["prepare"]>; archive: ReturnType<Database["prepare"]> }
>()

type ActionableLagHalf = LagRow & {
  grace_exempt_rows: number
  paged_oldest_ts: number | null
  cause_directive_rows: number
  cause_directive_oldest_ts: number | null
  cause_inline_rows: number
  cause_inline_oldest_ts: number | null
  cause_undelivered_rows: number
  cause_undelivered_oldest_ts: number | null
  cause_pull_rows: number
  cause_pull_oldest_ts: number | null
}

/** `MIN` across two halves that each report NULL for "no such row" (see combineJournalCount). */
function olderTs(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.min(a, b)
}

function combineActionableLag(messagesHalf: ActionableLagHalf, archiveHalf: ActionableLagHalf): ActionableLagReading {
  const parts: Array<[ActionableLagCause, number, number | null]> = [
    [
      "directive-unread",
      messagesHalf.cause_directive_rows + archiveHalf.cause_directive_rows,
      olderTs(messagesHalf.cause_directive_oldest_ts, archiveHalf.cause_directive_oldest_ts),
    ],
    [
      "delivered-inline-unfetched",
      messagesHalf.cause_inline_rows + archiveHalf.cause_inline_rows,
      olderTs(messagesHalf.cause_inline_oldest_ts, archiveHalf.cause_inline_oldest_ts),
    ],
    [
      "never-delivered",
      messagesHalf.cause_undelivered_rows + archiveHalf.cause_undelivered_rows,
      olderTs(messagesHalf.cause_undelivered_oldest_ts, archiveHalf.cause_undelivered_oldest_ts),
    ],
    [
      "pull-unfetched",
      messagesHalf.cause_pull_rows + archiveHalf.cause_pull_rows,
      olderTs(messagesHalf.cause_pull_oldest_ts, archiveHalf.cause_pull_oldest_ts),
    ],
  ]
  return {
    rows: messagesHalf.rows + archiveHalf.rows,
    oldest_ts: olderTs(messagesHalf.oldest_ts, archiveHalf.oldest_ts),
    grace_exempt_rows: messagesHalf.grace_exempt_rows + archiveHalf.grace_exempt_rows,
    paged_oldest_ts: olderTs(messagesHalf.paged_oldest_ts, archiveHalf.paged_oldest_ts),
    causes: parts.filter(([, rows]) => rows > 0).map(([cause, rows, oldest_ts]) => ({ cause, rows, oldest_ts })),
  }
}

/**
 * `grace` is the seat's delivery state at `now`. Omitted (the receipt path) binds
 * `$deliveredSeq = 0`, which makes `deliveredInlineRowSql` false for every row, so
 * the reading is the whole attention set with no row held back.
 */
/** No acted-after facts: the receipt path's binding, under which nothing is retired as acted. */
const NO_ACTED_AFTER = { actedAfter: 0, sessionStartedAt: 0, actedThroughSeq: 0, showsText: false } as const

function inlineGraceBindParams(
  session: string,
  grace?: { now: number; delivery: string; lastDeliveredSeq: number },
  acted: Pick<ActedAfterFacts, "actedAfter" | "sessionStartedAt" | "actedThroughSeq" | "showsText"> = NO_ACTED_AFTER,
): {
  $session: string
  $deliveredSeq: number
  $seatDelivery: string
  $graceCutoff: number
  $actedAfter: number
  $sessionStartedAt: number
  $actedThroughSeq: number
  $showsText: 0 | 1
} {
  return {
    $session: session,
    // Only an acknowledged push seat can have been handed a body over the socket.
    $deliveredSeq: grace !== undefined && grace.delivery === "push" ? grace.lastDeliveredSeq : 0,
    // The seat's own mode, so the cause split can tell a socket that owed a write from a fetch that is simply due.
    $seatDelivery: grace?.delivery ?? "pull",
    $graceCutoff: grace === undefined ? 0 : grace.now - INLINE_DELIVERY_LAG_GRACE_MS,
    $actedAfter: acted.actedAfter,
    $sessionStartedAt: acted.sessionStartedAt,
    $actedThroughSeq: acted.actedThroughSeq,
    $showsText: acted.showsText ? 1 : 0,
  }
}

function readActionableLag(
  db: Database,
  session: string,
  grace?: { now: number; delivery: string; lastDeliveredSeq: number },
  acted: Pick<ActedAfterFacts, "actedAfter" | "sessionStartedAt" | "actedThroughSeq" | "showsText"> = NO_ACTED_AFTER,
): ActionableLagReading {
  let queries = preparedActionableLagQueries.get(db)
  if (queries === undefined) {
    queries = {
      messages: db.prepare(assertSingleStatement(actionableLagSql("messages"))),
      archive: db.prepare(assertSingleStatement(actionableLagSql("messages_archive"))),
    }
    preparedActionableLagQueries.set(db, queries)
  }
  const params = inlineGraceBindParams(session, grace, acted)
  return combineActionableLag(
    queries.messages.get(params) as ActionableLagHalf,
    queries.archive.get(params) as ActionableLagHalf,
  )
}

/**
 * 26523 (@cto 55a8b9fc binding 1, 6ebb2ba3): the `inbox_lag.actionable_rows` count
 * that `health:inbox-stale` reads (`attentionLagSql` across `messages` and
 * `messages_archive`), as the `cli_inbox_status_by_launch_v1` zero-unread attention
 * receipt reads it. The projection itself pages on the grace-split reading below.
 *
 * 33213 keeps this reading UNSPLIT on purpose: the receipt path below writes
 * `mailbox_cursors.last_attention_read_at`, so a row the 33213 grace is holding
 * back must never make it fire — that would record a read the model may not have
 * performed, which is the failure the grace exists to stop happening in the other
 * direction. The projection calls `readActionableLag` with the grace instead; the
 * two agree on every row the grace cannot cover (directive, undelivered, pull seat)
 * and the projection is the stricter of the pair whenever they differ.
 */
export function readActionableLagRows(db: Database, session: string): number {
  return readActionableLag(db, session).rows
}

type OldestActionableCandidate = {
  id: string
  type: string
  sender: string
  summary: string | null
  ts: number
  /** messages.rowid or messages_archive.seq — one shared monotonic space. */
  seq: number
}

/**
 * Picks the candidate with the smaller seq/rowid — "oldest" is position in
 * the sequence space shared by messages.rowid and messages_archive.seq, the
 * same thing `ORDER BY m.seq ASC LIMIT 1` picked when both halves were one
 * statement against the CTE. This is deliberately NOT a `ts` comparison.
 */
function olderCandidate(
  a: OldestActionableCandidate | null,
  b: OldestActionableCandidate | null,
): OldestActionableCandidate | null {
  if (a === null) return b
  if (b === null) return a
  return a.seq <= b.seq ? a : b
}

type OldestWakingCandidate = {
  id: string
  ts: number
  seq: number
}

function olderWakingCandidate(
  a: OldestWakingCandidate | null,
  b: OldestWakingCandidate | null,
): OldestWakingCandidate | null {
  if (a === null) return b
  if (b === null) return a
  if (a.ts !== b.ts) return a.ts < b.ts ? a : b
  return a.seq <= b.seq ? a : b
}

/**
 * The response-latency series: how long an OWED ball stayed open — the request
 * row that opened it to its settling reply.
 *
 * 5242 (@chief 2026-12-22): the series used to pair every reply with EVERY
 * request row carrying the same `request` key (`q.request = r.reply AND
 * r.ts >= q.ts`). A sender that re-uses one correlation key per subject writes
 * a fresh row for every notice, so each later reply paired against every
 * earlier notice and reported days. Measured on the live journal: 165 of the
 * 193 rows over 30 minutes were yrd-hightea's `slow-route:` notices, one key
 * per route, whose balls were opened 12-17 and settled 20 seconds later; the
 * phantom pairs made the member request p95 read 90m where the fresh series
 * reads 12m.
 *
 * The tracker's own facts are the authority for "owed": every settlement
 * writes one `event.ball.settled` event carrying opened_at, settled_at,
 * settled_by and the message_id of the row that OPENED the ball. The series
 * reads those facts, so a re-noticed key contributes only the balls it really
 * opened, and a row that never opened a ball contributes nothing. Non-reply
 * settlements (manual-close, gc-expired, sender-withdrawn, ...) are not
 * answers and stay out, exactly as they had no reply row before. An incident
 * edge is still excluded by its opener row (the standing condition the ball
 * was opened on).
 *
 * Cost: one `ts`-windowed scan of the (type, ts) index per physical table
 * (measured 4,150 facts in 24h on the live journal), a validated parse per
 * fact, and one indexed opener lookup plus one cached role lookup per answered
 * ball — all inside the 60 s cadence memo.
 */
export function responseLatencyProjection(
  db: Database,
  now: number,
): {
  summary: HealthCadenceProjection["response_latency"]
  rows: ResponseLatencyRow[]
  warnings: string[]
} {
  const facts = db
    .prepare(
      assertSingleStatement(`
      SELECT id, type, content, ts FROM messages INDEXED BY idx_messages_type_ts
        WHERE type = 'event.ball.settled' AND ts >= $cutoff AND ts <= $now
      UNION ALL
      SELECT id, type, content, ts FROM messages_archive INDEXED BY idx_messages_archive_ts
        WHERE type = 'event.ball.settled' AND ts >= $cutoff AND ts <= $now
    `),
    )
    .all({ $cutoff: now - DAY, $now: now }) as BallOutcomeFactRow[]

  const openerById = db.prepare(
    assertSingleStatement(`
    SELECT type, is_incident FROM messages WHERE id = $id
    UNION ALL SELECT type, is_incident FROM messages_archive WHERE id = $id LIMIT 1
  `),
  )
  const roleBySeat = db.prepare("SELECT role FROM sessions WHERE name = $name ORDER BY updated_at DESC LIMIT 1")

  const rows: ResponseLatencyRow[] = []
  const roles = new Map<string, string>()
  let unopened = 0
  for (const factRow of facts) {
    const fact = parseBallOutcomeFact(factRow)
    if (fact.kind !== "settled" || fact.settlement !== "answered") continue
    const opener = openerById.get({ $id: fact.message_id }) as { type: string; is_incident: number } | null
    if (opener === null) {
      unopened += 1
      continue
    }
    let role = roles.get(fact.settled_by)
    if (role === undefined) {
      role = (roleBySeat.get({ $name: fact.settled_by }) as { role: string } | null)?.role ?? "unknown"
      roles.set(fact.settled_by, role)
    }
    rows.push({
      role,
      sender: fact.settled_by,
      message_type: opener.type,
      latency_ms: fact.settled_at - fact.opened_at,
      is_incident: opener.is_incident === 1 ? 1 : 0,
    })
  }
  rows.sort(
    (a, b) =>
      a.role.localeCompare(b.role) || a.message_type.localeCompare(b.message_type) || a.latency_ms - b.latency_ms,
  )

  // Incident edges are not latency. Their request row is a standing condition
  // with a quiet-until; the reply that finally lands on it measures how long the
  // ALARM lived (measured 2026-11-13: 1,038 of 1,040 rows over one hour, from 25
  // incident balls, p95 of days) and it drowned every answering series beside it.
  // `rows` itself stays complete: the role-actionable projection below reads it.
  const seriesRows = rows.filter((row) => row.is_incident === 0)
  const grouped = new Map<string, { role: string; messageType: string; values: number[] }>()
  for (const row of seriesRows) {
    const key = JSON.stringify([row.role, row.message_type])
    const group = grouped.get(key) ?? { role: row.role, messageType: row.message_type, values: [] }
    group.values.push(row.latency_ms)
    grouped.set(key, group)
  }
  const byRoleAndType = [...grouped.values()]
    .sort((a, b) => a.role.localeCompare(b.role) || a.messageType.localeCompare(b.messageType))
    .map((group) => ({
      role: group.role,
      message_type: group.messageType,
      ...summarizeLatencies(group.values),
    }))
  const warnings = [
    ...(unopened > 0
      ? [
          `response latency: ${unopened} settled ball(s) in the 24h window have no opener row in the journal; excluded because their type is unknown`,
        ]
      : []),
    ...byRoleAndType.flatMap((group) => {
      const p95 = group.p95_ms
      return p95 !== null && p95 > RESPONSE_WARNING_MS
        ? [
            `response latency role=${group.role} type=${group.message_type} p95=${Math.floor(p95 / MINUTE)}m exceeds 30m (n=${group.count})`,
          ]
        : []
    }),
  ]

  return {
    summary: {
      as_of_ms: now,
      window_ms: DAY,
      ...summarizeLatencies(seriesRows.map((row) => row.latency_ms)),
      incident_pairs_excluded: rows.length - seriesRows.length,
      by_role_and_type: byRoleAndType,
    },
    rows,
    warnings,
  }
}

/**
 * Completed actionable responses SENT BY the SLA role in the 24h window.
 *
 * Keyed on the responder's session NAME (`row.sender === role`) so the completed
 * and open halves both pivot on the single `TRIBE_SLA_ROLE` name — the open half
 * matches `recipient = role`. (The pre-parameterization code keyed completed on
 * the `sessions.role` column string `"chief"` while open matched the recipient
 * name `"@chief"`; those two encodings can't be driven by one env var, so they
 * are reconciled onto the name. For `@chief` this yields identical numbers,
 * since the chief seat both is named `@chief` and holds role `chief`.)
 */
function actionableCompletedSummary(
  rows: ResponseLatencyRow[],
  role: string,
  targetMs: number,
): ActionableCompletedSummary {
  const latencies = rows.filter((row) => row.sender === role).map((row) => row.latency_ms)
  return {
    ...summarizeLatencies(latencies),
    within_target: latencies.filter((latency) => latency < targetMs).length,
    missed_target: latencies.filter((latency) => latency >= targetMs).length,
  }
}

function actionableOpenSummary(db: Database, now: number, role: string, targetMs: number): ActionableOpenSummary {
  const row = db
    .prepare(`
      SELECT
        COUNT(*) AS count,
        MIN(opened_at) AS oldest_opened_at,
        COALESCE(SUM(
          CASE WHEN $now - opened_at >= $target THEN 1 ELSE 0 END
        ), 0) AS over_target_count
      FROM pending_request
      WHERE recipient = $role
    `)
    .get({ $now: now, $target: targetMs, $role: role }) as {
    count: number
    oldest_opened_at: number | null
    over_target_count: number
  }
  return {
    count: row.count,
    oldest_age_ms: ageFrom(now, row.oldest_opened_at),
    over_target_count: row.over_target_count,
  }
}

function roleActionableResponseProjection(
  db: Database,
  now: number,
  rows: ResponseLatencyRow[],
  role: string,
  targetMs: number,
): {
  projection: RoleActionableResponseProjection
  warnings: string[]
} {
  const completed = actionableCompletedSummary(rows, role, targetMs)
  const open = actionableOpenSummary(db, now, role, targetMs)
  const warnings: string[] = []
  const target = targetLabel(targetMs)
  if (completed.missed_target > 0) {
    warnings.push(
      `${role} actionable response completed p95=${durationLabel(completed.p95_ms ?? 0)}; ` +
        `target <${target} missed=${completed.missed_target}/${completed.count}`,
    )
  }
  if (open.over_target_count > 0) {
    warnings.push(
      `${role} actionable response open oldest=${durationLabel(open.oldest_age_ms)}; ` +
        `target <${target} overdue=${open.over_target_count}/${open.count}`,
    )
  }
  return {
    projection: {
      as_of_ms: now,
      role,
      target_ms: targetMs,
      status: warnings.length === 0 ? "ok" : "breached",
      completed,
      open,
    },
    warnings,
  }
}

function openBallProjection(db: Database, now: number): HealthCadenceProjection["open_balls"] {
  const row = db
    .prepare(`
      SELECT COUNT(*) AS count, MIN(opened_at) AS oldest_opened_at
      FROM pending_request
    `)
    .get() as {
    count: number
    oldest_opened_at: number | null
  }
  return {
    as_of_ms: now,
    count: row.count,
    oldest_age_ms: ageFrom(now, row.oldest_opened_at),
  }
}

/**
 * 33213 (@cto 52e27942 item 4): the page names the case that fired, so its reader
 * knows whether to look at the transport (never written to a socket, directive
 * unread) or at the seat (written to its socket and unfetched).
 */
function actionableCauseLabel(entry: { cause: ActionableLagCause; rows: number; oldest_age_ms: number }): string {
  const age = durationLabel(entry.oldest_age_ms)
  switch (entry.cause) {
    case "directive-unread":
      return `${entry.rows} directive unread (oldest ${age})`
    case "delivered-inline-unfetched":
      return `${entry.rows} written to its socket, unfetched for ${age}`
    case "never-delivered":
      return `${entry.rows} never written to its socket (oldest ${age})`
    case "pull-unfetched":
      return `${entry.rows} waiting for the seat's next fetch (oldest ${age})`
  }
}

function inboxLagProjection(
  db: Database,
  now: number,
  connectedSessionNames: string[],
  requestedSessionNames?: string[],
): {
  rows: HealthCadenceProjection["inbox_lag"]
  warnings: string[]
  unknownSessions: string[]
  excluded: NonNullable<HealthCadenceProjection["inbox_lag_excluded"]>
} {
  const cursorQuery = db.prepare(`
    SELECT last_inbox_pull_seq, started_at, delivery, shows_text, last_delivered_seq, acted_through_seq, principal_class,
           launch_id, launch_parent_pid
    FROM sessions
    WHERE name = $session
    ORDER BY updated_at DESC
    LIMIT 1
  `)
  const attentionReceiptQuery = db.prepare(
    "SELECT last_attention_read_at FROM mailbox_cursors WHERE recipient = $session",
  )

  // Below, three statements that used to run once each against
  // `WITH journal AS (messages UNION ALL messages_archive)` are split into a
  // messages half and a messages_archive half, recombined in TypeScript by
  // combineJournalCount()/olderCandidate() below. A CTE carries no indexes,
  // so SQLite materialised the full union on every call — linear in journal
  // size, and paid once per connected seat since this whole function runs
  // inside the per-session map() below. Each half here is a plain indexed
  // lookup against one physical table instead. See database.ts's
  // `unretiredAttentionPredicateSql` (commit c4e2526f) for the retirement-
  // check half of this same split, and for the measured numbers that first
  // fix left as this file's residual.
  //
  // Both halves of a pair always share the identical WHERE clause, differing
  // only in which physical table (and which column supplies the shared
  // seq/rowid position) they read from.
  const lagPredicate = `kind IN (${NON_EVENT_KINDS_SQL})
    AND sender != $session
    AND recipient IN ($session, '*')`
  const lagQueryMessages = db.prepare(
    assertSingleStatement(`
    SELECT COUNT(*) AS rows, MIN(ts) AS oldest_ts
    FROM messages INDEXED BY idx_messages_inbox_lag
    WHERE rowid > $cursor
      AND ${lagPredicate}
  `),
  )
  const lagQueryArchive = db.prepare(
    assertSingleStatement(`
    SELECT COUNT(*) AS rows, MIN(ts) AS oldest_ts
    FROM messages_archive
    WHERE seq > $cursor
      AND ${lagPredicate}
  `),
  )
  // #42663: waking is the push wake rule for the seat's own filter mode, read from the same session row the cursor
  // comes from. Counting a row push cannot wake the seat for (a focus seat's ref-bound status, #29535) paged @chief
  // about work that could never wake it. The acted exclusion is per physical table (rowid vs seq), so each half
  // states it for its own sequence space.
  const seatFilterMode = "(SELECT filter_mode FROM sessions WHERE name = $session ORDER BY updated_at DESC LIMIT 1)"
  const wakingFor = (sequence: string) =>
    `\n      AND ${directPushWakePredicateSql("m", "$session", seatFilterMode)}\n      AND NOT (${actedSinceDeliverySql(sequence)})`
  const wakingLagQueryMessages = db.prepare(
    assertSingleStatement(attentionLagSql("messages", wakingFor("rowid"), { excludeInlineGrace: true })),
  )
  const wakingLagQueryArchive = db.prepare(
    assertSingleStatement(attentionLagSql("messages_archive", wakingFor("seq"), { excludeInlineGrace: true })),
  )
  const oldestWakingQueryMessages = db.prepare(assertSingleStatement(oldestWakingSql("messages", wakingFor("rowid"))))
  const oldestWakingQueryArchive = db.prepare(
    assertSingleStatement(oldestWakingSql("messages_archive", wakingFor("seq"))),
  )
  // Selects the shared seq/rowid position too (absent from the original
  // SELECT list, which only ever needed it in ORDER BY against the single
  // CTE) so olderCandidate() below can compare the two halves' candidates the
  // same way `ORDER BY m.seq ASC LIMIT 1` did against the union.
  const oldestActionableQueryMessages = db.prepare(
    assertSingleStatement(`
    SELECT m.id, m.type, m.sender, m.summary, m.ts, m.rowid AS seq
    FROM messages AS m
    WHERE m.rowid > COALESCE(
      (SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $session),
      0
    )
      AND m.recipient = $session
      AND m.kind = 'direct'
      AND m.sender != $session
      AND ${ATTENTION_PREDICATE_SQL}
      AND ${noOpenIncidentAttentionPredicateSql("m")}
      AND ${unsettledAttentionPredicateSql("m")}
      AND ${unretiredAttentionPredicateSql("m", { relation: "journal", sequence: "rowid" })}
      AND NOT (${inlineGraceExemptSql("rowid")})
      AND NOT (${actedSinceDeliverySql("rowid")})
    ORDER BY m.rowid ASC
    LIMIT 1
  `),
  )
  const oldestActionableQueryArchive = db.prepare(
    assertSingleStatement(`
    SELECT m.id, m.type, m.sender, m.summary, m.ts, m.seq AS seq
    FROM messages_archive AS m
    WHERE m.seq > COALESCE(
      (SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $session),
      0
    )
      AND m.recipient = $session
      AND m.kind = 'direct'
      AND m.sender != $session
      AND ${ATTENTION_PREDICATE_SQL}
      AND ${noOpenIncidentAttentionPredicateSql("m")}
      AND ${unsettledAttentionPredicateSql("m")}
      AND ${unretiredAttentionPredicateSql("m", { relation: "journal", sequence: "seq" })}
      AND NOT (${inlineGraceExemptSql("seq")})
      AND NOT (${actedSinceDeliverySql("seq")})
    ORDER BY m.seq ASC
    LIMIT 1
  `),
  )

  const unknownSessions: string[] = []
  const excluded: NonNullable<HealthCadenceProjection["inbox_lag_excluded"]> = []
  const rows = [...new Set([...connectedSessionNames, ...(requestedSessionNames ?? [])])].sort().flatMap((session) => {
    const cursor = cursorQuery.get({ $session: session }) as {
      last_inbox_pull_seq: number
      started_at: number
      delivery: string
      shows_text: number | null
      last_delivered_seq: number | null
      principal_class: string
      launch_id: string | null
      launch_parent_pid: number | null
    } | null
    const receipt = attentionReceiptQuery.get({ $session: session }) as {
      last_attention_read_at: number | null
    } | null
    if (cursor == null && receipt == null && requestedSessionNames?.includes(session)) {
      unknownSessions.push(session)
      return []
    }
    if (cursor?.principal_class === "service" && receipt?.last_attention_read_at == null) {
      excluded.push({ session, reason: "service-never-read" })
      return []
    }
    const lagParams = { $cursor: cursor?.last_inbox_pull_seq ?? 0, $session: session }
    const lag = combineJournalCount(lagQueryMessages.get(lagParams) as LagRow, lagQueryArchive.get(lagParams) as LagRow)
    const grace = { now, delivery: cursor?.delivery ?? "pull", lastDeliveredSeq: cursor?.last_delivered_seq ?? 0 }
    const acted = readActedAfterFacts(db, session, cursor ?? null)
    const graceParams = inlineGraceBindParams(session, grace, acted)
    const actionableLag = readActionableLag(db, session, grace, acted)
    const wakingLag = combineJournalCount(
      wakingLagQueryMessages.get(graceParams) as LagRow,
      wakingLagQueryArchive.get(graceParams) as LagRow,
    )
    const wakingOldest = olderWakingCandidate(
      oldestWakingQueryMessages.get(graceParams) as OldestWakingCandidate | null,
      oldestWakingQueryArchive.get(graceParams) as OldestWakingCandidate | null,
    )
    const oldestCandidate = olderCandidate(
      oldestActionableQueryMessages.get(graceParams) as OldestActionableCandidate | null,
      oldestActionableQueryArchive.get(graceParams) as OldestActionableCandidate | null,
    )
    const oldestActionable =
      oldestCandidate === null
        ? null
        : {
            id: oldestCandidate.id,
            type: oldestCandidate.type,
            sender: oldestCandidate.sender,
            summary: oldestCandidate.summary,
            ts: oldestCandidate.ts,
          }
    const lastAttentionReadAt = receipt?.last_attention_read_at ?? null
    return [
      {
        as_of_ms: now,
        session,
        // #45037 (@cto b535023c): the delivery class the daemon already holds on the session row, so a bridge reader
        // can tell a push seat whose transport dropped from a pull seat that holds no transport by design. Anything
        // other than the explicit `pull` value reads as `push`, matching the actionable-lag SQL's own comparison.
        delivery: cursor?.delivery === "pull" ? ("pull" as const) : ("push" as const),
        ...(requestedSessionNames === undefined
          ? {}
          : {
              transport_state: connectedSessionNames.includes(session)
                ? ("connected" as const)
                : ("disconnected" as const),
            }),
        rows: lag.rows,
        oldest_age_ms: ageFrom(now, lag.oldest_ts),
        actionable_rows: actionableLag.rows - actionableLag.grace_exempt_rows,
        actionable_oldest_age_ms: ageFrom(now, actionableLag.paged_oldest_ts),
        actionable_held_rows: actionableLag.grace_exempt_rows,
        actionable_causes: actionableLag.causes.map((entry) => ({
          cause: entry.cause,
          rows: entry.rows,
          oldest_age_ms: ageFrom(now, entry.oldest_ts),
        })),
        waking_rows: wakingLag.rows,
        waking_oldest_age_ms: ageFrom(now, wakingOldest?.ts ?? null),
        waking_oldest_id: wakingOldest?.id ?? null,
        tracking_since_ms: cursor?.started_at ?? now,
        last_attention_read_at_ms: lastAttentionReadAt,
        last_attention_read_age_ms: lastAttentionReadAt === null ? null : Math.max(0, now - lastAttentionReadAt),
        last_non_event_send_at_ms: acted.lastNonEventSendAt,
        oldest_actionable:
          oldestActionable === null
            ? null
            : {
                id: oldestActionable.id,
                type: oldestActionable.type,
                sender: oldestActionable.sender,
                summary: oldestActionable.summary,
                ts_ms: oldestActionable.ts,
              },
        evidence: INBOX_LAG_EVIDENCE,
      },
    ]
  })
  const warnings = rows
    .filter(
      (row) =>
        (row.rows > 0 && row.oldest_age_ms > CURSOR_WARNING_MS) ||
        (row.actionable_rows > 0 && row.actionable_oldest_age_ms > CURSOR_WARNING_MS),
    )
    .map(
      (row) =>
        `inbox cursor projection ${row.session} as-of ${new Date(row.as_of_ms).toISOString()}: ` +
        `${row.rows} row(s), oldest ${durationLabel(row.oldest_age_ms)}; ` +
        `${row.actionable_rows} actionable row(s)` +
        `${row.actionable_rows > 0 ? ` [${row.actionable_causes.map(actionableCauseLabel).join("; ")}]` : ""}` +
        `, oldest ${durationLabel(row.actionable_oldest_age_ms)}` +
        `${row.actionable_held_rows > 0 ? `; ${row.actionable_held_rows} written to its socket and held under the ${durationLabel(INLINE_DELIVERY_LAG_GRACE_MS)} grace` : ""}` +
        `; ` +
        `projection-only, pane/turn liveness excluded (threshold 30m)`,
    )
  return { rows, warnings, unknownSessions, excluded }
}

function databaseProjection(
  db: Database,
  now: number,
  growthWarning: DbGrowthWarning,
): {
  projection: HealthCadenceProjection["database"]
  warnings: string[]
} {
  const pageCount = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count
  const pageSize = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size
  const growth = db
    .prepare(
      assertSingleStatement(`
      SELECT
        (SELECT COUNT(*) FROM messages WHERE ts >= $cutoff AND ts <= $now) AS message_rows,
        (
          SELECT COUNT(*) FROM messages_archive
          WHERE archived_at >= $cutoff AND archived_at <= $now
        ) AS archive_rows,
        ${
          growthWarning.kind === "valid"
            ? `COALESCE((
          SELECT SUM(
            length(CAST(id AS BLOB)) + length(CAST(type AS BLOB)) +
            length(CAST(sender AS BLOB)) + length(CAST(recipient AS BLOB)) +
            length(CAST(content AS BLOB)) + COALESCE(length(CAST(summary AS BLOB)), 0) + 16
          )
          FROM messages
          WHERE ts >= $cutoff AND ts <= $now
        ), 0) + COALESCE((
          SELECT SUM(
            length(CAST(id AS BLOB)) + length(CAST(type AS BLOB)) +
            length(CAST(sender AS BLOB)) + length(CAST(recipient AS BLOB)) +
            length(CAST(content AS BLOB)) + COALESCE(length(CAST(summary AS BLOB)), 0) + 24
          )
          FROM messages_archive
          WHERE archived_at >= $cutoff AND archived_at <= $now
        ), 0)`
            : "NULL"
        } AS estimated_bytes
    `),
    )
    .get({ $cutoff: now - 7 * DAY, $now: now }) as {
    message_rows: number
    archive_rows: number
    estimated_bytes: number | null
  }
  const growthMeasurement: HealthCadenceProjection["database"]["growth_7d"] = {
    message_rows: growth.message_rows,
    archive_rows: growth.archive_rows,
    ...(growthWarning.kind === "valid"
      ? // The valid SQL arm COALESCEs each sum to zero, so it cannot return NULL.
        { estimated_bytes: growth.estimated_bytes as number }
      : {
          estimated_bytes: null,
          estimated_bytes_not_collected: {
            reason: growthWarning.kind === "unset" ? "warning-threshold-unset" : "warning-threshold-invalid",
            setting: "TRIBE_HEALTH_DB_GROWTH_WARN_BYTES",
            observed: growthWarning.kind === "invalid" ? growthWarning.raw.slice(0, 64) : null,
          },
        }),
  }
  const projection: HealthCadenceProjection["database"] = {
    as_of_ms: now,
    bytes: pageCount * pageSize,
    growth_7d: growthMeasurement,
    growth_warning_bytes: growthWarning.kind === "valid" ? growthWarning.bytes : null,
  }
  const warnings =
    growthWarning.kind === "invalid"
      ? [
          `Invalid TRIBE_HEALTH_DB_GROWTH_WARN_BYTES=${JSON.stringify(growthWarning.raw.slice(0, 64))}; expected a non-negative finite number; growth bytes not collected`,
        ]
      : growthWarning.kind === "valid" &&
          growth.estimated_bytes !== null &&
          growth.estimated_bytes > growthWarning.bytes
        ? [
            `7d DB growth estimate ${growth.estimated_bytes}B exceeds configured ${growthWarning.bytes}B; ` +
              `suggest archive/GC (messages=${growth.message_rows}, archive=${growth.archive_rows})`,
          ]
        : []
  return { projection, warnings }
}

export function parseDbGrowthWarningBytes(raw: string | undefined): DbGrowthWarning {
  if (raw === undefined || raw.trim() === "") return { kind: "unset" }
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? { kind: "valid", bytes: Math.floor(value) } : { kind: "invalid", raw }
}

/** Parse the opt-in `TRIBE_SLA_ROLE` env value into a session name or null. */
export function parseSlaRole(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  return trimmed === "" ? null : trimmed
}

/** Parse the optional `TRIBE_SLA_SECONDS` override into a positive ms target, else null. */
export function parseSlaTargetMs(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 1_000) : null
}

function resolveSlaRole(option: string | null | undefined): string | null {
  if (option !== undefined) return parseSlaRole(option ?? undefined)
  return parseSlaRole(process.env[TRIBE_SLA_ROLE_ENV])
}

function resolveSlaTargetMs(option: number | null | undefined): number {
  if (option !== undefined && option !== null) return option
  return parseSlaTargetMs(process.env.TRIBE_SLA_SECONDS) ?? DEFAULT_SLA_TARGET_MS
}

/**
 * #43526 (@cto 195e588a option A): the half of cadence that reads only the
 * stored journal — 24h response latency, open balls, 7d growth and the optional
 * SLA — changes only as the journal changes, yet tribe.health measured 101.3 MB
 * of page reads per op on a 2.83 GB copy of the live journal (112 ops in 30 s).
 * This half and the fleet-wide unread count were the journal-scale reads.
 */
export type HealthCadenceJournalHalf = {
  role_actionable_response?: RoleActionableResponseProjection
  response_latency: HealthCadenceProjection["response_latency"]
  open_balls: HealthCadenceProjection["open_balls"]
  database: HealthCadenceProjection["database"]
  warnings: string[]
}

type JournalHalfOptions = Pick<HealthCadenceOptions, "now" | "dbGrowthWarning" | "slaRole" | "slaTargetMs">

function projectHealthCadenceJournalHalf(db: Database, options: JournalHalfOptions): HealthCadenceJournalHalf {
  const { now } = options
  const responseLatency = responseLatencyProjection(db, now)
  const database = databaseProjection(db, now, options.dbGrowthWarning ?? { kind: "unset" })
  const slaRole = resolveSlaRole(options.slaRole)
  const sla =
    slaRole === null
      ? null
      : roleActionableResponseProjection(
          db,
          now,
          responseLatency.rows,
          slaRole,
          resolveSlaTargetMs(options.slaTargetMs),
        )
  return {
    ...(sla ? { role_actionable_response: sla.projection } : {}),
    response_latency: responseLatency.summary,
    open_balls: openBallProjection(db, now),
    database: database.projection,
    warnings: [...responseLatency.warnings, ...(sla ? sla.warnings : []), ...database.warnings],
  }
}

function composeHealthCadence(input: {
  now: number
  computedAtMs: number
  half: HealthCadenceJournalHalf
  inboxLag: ReturnType<typeof inboxLagProjection>
  requestedSessionNames?: string[]
}): HealthCadenceProjection {
  const { now, half, inboxLag } = input
  return {
    as_of_ms: now,
    cadence_computed_at: new Date(input.computedAtMs).toISOString(),
    cadence_age_ms: Math.max(0, now - input.computedAtMs),
    inbox_lag_live: true,
    ...(half.role_actionable_response === undefined ? {} : { role_actionable_response: half.role_actionable_response }),
    response_latency: half.response_latency,
    open_balls: half.open_balls,
    inbox_lag: inboxLag.rows,
    ...(inboxLag.excluded.length === 0 ? {} : { inbox_lag_excluded: inboxLag.excluded }),
    ...(input.requestedSessionNames === undefined ? {} : { unknown_sessions: inboxLag.unknownSessions }),
    database: half.database,
    warnings: [...half.warnings, ...inboxLag.warnings],
  }
}

export function projectHealthCadence(db: Database, options: HealthCadenceOptions): HealthCadenceProjection {
  const { now } = options
  return composeHealthCadence({
    now,
    computedAtMs: now,
    half: projectHealthCadenceJournalHalf(db, options),
    inboxLag: inboxLagProjection(db, now, options.connectedSessionNames, options.requestedSessionNames),
    ...(options.requestedSessionNames === undefined ? {} : { requestedSessionNames: options.requestedSessionNames }),
  })
}

/**
 * #43526 (@cto 195e588a guard 4): one named TTL for the in-process memo of the
 * journal-only half. A daemon restart starts cold.
 */
export const HEALTH_CADENCE_MEMO_TTL_MS = 60_000

export type HealthCadenceMemo = {
  /** One health document; the journal half comes from the memo unless `fresh`. */
  project(db: Database, options: HealthCadenceOptions, fresh?: boolean): HealthCadenceProjection
}

export type JournalMemoRead<T> = { value: T; computedAtMs: number; hit: boolean }

/**
 * #43526: one journal-only value per database and key, recomputed cold and
 * then served from memory for at most HEALTH_CADENCE_MEMO_TTL_MS. Keyed per
 * database so another database (a test fixture, a restarted daemon) never sees
 * this one's page.
 *
 * Single-flight is structural: the computation is synchronous on the one
 * daemon thread, so a second call cannot observe it half-done — it can only run
 * after the first has written the cache, and then it is a hit. The re-entry
 * guard fails loudly if a future async refactor breaks that invariant instead
 * of letting two cold reads share nothing. A cold computation that throws
 * propagates (guard 5) and caches nothing; a warm hit past the TTL is never
 * served.
 */
export function createJournalMemo<T>(): {
  read(
    db: Database,
    input: { now: number; key: string; fresh?: boolean },
    compute: (db: Database) => T,
  ): JournalMemoRead<T>
} {
  const cache = new WeakMap<Database, Map<string, { computedAtMs: number; value: T }>>()
  const computing = new WeakSet<Database>()
  return {
    read(db, { now, key, fresh = false }, compute) {
      const cached = cache.get(db)?.get(key)
      const age = cached === undefined ? null : now - cached.computedAtMs
      if (!fresh && cached !== undefined && age !== null && age >= 0 && age <= HEALTH_CADENCE_MEMO_TTL_MS) {
        return { value: cached.value, computedAtMs: cached.computedAtMs, hit: true }
      }
      if (computing.has(db)) {
        throw new Error(
          "journal memo re-entered while a cold computation was in flight; one database must serve one computation",
        )
      }
      computing.add(db)
      try {
        const value = compute(db)
        let perDb = cache.get(db)
        if (perDb === undefined) cache.set(db, (perDb = new Map()))
        perDb.set(key, { computedAtMs: now, value })
        return { value, computedAtMs: now, hit: false }
      } finally {
        computing.delete(db)
      }
    },
  }
}

export function createHealthCadenceMemo(): HealthCadenceMemo {
  const memo = createJournalMemo<HealthCadenceJournalHalf>()
  return {
    project(db, options, fresh = false) {
      const { now } = options
      const dbGrowthWarning = options.dbGrowthWarning ?? { kind: "unset" }
      // The journal half changes with the growth threshold (the estimated_bytes
      // arm) and the opt-in SLA, so those join the cache key.
      const key = JSON.stringify([
        dbGrowthWarning,
        resolveSlaRole(options.slaRole),
        resolveSlaTargetMs(options.slaTargetMs),
      ])
      const read = memo.read(db, { now, key, fresh }, (target) =>
        projectHealthCadenceJournalHalf(target, {
          now,
          dbGrowthWarning,
          slaRole: options.slaRole,
          slaTargetMs: options.slaTargetMs,
        }),
      )
      return composeHealthCadence({
        now,
        computedAtMs: read.computedAtMs,
        half: read.value,
        inboxLag: inboxLagProjection(db, now, options.connectedSessionNames, options.requestedSessionNames),
        ...(options.requestedSessionNames === undefined
          ? {}
          : { requestedSessionNames: options.requestedSessionNames }),
      })
    },
  }
}
