/**
 * #27459 - the durable per-pane delivery ledger (@cto 9a077460).
 *
 * Facts that must outlive one adapter process:
 *  (1) the set of message ids this pane has already been handed, so a restart
 *      does not forward them again;
 *  (2) the open-ball summary throttle;
 *  (3) the hosted wakes that failed or were queued, which `tribe health` reads.
 *
 * One small JSON file per pane under habitat kpi state. BOUNDED: the id set and
 * the wake lists are capped, and every save rewrites the same file, so nothing
 * grows without limit. No message content is stored.
 *
 * A ledger that exists but cannot be read back yields coverage `gap: true` with
 * a reason, never a clean empty read. A save that FAILED is the same class from
 * the other side (#28283): a restart would resume the last file that did land.
 * Its reason is `write`, named apart from `unreadable` so an operator is not
 * sent looking for a corrupt file when the disk refused a write.
 * A non-representable `windowStartMs`/window end/`updatedAtMs` is a SCHEMA gap.
 * A missing file is a fresh window (a first run is not a gap).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { atomicWriteFileSync } from "@bearly/durable-file"
import { HAB_SESSION_HABITAT_ROOT_ENV } from "./hab-session-env.ts"
import type { PendingBallSummaryState } from "./replay-cap.ts"

/** The ledger window (@cto 5738438e): four hours. A roll clears the coverage gap. */
export const DELIVERY_LEDGER_WINDOW_MS = 4 * 60 * 60 * 1_000
/** Explicit ledger file path (wins over the directory). */
export const TRIBE_DELIVERY_LEDGER_ENV = "TRIBE_DELIVERY_LEDGER"
/** Ledger directory override; default is `<habitatRoot>/kpi`. */
export const TRIBE_DELIVERY_LEDGER_DIR_ENV = "TRIBE_DELIVERY_LEDGER_DIR"
/**
 * Versions 1 and 2 both load: they differ only in delivery counters, which are
 * ignored and dropped at the next save. Any other version is a schema gap, never
 * a silently-empty read.
 */
export const DELIVERY_LEDGER_VERSION = 2
const DELIVERY_LEDGER_VERSION_LEGACY = 1

export type DeliveryGapReason = "none" | "unreadable" | "schema" | "write"

export type DeliveryLedgerCoverage = {
  /** True while this window's record may be missing something. */
  gap: boolean
  gapReason: DeliveryGapReason
}

/**
 * #37430 - one FAILED hosted wake or window read, kept so an operator can see why a row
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

/**
 * #22687 - a hosted wake the seat REFUSED as busy: `hab run` exited 2 with
 * WAKE_BUSY, and nothing is held at the host (unlike a queued wake, which it
 * starts when the turn ends). The adapter repeats the same row every 30 s, so
 * this list is the count of holds, kept apart from both queued rows and
 * failures: a busy seat is never a broken one, and a refusal is never delivery.
 */
export type DeliveryWakeHeld = DeliveryWakeFailure

export type DeliveryLedgerState = {
  version: typeof DELIVERY_LEDGER_VERSION
  pane: string
  windowStartMs: number
  updatedAtMs: number
  /** Bounded first-successful-handoff message ids (no content). */
  ids: string[]
  /**
   * #27459 gap-7 - the open-ball summary throttle's fingerprint, so an adapter
   * restart does not re-present an unchanged "You own N balls ..." line (the
   * class the forwarded-id set closed for id'd rows). A throttle HINT only:
   * a missing or malformed value loads as null and the summary is sent once -
   * fail open toward showing it, never toward hiding it.
   */
  pendingBallSummary: PendingBallSummaryState | null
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
   * #39832 - newest-first wakes the host queued behind a running turn, kept
   * apart from failures so a busy seat is not counted as a broken one.
   */
  wakeQueued?: DeliveryWakeQueued[]
  /**
   * #22687 - newest-first wakes the seat refused as busy and the adapter is
   * repeating. The final give-up is a failure, so a lost wake still pages.
   */
  wakeHeld?: DeliveryWakeHeld[]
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
 * the caller's window: adopting it seeds this pane's forwarded-id set
 * and summary-throttle fingerprint from another persona's handoffs, and the ids
 * it never received then suppress a broadcast handoff that was never made to it.
 */
export function deliveryLedgerOwnerMismatch(state: DeliveryLedgerState | null, pane: string): boolean {
  return state !== null && state.pane !== pane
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

function parseWakeQueued(value: unknown): DeliveryWakeQueued[] {
  return parseWakeFailures(value)
}

function parseWakeHeld(value: unknown): DeliveryWakeHeld[] {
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
  return {
    ...state,
    wakeFailures: next.slice(0, DELIVERY_WAKE_FAILURE_CAP),
    wakeFailuresDropped: (state.wakeFailuresDropped ?? 0) + evicted.length,
    wakeFailuresDroppedSinceMs: Math.min(
      state.wakeFailuresDroppedSinceMs ?? Number.POSITIVE_INFINITY,
      ...evicted.map((entry) => entry.atMs),
    ),
  }
}

/** The dropped-failure fields, each present only when it is a non-negative number (a time also representable). */
function droppedFields(source: { wakeFailuresDropped?: unknown; wakeFailuresDroppedSinceMs?: unknown }): {
  wakeFailuresDropped?: number
  wakeFailuresDroppedSinceMs?: number
} {
  const dropped = parseDroppedNumber(source.wakeFailuresDropped)
  const since = parseDroppedNumber(source.wakeFailuresDroppedSinceMs)
  return {
    ...(dropped === undefined ? {} : { wakeFailuresDropped: dropped }),
    ...(since === undefined || !isRepresentableTime(since) ? {} : { wakeFailuresDroppedSinceMs: since }),
  }
}

/** A dropped-failure count or time read leniently: anything but a non-negative number is absent. */
function parseDroppedNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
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
 * #22687 - append one wake the seat refused as busy. Same write and cap as a
 * queued row, a different meaning: the host holds nothing, so the adapter is
 * the one that will try again.
 */
export function recordDeliveryWakeHeld(state: DeliveryLedgerState, held: DeliveryWakeHeld): DeliveryLedgerState {
  const next: DeliveryWakeHeld[] = [
    { rowId: held.rowId, cause: held.cause, atMs: held.atMs },
    ...(state.wakeHeld ?? []),
  ]
  return { ...state, wakeHeld: next.slice(0, DELIVERY_WAKE_FAILURE_CAP) }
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
    return { state: null, coverage: { gap: false, gapReason: "none" } }
  }
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return { state: null, coverage: { gap: true, gapReason: "unreadable" } }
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
      !Array.isArray(parsed.ids) ||
      parsed.ids.some((id) => typeof id !== "string")
    ) {
      return { state: null, coverage: { gap: true, gapReason: "schema" } }
    }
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
        pendingBallSummary: parsePendingBallSummary(parsed.pendingBallSummary),
        wakeFailures: parseWakeFailures((parsed as { wakeFailures?: unknown }).wakeFailures),
        ...droppedFields(
          parsed as {
            wakeFailuresDropped?: unknown
            wakeFailuresDroppedSinceMs?: unknown
          },
        ),
        wakeQueued: parseWakeQueued((parsed as { wakeQueued?: unknown }).wakeQueued),
        wakeHeld: parseWakeHeld((parsed as { wakeHeld?: unknown }).wakeHeld),
        coverage: { gap, gapReason },
      },
      coverage: { gap, gapReason },
    }
  } catch {
    return { state: null, coverage: { gap: true, gapReason: "unreadable" } }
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
 * Resume the in-flight 4h window or roll a fresh one. The id set, the summary
 * throttle and the wake records carry across a roll; only the gap is cleared.
 */
export function openDeliveryLedgerWindow(input: {
  existing: DeliveryLedgerState | null
  coverage: DeliveryLedgerCoverage
  pane: string
  now: number
}): DeliveryLedgerState {
  const { existing: loaded, coverage: loadedCoverage, pane, now } = input
  const existing = deliveryLedgerOwnerMismatch(loaded, pane) ? null : loaded
  const coverage: DeliveryLedgerCoverage =
    existing === null && loaded !== null ? { gap: true, gapReason: "schema" } : loadedCoverage
  if (existing && now - existing.windowStartMs < DELIVERY_LEDGER_WINDOW_MS) {
    return {
      ...existing,
      pane,
      coverage: { gap: coverage.gap, gapReason: coverage.gapReason },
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
      pendingBallSummary: existing.pendingBallSummary,
      // #37430 - a failed wake is evidence for the NEXT window too: the row is
      // still unread, so dropping the record at the 4h roll would hide exactly
      // the case an operator is chasing.
      wakeFailures: existing.wakeFailures ?? [],
      ...droppedFields(existing),
      wakeQueued: existing.wakeQueued ?? [],
      wakeHeld: existing.wakeHeld ?? [],
      coverage: { gap: false, gapReason: "none" },
    }
  }
  return {
    version: DELIVERY_LEDGER_VERSION,
    pane,
    windowStartMs: now,
    updatedAtMs: now,
    ids: [],
    pendingBallSummary: null,
    wakeFailures: [],
    wakeQueued: [],
    wakeHeld: [],
    coverage: { gap: coverage.gap, gapReason: coverage.gapReason },
  }
}

/** Durable single-file write (synced temp + rename + folder sync); bounded by the caller's id cap. */
export function saveDeliveryLedger(path: string, state: DeliveryLedgerState): void {
  mkdirSync(dirname(path), { recursive: true })
  atomicWriteFileSync(path, JSON.stringify(state), 0o666)
}
