/**
 * The fleet READING of the per-pane delivery ledgers (#27459), which `tribe
 * health` renders: one row per seat with its failed and queued hosted wakes. A
 * ledger that cannot be read back is listed as a gap, never skipped.
 */
import { readdirSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import {
  loadDeliveryLedger,
  type DeliveryGapReason,
  type DeliveryLedgerState,
  type DeliveryWakeFailure,
  type DeliveryWakeHeld,
  type DeliveryWakeQueued,
} from "./delivery-ledger.ts"

const LEDGER_FILE = /^tribe-delivery-(.+)\.json$/

export type SeatDeliveryReport = {
  pane: string
  /**
   * #37430 - newest-first failed hosted wakes recorded by this pane, so the
   * report can name WHY a pushed row never started a turn. Empty when none.
   */
  wakeFailures: DeliveryWakeFailure[]
  /** #41281 - older failures the ledger cap evicted (0 when none). */
  wakeFailuresDropped: number
  /**
   * #39832 - newest-first wakes the host queued behind a running turn. Not
   * failures: the host holds them and starts them when the turn ends.
   */
  wakeQueued: DeliveryWakeQueued[]
  /**
   * #22687 - newest-first wakes the seat refused as busy; the adapter repeats
   * them. Not failures: a lost wake is only counted once the adapter gives up.
   */
  wakeHeld: DeliveryWakeHeld[]
}

export type DeliveryReportGap = {
  /** Ledger file name (or path base) that could not be read back. */
  file: string
  /** Best-effort pane key derived from the file name (the pane itself is unreadable). */
  paneKey: string
  gapReason: DeliveryGapReason
}

export type DeliveryLedgerRead = {
  /** False when nothing exists at the resolved path yet - reported, never a silent empty. */
  dirExists: boolean
  states: DeliveryLedgerState[]
  gaps: DeliveryReportGap[]
}

export type FleetDeliveryReport = {
  generatedAtMs: number
  source: string | null
  seats: SeatDeliveryReport[]
  gaps: DeliveryReportGap[]
}

/** Build the per-seat row from one persisted ledger. Pure. */
export function buildSeatDeliveryReport(state: DeliveryLedgerState): SeatDeliveryReport {
  return {
    pane: state.pane,
    wakeFailures: state.wakeFailures ?? [],
    wakeFailuresDropped: state.wakeFailuresDropped ?? 0,
    wakeQueued: state.wakeQueued ?? [],
    wakeHeld: state.wakeHeld ?? [],
  }
}

/**
 * A stat/readdir failure: ENOENT means nothing is there YET (a fresh location,
 * not a gap); any other errno means a location that exists but cannot be read,
 * which must be NAMED as a gap rather than collapsed into "no ledgers".
 */
function locationReadError(path: string, error: unknown): DeliveryLedgerRead {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return { dirExists: false, states: [], gaps: [] }
  }
  const file = basename(path)
  return { dirExists: true, states: [], gaps: [{ file, paneKey: file, gapReason: "unreadable" }] }
}

/** Read every `tribe-delivery-*.json` under a directory (or one file). Pure I/O. */
export function readDeliveryLedgers(path: string): DeliveryLedgerRead {
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(path)
  } catch (error) {
    return locationReadError(path, error)
  }
  const file = basename(path)
  if (stat.isFile()) {
    const loaded = loadDeliveryLedger(path)
    if (loaded.state) return { dirExists: true, states: [loaded.state], gaps: [] }
    return {
      dirExists: true,
      states: [],
      gaps: [{ file, paneKey: file, gapReason: loaded.coverage.gap ? loaded.coverage.gapReason : "unreadable" }],
    }
  }
  if (!stat.isDirectory()) {
    return { dirExists: true, states: [], gaps: [{ file, paneKey: file, gapReason: "unreadable" }] }
  }

  const states: DeliveryLedgerState[] = []
  const gaps: DeliveryReportGap[] = []
  let entries: string[]
  try {
    entries = readdirSync(path)
  } catch (error) {
    return locationReadError(path, error)
  }
  for (const name of entries.filter((entry) => LEDGER_FILE.test(entry)).sort()) {
    const loaded = loadDeliveryLedger(join(path, name))
    if (loaded.state) {
      states.push(loaded.state)
      continue
    }
    // A file we just listed but could not parse is a LOST window: name it, never skip it.
    gaps.push({
      file: name,
      paneKey: LEDGER_FILE.exec(name)?.[1] ?? name,
      gapReason: loaded.coverage.gap ? loaded.coverage.gapReason : "unreadable",
    })
  }
  return { dirExists: true, states, gaps }
}

/** Build the fleet report from the read ledgers. Pure. */
export function buildFleetDeliveryReport(input: {
  states: readonly DeliveryLedgerState[]
  gaps?: readonly DeliveryReportGap[]
  now: number
  source?: string | null
}): FleetDeliveryReport {
  const seats = input.states
    .map((state) => buildSeatDeliveryReport(state))
    .sort((left, right) => left.pane.localeCompare(right.pane))
  return {
    generatedAtMs: input.now,
    source: input.source ?? null,
    seats,
    gaps: [...(input.gaps ?? [])],
  }
}
