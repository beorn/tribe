/**
 * #27459 - the durable half of the per-pane delivery counter (@cto 9a077460).
 *
 * The adapter's counters live in one adapter process; two facts must outlive it:
 *  (1) the set of message ids this pane has already been handed, so a handoff
 *      after a restart still counts as a duplicateDelivery rather than a new one;
 *  (2) the 4h window's counters, so the per-seat report reads a contiguous window.
 *
 * One small JSON file per pane under habitat kpi state. BOUNDED: the id set is
 * capped (the caller's counter already evicts) and a window roll rewrites the
 * same file, so nothing grows without limit and there is no append-only JSONL.
 * No message content is stored - ids and counters only.
 *
 * NO INVENTED ZERO: a ledger that exists but cannot be read back yields coverage
 * `gap: true` with a reason, and the report must render that, never a clean 0.
 * A save that FAILED is the same class from the other side (#28283): the counts
 * are whole in memory, but a restart would resume the last file that did land,
 * so the window is not provably complete. Its reason is `write`, named apart
 * from `unreadable` so an operator is not sent looking for a corrupt file when
 * the disk refused a write.
 * A non-representable `windowStartMs`/window end/`updatedAtMs`/`costSinceMs` is
 * a SCHEMA gap: the report formats those as ISO dates, and one such row must not
 * crash every other row.
 * A missing file is a fresh window (a first run is not a gap), and the window's
 * own `windowStartMs`/`restarts` expose how far the counts reach.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { atomicWriteFileSync } from "@bearly/durable-file"
import { HAB_SESSION_HABITAT_ROOT_ENV } from "./hab-session-env.ts"
import { HOSTED_WEBHOOK_CAUSE_PREFIX } from "./hosted-webhook-wake.ts"
import type { DeliveryCounters, PendingBallSummaryState } from "./replay-cap.ts"

/** The per-seat report window (@cto 5738438e): four hours. */
export const DELIVERY_LEDGER_WINDOW_MS = 4 * 60 * 60 * 1_000
/** Explicit ledger file path (wins over the directory). */
export const TRIBE_DELIVERY_LEDGER_ENV = "TRIBE_DELIVERY_LEDGER"
/** Ledger directory override; default is `<habitatRoot>/kpi`. */
export const TRIBE_DELIVERY_LEDGER_DIR_ENV = "TRIBE_DELIVERY_LEDGER_DIR"
/**
 * #27488 phase 0 - version 2 adds the `counters.cost` block. A version 1 file
 * (the same 8 counters, no cost) is READABLE and RESUMES its window: the window
 * keeps its counts, and `costSinceMs` records that cost measurement began at the
 * upgrade, so a partial cost total is never read as a whole window. Any other
 * version is a schema gap, never a silently-empty read.
 */
export const DELIVERY_LEDGER_VERSION = 2
const DELIVERY_LEDGER_VERSION_LEGACY = 1

export type DeliveryGapReason =
  | "none"
  | "unreadable"
  | "schema"
  /**
   * #28283 - a save of this window could not be written. The window's counts are
   * complete in memory, but the durable copy is behind, so the window can never
   * be read back as a complete total. Set in memory by the adapter at the failed
   * save and carried by the next save that lands.
   */
  | "write"

export type DeliveryLedgerCoverage = {
  /** Adapter processes that resumed this window's ledger (a restart count). */
  restarts: number
  /** True while this window's counts cannot be a complete total. */
  gap: boolean
  gapReason: DeliveryGapReason
}

/**
 * #37430 - one FAILED hosted wake, kept so an operator can see why a pushed row
 * never started a turn. The adapter already names the failure on stderr, but a
 * hosted seat's MCP launch configures no reader for that pipe (no LOG_FILE, no
 * DEBUG_LOG, and no session log catches it), so stderr alone is a silent drop.
 * This is the durable half: ids and causes only, never a message body.
 */
export type DeliveryWakeFailure = {
  readonly rowId: string
  readonly cause: string
  readonly atMs: number
}

/** Bounded: the ledger is a diagnostic, not a log. The newest failures win. */
export const DELIVERY_WAKE_FAILURE_CAP = 5

/**
 * #39832 - a hosted wake the host QUEUED behind a running turn: `hab run`
 * exited 6 with WAKE_QUEUED (ag's own contract, 38607/39520). It is NOT a
 * failure - the host holds it and starts it when the turn ends - so it is
 * recorded apart from `wakeFailures` and the readers say which of the two
 * happened. One busy seat must never read as a broken one.
 */
export type DeliveryWakeQueued = DeliveryWakeFailure

export type DeliveryLedgerState = {
  version: typeof DELIVERY_LEDGER_VERSION
  pane: string
  windowStartMs: number
  updatedAtMs: number
  /** Bounded first-successful-handoff message ids (no content). */
  ids: string[]
  counters: DeliveryCounters
  /**
   * #27459 gap-7 - the open-ball summary throttle's fingerprint, so an adapter
   * restart does not re-present an unchanged "You own N balls ..." line (the
   * class the forwarded-id set closed for id'd rows). A throttle HINT only,
   * never a delivery count: a missing or malformed value loads as null and the
   * summary is sent once - fail open toward showing it, never toward hiding it.
   */
  pendingBallSummary: PendingBallSummaryState | null
  /**
   * #27488 phase 0 - when this window's cost measurement began. null/absent
   * means the cost block covers the whole window; a resumed pre-cost (v1)
   * ledger sets it to the resume time, so the report reads a shorter cost span
   * instead of pretending the partial total is the window's.
   */
  costSinceMs?: number | null
  /**
   * #37430 - newest-first failed hosted wakes in this window. Optional so a v2
   * file written before this field still reads as a complete window, not a gap.
   */
  wakeFailures?: DeliveryWakeFailure[]
  /**
   * #41281 (@cto 7897d42a) - how many older failures the cap evicted, and the
   * earliest of their times, so a reader says "+N earlier" and keeps the
   * outage start truthful instead of a silent cut. Absent means none dropped.
   */
  wakeFailuresDropped?: number
  wakeFailuresDroppedSinceMs?: number
  /**
   * #41281 (@dev/13 b49431e1) - the earliest evicted WEBHOOK failure only, so an
   * evicted argv failure never moves the webhook outage start. Cleared once no
   * webhook failure remains, even while argv failures do.
   */
  webhookWakeFailingSinceDroppedMs?: number
  /**
   * #39832 - newest-first wakes the host queued behind a running turn, kept
   * apart from failures so a busy seat is not counted as a broken one.
   */
  wakeQueued?: DeliveryWakeQueued[]
  coverage: DeliveryLedgerCoverage
}

/** A loaded window, or the named coverage of one that could not be read. */
export type DeliveryLedgerLoad = {
  state: DeliveryLedgerState | null
  coverage: DeliveryLedgerCoverage
}

/** The characters a pane key keeps verbatim; every other byte is percent-encoded. */
const PANE_KEY_SAFE_CHAR = /^[A-Za-z0-9._@-]$/

/**
 * #28376 — an INJECTIVE file-name fragment for a pane: every byte outside the
 * safe set is percent-encoded and `%` itself is encoded, so no two distinct
 * personas can share a key. The old sanitizer mapped `/` to `_`, which made the
 * two VALID personas `@dev/6` and `@dev_6` one key (`@dev_6`) and so one file;
 * the ledger of whoever wrote last then silently suppressed the other's rows.
 */
export function deliveryLedgerPaneKey(pane: string): string {
  const trimmed = pane.trim()
  if (trimmed === "") return "unregistered"
  let key = ""
  for (const byte of Buffer.from(trimmed, "utf8")) {
    const char = String.fromCharCode(byte)
    key += PANE_KEY_SAFE_CHAR.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
  }
  return key
}

/**
 * #28376 — the `v2` namespace segment (@cto ruling). It keeps a new path from
 * EVER equalling a legacy path, so a colliding pair's files never overlap even
 * transiently: without it, `@dev_6`'s new key equals `@dev/6`'s legacy file
 * `tribe-delivery-@dev_6.json`, one more case to reason about.
 */
const DELIVERY_LEDGER_FILE_PREFIX = "tribe-delivery-v2-"

/**
 * The habitat kpi directory, or null when neither an override nor a habitat root
 * is known. There is deliberately NO `$HOME` fallback: the ledger belongs to the
 * habitat, and inventing a home location would write outside it (25231).
 */
export function deliveryLedgerDir(env: NodeJS.ProcessEnv): string | null {
  const override = env[TRIBE_DELIVERY_LEDGER_DIR_ENV]?.trim()
  if (override) return override
  const habitat = env[HAB_SESSION_HABITAT_ROOT_ENV]?.trim()
  if (habitat) return join(habitat, "kpi")
  return null
}

export function deliveryLedgerPath(opts: { pane: string; env: NodeJS.ProcessEnv }): string | null {
  const explicit = opts.env[TRIBE_DELIVERY_LEDGER_ENV]?.trim()
  if (explicit) return explicit
  const dir = deliveryLedgerDir(opts.env)
  if (dir === null) return null
  return join(dir, `${DELIVERY_LEDGER_FILE_PREFIX}${deliveryLedgerPaneKey(opts.pane)}.json`)
}

/**
 * #28376 — the ledger's OWNER is its persisted `pane`, never its file name.
 *
 * The key is now injective (`deliveryLedgerPaneKey`) and namespaced, but the
 * LEGACY key was a sanitizer, not a bijection: `/` became `_`, so the two VALID
 * personas `@dev/6` and `@dev_6` both resolved to one file. The file name is
 * therefore a hint; the identity is what the file
 * records about itself. A window whose recorded owner is not the caller is NOT
 * the caller's window: adopting it seeds this pane's forwarded-id set, counters
 * and summary-throttle fingerprint from another persona's handoffs, and the ids
 * it never received then suppress a broadcast handoff that was never made to it.
 */
export function deliveryLedgerOwnerMismatch(state: DeliveryLedgerState | null, pane: string): boolean {
  return state !== null && state.pane !== pane
}

function zeroCounters(): DeliveryCounters {
  return {
    cost: {
      deliveredBytes: 0,
      handoffs: 0,
      readRepeatBodies: 0,
      readRepeatBytes: 0,
      readPulls: 0,
      readPullBytes: 0,
    },
    presentations: 0,
    newPresentations: 0,
    duplicatePresentations: 0,
    deliveries: 0,
    newDeliveries: 0,
    duplicateDeliveries: 0,
    duplicateBytes: 0,
    suppressed: 0,
  }
}

/**
 * #27459 gap-7 - a lenient read of the persisted open-ball state. Anything
 * unrecognisable is null (send the summary once); this is a reminder hint, so a
 * lost value costs one extra line, never a delivered row.
 *
 * wake removal 1: the persisted value is now the overdue WATERMARK (a number, or
 * null when no ball was overdue). A ledger written by the previous shape carried
 * `overdueIds: string`, which reads null here, so an upgraded adapter sends at
 * most one extra line at upgrade — the existing fail-open-toward-showing rule.
 */
function parsePendingBallSummary(value: unknown): PendingBallSummaryState | null {
  if (typeof value !== "object" || value === null) return null
  const candidate = value as Record<string, unknown>
  const watermark = candidate.newestOverdueDueAt
  // A missing, string, or otherwise non-null non-number value is the old shape
  // (or corruption): unrecognised, so send once. Only `number | null` is ours.
  if (watermark !== null && typeof watermark !== "number") return null
  return { newestOverdueDueAt: typeof watermark === "number" ? watermark : null }
}

const COUNTER_KEYS: readonly (keyof DeliveryCounters)[] = [
  "presentations",
  "newPresentations",
  "duplicatePresentations",
  "deliveries",
  "newDeliveries",
  "duplicateDeliveries",
  "duplicateBytes",
  "suppressed",
]

function isCounters(value: unknown): value is DeliveryCounters {
  if (typeof value !== "object" || value === null) return false
  return COUNTER_KEYS.every((key) => typeof (value as Record<string, unknown>)[key] === "number")
}

/** #27488 phase 0 - the cost block must be all numbers or the window is a gap. */
function isCost(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Record<string, unknown>
  return ["deliveredBytes", "handoffs", "readRepeatBodies", "readRepeatBytes", "readPulls", "readPullBytes"].every(
    (key) => typeof candidate[key] === "number",
  )
}

/**
 * #37430 - a lenient read of the failed-wake list. The field is optional (an
 * older v2 file has none), and a malformed ENTRY is dropped rather than making
 * the whole window a schema gap: these rows are diagnostics, and losing one
 * costs a name, never a delivery count.
 */
function parseWakeFailures(value: unknown): DeliveryWakeFailure[] {
  if (!Array.isArray(value)) return []
  const failures: DeliveryWakeFailure[] = []
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue
    const candidate = entry as Record<string, unknown>
    if (typeof candidate.rowId !== "string" || candidate.rowId.trim() === "") continue
    if (typeof candidate.cause !== "string") continue
    if (typeof candidate.atMs !== "number" || !isRepresentableTime(candidate.atMs)) continue
    failures.push({ rowId: candidate.rowId, cause: candidate.cause, atMs: candidate.atMs })
    if (failures.length >= DELIVERY_WAKE_FAILURE_CAP) break
  }
  return failures
}

/**
 * #37430 - append one failed hosted wake, newest first and capped. The caller
 * persists the returned state through the same atomic save as the counters, so
 * a failure and the window it belongs to are one write.
 */
function parseWakeQueued(value: unknown): DeliveryWakeQueued[] {
  return parseWakeFailures(value)
}

export function recordDeliveryWakeFailure(
  state: DeliveryLedgerState,
  failure: DeliveryWakeFailure,
): DeliveryLedgerState {
  const next: DeliveryWakeFailure[] = [
    { rowId: failure.rowId, cause: failure.cause, atMs: failure.atMs },
    ...(state.wakeFailures ?? []),
  ]
  const evicted = next.slice(DELIVERY_WAKE_FAILURE_CAP)
  if (evicted.length === 0) return { ...state, wakeFailures: next }
  const evictedWebhookMs = evicted.filter(isWebhookWakeFailure).map((entry) => entry.atMs)
  const webhookSince = Math.min(state.webhookWakeFailingSinceDroppedMs ?? Number.POSITIVE_INFINITY, ...evictedWebhookMs)
  return {
    ...state,
    ...(Number.isFinite(webhookSince) ? { webhookWakeFailingSinceDroppedMs: webhookSince } : {}),
    wakeFailures: next.slice(0, DELIVERY_WAKE_FAILURE_CAP),
    wakeFailuresDropped: (state.wakeFailuresDropped ?? 0) + evicted.length,
    wakeFailuresDroppedSinceMs: Math.min(
      state.wakeFailuresDroppedSinceMs ?? Number.POSITIVE_INFINITY,
      ...evicted.map((entry) => entry.atMs),
    ),
  }
}

function isWebhookWakeFailure(failure: DeliveryWakeFailure): boolean {
  return failure.cause.startsWith(HOSTED_WEBHOOK_CAUSE_PREFIX)
}

/** The dropped-failure fields, each present only when it is a non-negative number (a time also representable). */
function droppedFields(source: {
  wakeFailuresDropped?: unknown
  wakeFailuresDroppedSinceMs?: unknown
  webhookWakeFailingSinceDroppedMs?: unknown
}): {
  wakeFailuresDropped?: number
  wakeFailuresDroppedSinceMs?: number
  webhookWakeFailingSinceDroppedMs?: number
} {
  const dropped = parseDroppedNumber(source.wakeFailuresDropped)
  const since = parseDroppedNumber(source.wakeFailuresDroppedSinceMs)
  const webhookSince = parseDroppedNumber(source.webhookWakeFailingSinceDroppedMs)
  return {
    ...(dropped === undefined ? {} : { wakeFailuresDropped: dropped }),
    ...(since === undefined || !isRepresentableTime(since) ? {} : { wakeFailuresDroppedSinceMs: since }),
    ...(webhookSince === undefined || !isRepresentableTime(webhookSince)
      ? {}
      : { webhookWakeFailingSinceDroppedMs: webhookSince }),
  }
}

/** A dropped-failure count or time read leniently: anything but a non-negative number is absent. */
function parseDroppedNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * #41281 - a webhook wake that later landed cures its failure records: drop the
 * matching entries so `tribe health` stops naming a seat that is no longer
 * failing. Entries the predicate does not match (an argv wake's) are kept.
 */
export function cureDeliveryWakeFailures(
  state: DeliveryLedgerState,
  cured: (failure: DeliveryWakeFailure) => boolean,
): DeliveryLedgerState {
  const kept = (state.wakeFailures ?? []).filter((failure) => !cured(failure))
  if (kept.length === (state.wakeFailures ?? []).length) return state
  // No webhook failure left: the webhook outage is over, so its clock goes even while argv failures remain.
  const { webhookWakeFailingSinceDroppedMs: _webhookSince, ...withoutWebhookClock } = state
  const base = kept.some(isWebhookWakeFailure) ? state : withoutWebhookClock
  if (kept.length > 0) return { ...base, wakeFailures: kept }
  // Nothing left failing: the evicted earlier records belonged to the same cured outage.
  const { wakeFailuresDropped: _dropped, wakeFailuresDroppedSinceMs: _since, ...rest } = withoutWebhookClock
  return { ...rest, wakeFailures: kept }
}

/**
 * #39832 - append one wake the host QUEUED behind a running turn. Same write
 * and cap as a failure, a different meaning: it will start when the turn ends.
 */
export function recordDeliveryWakeQueued(state: DeliveryLedgerState, queued: DeliveryWakeQueued): DeliveryLedgerState {
  const next: DeliveryWakeQueued[] = [
    { rowId: queued.rowId, cause: queued.cause, atMs: queued.atMs },
    ...(state.wakeQueued ?? []),
  ]
  return { ...state, wakeQueued: next.slice(0, DELIVERY_WAKE_FAILURE_CAP) }
}

/**
 * A Date-representable epoch-ms value: finite, and inside the ECMAScript
 * TimeClip range (|t| <= 8.64e15) so `new Date(t).toISOString()` cannot throw.
 * JSON admits 1e400 as Infinity and huge finite numbers whose ISO formatting
 * RangeErrors; both must be a named gap, never a crash of every other row.
 */
const MAX_TIME_CLIP_MS = 8_640_000_000_000_000
function isRepresentableTime(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_TIME_CLIP_MS
}

/**
 * Read a pane's ledger. A missing file is a FRESH window (gap false); a file
 * that exists but cannot be read back is a LOST window (gap true, with reason).
 */
export function loadDeliveryLedger(path: string): DeliveryLedgerLoad {
  if (!existsSync(path)) {
    return { state: null, coverage: { restarts: 0, gap: false, gapReason: "none" } }
  }
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return { state: null, coverage: { restarts: 0, gap: true, gapReason: "unreadable" } }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<DeliveryLedgerState>
    // The persisted version is a number, not the union of versions this build
    // accepts, so a v1 file is comparable rather than a type error.
    const version: number | undefined = (parsed as { version?: number }).version
    if (
      (version !== DELIVERY_LEDGER_VERSION_LEGACY && version !== DELIVERY_LEDGER_VERSION) ||
      typeof parsed.pane !== "string" ||
      typeof parsed.windowStartMs !== "number" ||
      !isRepresentableTime(parsed.windowStartMs) ||
      !isRepresentableTime(parsed.windowStartMs + DELIVERY_LEDGER_WINDOW_MS) ||
      (parsed.updatedAtMs !== undefined &&
        (typeof parsed.updatedAtMs !== "number" || !isRepresentableTime(parsed.updatedAtMs))) ||
      // #27488 phase 0 - the report formats costSinceMs as an ISO date; an
      // unrepresentable value (JSON's 1e400 reads as Infinity) is a schema gap,
      // never a retained Infinity that makes formatSeatCost throw for every row.
      // Missing/null stays a legitimate "cost unmeasured" v1 upgrade marker.
      (parsed.costSinceMs !== undefined &&
        parsed.costSinceMs !== null &&
        (typeof parsed.costSinceMs !== "number" || !isRepresentableTime(parsed.costSinceMs))) ||
      !Array.isArray(parsed.ids) ||
      parsed.ids.some((id) => typeof id !== "string") ||
      !isCounters(parsed.counters) ||
      (parsed.counters.cost !== undefined && !isCost(parsed.counters.cost)) ||
      (version === DELIVERY_LEDGER_VERSION && parsed.counters.cost === undefined)
    ) {
      return { state: null, coverage: { restarts: 0, gap: true, gapReason: "schema" } }
    }
    const restarts = typeof parsed.coverage?.restarts === "number" ? parsed.coverage.restarts : 0
    const gap = parsed.coverage?.gap === true
    const gapReason =
      parsed.coverage?.gapReason === "unreadable" ||
      parsed.coverage?.gapReason === "schema" ||
      // #28283 - a failed save names itself; an older reader that does not know
      // this reason still reads a gap (it degrades to "schema"), never a total.
      parsed.coverage?.gapReason === "write"
        ? parsed.coverage.gapReason
        : gap
          ? "schema"
          : "none"
    return {
      state: {
        version: DELIVERY_LEDGER_VERSION,
        pane: parsed.pane,
        windowStartMs: parsed.windowStartMs,
        updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : parsed.windowStartMs,
        ids: parsed.ids as string[],
        counters: parsed.counters as DeliveryCounters,
        pendingBallSummary: parsePendingBallSummary(parsed.pendingBallSummary),
        costSinceMs: typeof parsed.costSinceMs === "number" ? parsed.costSinceMs : null,
        wakeFailures: parseWakeFailures((parsed as { wakeFailures?: unknown }).wakeFailures),
        ...droppedFields(
          parsed as {
            wakeFailuresDropped?: unknown
            wakeFailuresDroppedSinceMs?: unknown
            webhookWakeFailingSinceDroppedMs?: unknown
          },
        ),
        wakeQueued: parseWakeQueued((parsed as { wakeQueued?: unknown }).wakeQueued),
        coverage: { restarts, gap, gapReason },
      },
      coverage: { restarts, gap, gapReason },
    }
  } catch {
    return { state: null, coverage: { restarts: 0, gap: true, gapReason: "unreadable" } }
  }
}

/** Where this pane's window was found, and any file that refused to be its own (#28376). */
export type DeliveryLedgerResume = {
  /** The path this pane WRITES to (the `v2` namespace). */
  path: string
  load: DeliveryLedgerLoad
  /**
   * A file that records ANOTHER persona: refused with one line, never adopted.
   * Null when the window found belongs to the caller (or none was found).
   */
  foreign: { path: string; owner: string } | null
}

/**
 * Resume only the current v2 file or the explicit override. The temporary
 * legacy filename adoption ended after every legacy window expired (#28409).
 */
export function resumeDeliveryLedger(opts: { pane: string; env: NodeJS.ProcessEnv }): DeliveryLedgerResume | null {
  const path = deliveryLedgerPath(opts)
  if (path === null) return null
  const own = loadDeliveryLedger(path)
  return {
    path,
    load: own,
    foreign: own.state !== null && own.state.pane !== opts.pane ? { path, owner: own.state.pane } : null,
  }
}

/**
 * Resume the in-flight 4h window (a restart: `restarts` + 1, counters kept) or
 * roll a fresh one (counters zeroed). The id set carries across a roll so a
 * duplicateDelivery is still recognised; it is never reset to invent a total.
 */
export function openDeliveryLedgerWindow(input: {
  existing: DeliveryLedgerState | null
  coverage: DeliveryLedgerCoverage
  pane: string
  now: number
}): DeliveryLedgerState {
  const { existing: loaded, coverage: loadedCoverage, pane, now } = input
  // #28376 — a file whose recorded owner is another persona is a LOST window,
  // never an adopted one: it is ignored here, and its gap is NAMED so the report
  // reads it as incomplete rather than as this pane's clean zero. Nothing is
  // deleted: the file still belongs to the owner it records.
  const existing = deliveryLedgerOwnerMismatch(loaded, pane) ? null : loaded
  const coverage: DeliveryLedgerCoverage =
    existing === null && loaded !== null ? { restarts: 0, gap: true, gapReason: "schema" } : loadedCoverage
  if (existing && now - existing.windowStartMs < DELIVERY_LEDGER_WINDOW_MS) {
    return {
      ...existing,
      pane,
      // #27488 phase 0 - a pre-cost (v1) window resumes its counts; cost is
      // measured from here and the shorter span is recorded, never back-filled.
      costSinceMs: existing.counters.cost === undefined ? now : (existing.costSinceMs ?? null),
      coverage: { restarts: coverage.restarts + 1, gap: coverage.gap, gapReason: coverage.gapReason },
    }
  }
  if (existing) {
    // A contiguous roll: the prior window's gap does not carry into this one.
    return {
      version: DELIVERY_LEDGER_VERSION,
      pane,
      windowStartMs: now,
      updatedAtMs: now,
      ids: existing.ids,
      counters: zeroCounters(),
      // The summary throttle is orthogonal to the 4h counter window: carry its
      // fingerprint across a roll so a roll does not re-present an unchanged line.
      pendingBallSummary: existing.pendingBallSummary,
      // #37430 - a failed wake is evidence for the NEXT window too: the row is
      // still unread, so dropping the record at the 4h roll would hide exactly
      // the case an operator is chasing.
      wakeFailures: existing.wakeFailures ?? [],
      ...droppedFields(existing),
      wakeQueued: existing.wakeQueued ?? [],
      costSinceMs: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
    }
  }
  return {
    version: DELIVERY_LEDGER_VERSION,
    pane,
    windowStartMs: now,
    updatedAtMs: now,
    ids: [],
    counters: zeroCounters(),
    pendingBallSummary: null,
    wakeFailures: [],
    wakeQueued: [],
    costSinceMs: null,
    coverage: { restarts: 0, gap: coverage.gap, gapReason: coverage.gapReason },
  }
}

/** Durable single-file write (synced temp + rename + folder sync); bounded by the caller's id cap. */
export function saveDeliveryLedger(path: string, state: DeliveryLedgerState): void {
  mkdirSync(dirname(path), { recursive: true })
  atomicWriteFileSync(path, JSON.stringify(state), 0o666)
}
