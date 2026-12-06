// #27459 — the durable per-pane first-successful-handoff ledger (@cto 9a077460).
// One small JSON file per pane under habitat kpi state; bounded; a missing file
// is a fresh window while an unreadable one is a LOST window that must report a
// gap rather than an invented zero.
/**
 * @failure  A restart that loses the first-handoff identity set, or a corrupt
 *           ledger read back as a clean zero, silently under-counts duplicate
 *           deliveries in the per-seat report (#27459).
 * @level    l2
 * @consumer @cto 9a077460 adapter/Tribe delivery counter and the 4h per-seat report
 * @testonly none
 * @reach    fs-walk <fixture-only: lists one mkdtemp folder for leftover temps>
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { safeRemoveSync } from "removely"
import { describe, expect, it } from "vitest"
import {
  DELIVERY_WAKE_FAILURE_CAP,
  DELIVERY_LEDGER_VERSION,
  DELIVERY_LEDGER_WINDOW_MS,
  deliveryLedgerDir,
  deliveryLedgerPaneKey,
  deliveryLedgerPath,
  cureDeliveryWakeFailures,
  loadDeliveryLedger,
  openDeliveryLedgerWindow,
  recordDeliveryWakeFailure,
  resumeDeliveryLedger,
  saveDeliveryLedger,
  TRIBE_DELIVERY_LEDGER_DIR_ENV,
  TRIBE_DELIVERY_LEDGER_ENV,
  type DeliveryLedgerState,
} from "../src/lib/delivery-ledger.ts"

const NOW = Date.UTC(2026, 4, 30, 12, 0, 0)

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "tribe-delivery-ledger-"))
  return join(dir, "ledger.json")
}

/** #27488 phase 0 - the cost block a costing adapter writes; fixtures are v2 ledgers. */
function costBlock(over: Partial<NonNullable<DeliveryLedgerState["counters"]["cost"]>> = {}) {
  return {
    deliveredBytes: 0,
    handoffs: 0,
    readRepeatBodies: 0,
    readRepeatBytes: 0,
    readPulls: 0,
    readPullBytes: 0,
    ...over,
  }
}

const counters = (over: Partial<DeliveryLedgerState["counters"]> = {}): DeliveryLedgerState["counters"] => ({
  presentations: 0,
  newPresentations: 0,
  duplicatePresentations: 0,
  deliveries: 0,
  newDeliveries: 0,
  duplicateDeliveries: 0,
  duplicateBytes: 0,
  suppressed: 0,
  cost: costBlock(),
  ...over,
})

describe("delivery ledger path resolution (#27459)", () => {
  it("sanitizes a pane name into a file fragment, keeping @ and -", () => {
    // #28376 — the key is INJECTIVE: an unsafe byte is percent-encoded and `%`
    // itself is encoded, so no two distinct personas can share one key/file.
    expect(deliveryLedgerPaneKey("@agent/test")).toBe("@agent%2Ftest")
    expect(deliveryLedgerPaneKey("@dev/luna6")).toBe("@dev%2Fluna6")
    expect(deliveryLedgerPaneKey("@dev.5-imber")).toBe("@dev.5-imber")
    expect(deliveryLedgerPaneKey("100%")).toBe("100%25")
    expect(deliveryLedgerPaneKey("   ")).toBe("unregistered")
    expect(deliveryLedgerPaneKey("@dev/6")).not.toBe(deliveryLedgerPaneKey("@dev_6"))
  })

  it("prefers an explicit ledger file over any directory", () => {
    const env = { [TRIBE_DELIVERY_LEDGER_ENV]: "/tmp/explicit.json", [TRIBE_DELIVERY_LEDGER_DIR_ENV]: "/tmp/dir" }
    expect(deliveryLedgerPath({ pane: "@dev/luna6", env })).toBe("/tmp/explicit.json")
  })

  it("resolves the habitat kpi directory, and refuses to invent one without a habitat", () => {
    expect(deliveryLedgerDir({ HAB_SESSION_HABITAT_ROOT: "/hh/main.hab" })).toBe("/hh/main.hab/kpi")
    // No habitat root and no override: null, so the caller counts in memory and
    // never writes outside the habitat (25231).
    expect(deliveryLedgerDir({})).toBeNull()
    expect(deliveryLedgerPath({ pane: "@dev/luna6", env: {} })).toBeNull()
  })

  it("names a new ledger in a DISJOINT v2 namespace, never equal to a legacy path (#28376)", () => {
    const env = { [TRIBE_DELIVERY_LEDGER_DIR_ENV]: "/tmp/kpi" }
    expect(deliveryLedgerPath({ pane: "@dev/6", env })).toBe("/tmp/kpi/tribe-delivery-v2-@dev%2F6.json")
    expect(deliveryLedgerPath({ pane: "@dev_6", env })).toBe("/tmp/kpi/tribe-delivery-v2-@dev_6.json")
  })
})

describe("loadDeliveryLedger (#27459)", () => {
  it("treats a missing file as a FRESH window — not a gap", () => {
    const loaded = loadDeliveryLedger(join(tmpdir(), "does-not-exist-27459.json"))
    expect(loaded.state).toBeNull()
    expect(loaded.coverage).toEqual({ restarts: 0, gap: false, gapReason: "none" })
  })

  it("reports an unreadable file as a LOST window (gap), never a clean zero", () => {
    const path = tempPath()
    writeFileSync(path, "{ not json", "utf8")
    const loaded = loadDeliveryLedger(path)
    expect(loaded.state).toBeNull()
    expect(loaded.coverage).toMatchObject({ gap: true, gapReason: "unreadable" })
    rmSync(path, { force: true })
  })

  it("reports a schema-invalid file as a lost window", () => {
    const path = tempPath()
    writeFileSync(path, JSON.stringify({ version: 99, pane: "@x", ids: "nope" }), "utf8")
    const loaded = loadDeliveryLedger(path)
    expect(loaded.state).toBeNull()
    expect(loaded.coverage).toMatchObject({ gap: true, gapReason: "schema" })
    rmSync(path, { force: true })
  })

  it("names a non-representable timestamp as a schema gap, never a crash", () => {
    // Written as raw text: JSON.parse reads the literal 1e400 as Infinity, while
    // JSON.stringify would have collapsed it to null. The report formats
    // windowStartMs as ISO, and one such row must not take the healthy rows down.
    const path = tempPath()
    writeFileSync(
      path,
      `{"version":${DELIVERY_LEDGER_VERSION},"pane":"@dev/luna6","windowStartMs":1e400,"ids":[],` +
        `"counters":${JSON.stringify(counters())},"coverage":{"restarts":0,"gap":false,"gapReason":"none"}}`,
      "utf8",
    )
    const loaded = loadDeliveryLedger(path)
    expect(loaded.state).toBeNull()
    expect(loaded.coverage).toMatchObject({ gap: true, gapReason: "schema" })
    rmSync(path, { force: true })
  })

  it("rejects a representable start whose four-hour window end overflows TimeClip", () => {
    const path = tempPath()
    writeFileSync(
      path,
      JSON.stringify({
        version: DELIVERY_LEDGER_VERSION,
        pane: "@dev/luna6",
        windowStartMs: 8_640_000_000_000_000, // the last valid Date, but +4h is not
        ids: [],
        counters: counters(),
        coverage: { restarts: 0, gap: false, gapReason: "none" },
      }),
      "utf8",
    )
    const loaded = loadDeliveryLedger(path)
    expect(loaded.state).toBeNull()
    expect(loaded.coverage).toMatchObject({ gap: true, gapReason: "schema" })
    rmSync(path, { force: true })
  })

  it("names a non-representable costSinceMs as a schema gap, never a retained Infinity (@dev/11)", () => {
    // Written as raw text: JSON.parse reads the literal 1e400 as Infinity. The report formats
    // costSinceMs as an ISO date, and a retained Infinity made formatSeatCost throw for every row.
    const path = tempPath()
    writeFileSync(
      path,
      `{"version":${DELIVERY_LEDGER_VERSION},"pane":"@dev/luna6","windowStartMs":${NOW},"updatedAtMs":${NOW},"ids":[],` +
        `"counters":${JSON.stringify(counters())},"costSinceMs":1e400,` +
        `"coverage":{"restarts":0,"gap":false,"gapReason":"none"}}`,
      "utf8",
    )
    const loaded = loadDeliveryLedger(path)
    expect(loaded.state).toBeNull()
    expect(loaded.coverage).toMatchObject({ gap: true, gapReason: "schema" })
    rmSync(path, { force: true })
  })

  it("keeps a missing or null costSinceMs a readable window, not a gap (@dev/11)", () => {
    // The v1-upgrade marker and a legacy null are legitimate "cost unmeasured" states; only a
    // non-representable NUMBER is a schema gap.
    for (const costSince of [undefined, null] as const) {
      const path = tempPath()
      const body: Record<string, unknown> = {
        version: DELIVERY_LEDGER_VERSION,
        pane: "@dev/luna6",
        windowStartMs: NOW,
        updatedAtMs: NOW,
        ids: [],
        counters: counters(),
        coverage: { restarts: 0, gap: false, gapReason: "none" },
      }
      if (costSince !== undefined) body.costSinceMs = costSince
      writeFileSync(path, JSON.stringify(body), "utf8")
      const loaded = loadDeliveryLedger(path)
      expect(loaded.state?.costSinceMs, `costSinceMs=${String(costSince)}`).toBeNull()
      expect(loaded.coverage.gap, `costSinceMs=${String(costSince)}`).toBe(false)
      rmSync(path, { force: true })
    }
  })

  it("round-trips a saved state", () => {
    const path = tempPath()
    const state = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/luna6",
      now: NOW,
    })
    state.ids = ["row-a"]
    state.counters = counters({ deliveries: 1, newDeliveries: 1 })
    saveDeliveryLedger(path, state)
    const loaded = loadDeliveryLedger(path)
    expect(loaded.state).toMatchObject({ pane: "@dev/luna6", windowStartMs: NOW, ids: ["row-a"] })
    expect(loaded.state?.counters.newDeliveries).toBe(1)
    rmSync(path, { force: true })
  })

  it("replaces a ledger keeping today's mode (0666 less the umask) and leaves no temp beside it (#33944)", () => {
    for (const [umask, expected] of [
      [0o022, 0o644],
      [0o002, 0o664],
    ] as const) {
      const path = tempPath()
      const state = openDeliveryLedgerWindow({
        existing: null,
        coverage: { restarts: 0, gap: false, gapReason: "none" },
        pane: "@dev/luna6",
        now: NOW,
      })
      const prior = process.umask(umask)
      try {
        saveDeliveryLedger(path, state)
        state.ids = ["row-a"]
        saveDeliveryLedger(path, state)
      } finally {
        process.umask(prior)
      }
      expect(statSync(path).mode & 0o777).toBe(expected)
      expect(readdirSync(dirname(path))).toEqual(["ledger.json"])
      expect(loadDeliveryLedger(path).state?.ids).toEqual(["row-a"])
      safeRemoveSync(dirname(path), { within: tmpdir(), allowMissing: true })
    }
  })

  // #27459 gap-7 — the open-ball summary throttle's fingerprint is persisted in
  // the same ledger, so an adapter restart resumes the throttle instead of
  // re-presenting an unchanged "You own N balls ..." line.
  it("round-trips the pending-ball summary fingerprint (#27459 gap-7)", () => {
    const path = tempPath()
    const state = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/luna6",
      now: NOW,
    })
    state.pendingBallSummary = { newestOverdueDueAt: NOW - 60_000 }
    saveDeliveryLedger(path, state)
    const loaded = loadDeliveryLedger(path)
    expect(loaded.state?.pendingBallSummary).toEqual({ newestOverdueDueAt: NOW - 60_000 })
    rmSync(path, { force: true })
  })

  it("loads a ledger written before gap-7 as a null fingerprint — fail open, not a gap", () => {
    const path = tempPath()
    const state = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/luna6",
      now: NOW,
    })
    const older = { ...state } as Record<string, unknown>
    delete older.pendingBallSummary
    writeFileSync(path, JSON.stringify(older), "utf8")
    const loaded = loadDeliveryLedger(path)
    expect(loaded.coverage).toEqual({ restarts: 0, gap: false, gapReason: "none" })
    expect(loaded.state?.pendingBallSummary).toBeNull()
    rmSync(path, { force: true })
  })

  it("reads a malformed fingerprint as null without losing the delivery counts", () => {
    const path = tempPath()
    const state = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/luna6",
      now: NOW,
    })
    writeFileSync(path, JSON.stringify({ ...state, pendingBallSummary: { overdueIds: 7 } }), "utf8")
    const loaded = loadDeliveryLedger(path)
    expect(loaded.coverage.gap).toBe(false)
    expect(loaded.state?.pendingBallSummary).toBeNull()
    rmSync(path, { force: true })
  })
})

describe("openDeliveryLedgerWindow (#27459)", () => {
  it("resumes an in-flight window on restart, counting the restart and keeping counters", () => {
    const existing: DeliveryLedgerState = {
      version: DELIVERY_LEDGER_VERSION,
      pane: "@dev/luna6",
      windowStartMs: NOW,
      updatedAtMs: NOW,
      ids: ["row-a"],
      counters: counters({ deliveries: 3, duplicateDeliveries: 1, duplicateBytes: 40 }),
      pendingBallSummary: null,
      coverage: { restarts: 1, gap: false, gapReason: "none" },
    }
    const resumed = openDeliveryLedgerWindow({
      existing,
      coverage: existing.coverage,
      pane: "@dev/luna6",
      now: NOW + 60_000,
    })
    expect(resumed.windowStartMs).toBe(NOW)
    expect(resumed.counters.duplicateDeliveries).toBe(1)
    expect(resumed.ids).toEqual(["row-a"])
    expect(resumed.coverage).toMatchObject({ restarts: 2, gap: false })
  })

  it("rolls a fresh window after 4h, zeroing counters but keeping the identity set", () => {
    const existing: DeliveryLedgerState = {
      version: DELIVERY_LEDGER_VERSION,
      pane: "@dev/luna6",
      windowStartMs: NOW,
      updatedAtMs: NOW,
      ids: ["row-a"],
      counters: counters({ deliveries: 9, duplicateDeliveries: 4 }),
      pendingBallSummary: null,
      coverage: { restarts: 2, gap: true, gapReason: "unreadable" },
    }
    const rolled = openDeliveryLedgerWindow({
      existing,
      coverage: existing.coverage,
      pane: "@dev/luna6",
      now: NOW + DELIVERY_LEDGER_WINDOW_MS + 1,
    })
    expect(rolled.windowStartMs).toBe(NOW + DELIVERY_LEDGER_WINDOW_MS + 1)
    expect(rolled.counters.deliveries).toBe(0)
    expect(rolled.ids).toEqual(["row-a"])
    // A contiguous roll is fully covered; the prior window's gap does not carry.
    expect(rolled.coverage).toEqual({ restarts: 0, gap: false, gapReason: "none" })
  })

  it("starts a fresh window with the load's gap, so lost state is visible", () => {
    const fresh = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: true, gapReason: "unreadable" },
      pane: "@dev/luna6",
      now: NOW,
    })
    expect(fresh.coverage).toEqual({ restarts: 0, gap: true, gapReason: "unreadable" })
    expect(fresh.counters.deliveries).toBe(0)
  })

  it("writes a bounded single file (no content, no append log)", () => {
    const path = tempPath()
    const state = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/luna6",
      now: NOW,
    })
    saveDeliveryLedger(path, state)
    const text = readFileSync(path, "utf8")
    expect(text).not.toContain("\n") // one line, one JSON object
    rmSync(path, { force: true })
  })

  it("carries the summary fingerprint across a restart and a 4h roll (#27459 gap-7)", () => {
    const summary = { newestOverdueDueAt: NOW - 30_000 }
    const existing: DeliveryLedgerState = {
      version: DELIVERY_LEDGER_VERSION,
      pane: "@dev/luna6",
      windowStartMs: NOW,
      updatedAtMs: NOW,
      ids: [],
      counters: counters(),
      pendingBallSummary: summary,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
    }
    const resumed = openDeliveryLedgerWindow({
      existing,
      coverage: existing.coverage,
      pane: "@dev/luna6",
      now: NOW + 60_000,
    })
    expect(resumed.pendingBallSummary).toEqual(summary)
    const rolled = openDeliveryLedgerWindow({
      existing,
      coverage: existing.coverage,
      pane: "@dev/luna6",
      now: NOW + DELIVERY_LEDGER_WINDOW_MS + 1,
    })
    expect(rolled.pendingBallSummary).toEqual(summary)
  })
})

describe("delivery ledger cost (#27488 phase 0)", () => {
  it("round-trips the cost block", () => {
    const path = tempPath()
    const state: DeliveryLedgerState = {
      version: DELIVERY_LEDGER_VERSION,
      pane: "@dev/luna6",
      windowStartMs: NOW,
      updatedAtMs: NOW + 1_000,
      ids: ["row-a"],
      counters: counters({
        deliveries: 2,
        cost: costBlock({
          deliveredBytes: 500,
          handoffs: 2,
          readPulls: 1,
          readPullBytes: 200,
          readRepeatBodies: 1,
          readRepeatBytes: 50,
        }),
      }),
      pendingBallSummary: null,
      costSinceMs: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
    }
    saveDeliveryLedger(path, state)
    const loaded = loadDeliveryLedger(path)
    expect(loaded.coverage.gap).toBe(false)
    expect(loaded.state?.counters.cost?.deliveredBytes).toBe(500)
    expect(loaded.state?.counters.cost?.handoffs).toBe(2)
    expect(loaded.state?.counters.cost?.readRepeatBodies).toBe(1)
  })

  it("resumes a pre-cost v1 window and records that cost began at the resume", () => {
    const path = tempPath()
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        pane: "@dev/luna6",
        windowStartMs: NOW,
        updatedAtMs: NOW,
        ids: ["row-a"],
        counters: {
          presentations: 4,
          newPresentations: 2,
          duplicatePresentations: 2,
          deliveries: 2,
          newDeliveries: 2,
          duplicateDeliveries: 0,
          duplicateBytes: 0,
          suppressed: 2,
        },
        pendingBallSummary: null,
        coverage: { restarts: 0, gap: false, gapReason: "none" },
      }),
      "utf8",
    )
    const loaded = loadDeliveryLedger(path)
    expect(loaded.coverage.gap).toBe(false)
    expect(loaded.state?.counters.cost).toBeUndefined()
    const opened = openDeliveryLedgerWindow({
      existing: loaded.state,
      coverage: loaded.coverage,
      pane: "@dev/luna6",
      now: NOW + 60_000,
    })
    expect(opened.windowStartMs).toBe(NOW)
    expect(opened.counters.deliveries).toBe(2)
    expect(opened.counters.cost).toBeUndefined()
    expect(opened.costSinceMs).toBe(NOW + 60_000)
  })

  it("names a v2 ledger whose cost block is malformed a schema gap, never a partial total", () => {
    const path = tempPath()
    writeFileSync(
      path,
      JSON.stringify({
        version: DELIVERY_LEDGER_VERSION,
        pane: "@dev/luna6",
        windowStartMs: NOW,
        updatedAtMs: NOW,
        ids: [],
        counters: { ...counters(), cost: { deliveredBytes: "lots" } },
        pendingBallSummary: null,
        coverage: { restarts: 0, gap: false, gapReason: "none" },
      }),
      "utf8",
    )
    const loaded = loadDeliveryLedger(path)
    expect(loaded.state).toBeNull()
    expect(loaded.coverage.gapReason).toBe("schema")
  })
})

// Distinct personas keep separate v2 windows; retired filenames are ignored.
describe("colliding personas and current ledger resume (#28376, #28409)", () => {
  const ORIGINAL = "@dev/6"
  const UNDERSCORE = "@dev_6"

  function ledgerDir(): string {
    return mkdtempSync(join(tmpdir(), "tribe-delivery-28376-"))
  }

  /** A persisted ledger file body, as `saveDeliveryLedger` would write it. */
  function fixture(pane: string, windowStartMs: number, ids: string[]): string {
    return JSON.stringify({
      version: DELIVERY_LEDGER_VERSION,
      pane,
      windowStartMs,
      updatedAtMs: windowStartMs,
      ids,
      counters: counters(),
      pendingBallSummary: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
    })
  }

  function resumeIn(dir: string, pane: string) {
    const r = resumeDeliveryLedger({ pane, env: { [TRIBE_DELIVERY_LEDGER_DIR_ENV]: dir } })
    if (r === null) throw new Error(`no ledger path for ${pane}`)
    return r
  }

  function pathIn(dir: string, pane: string): string {
    const p = deliveryLedgerPath({ pane, env: { [TRIBE_DELIVERY_LEDGER_DIR_ENV]: dir } })
    if (p === null) throw new Error(`no ledger path for ${pane}`)
    return p
  }

  /** The adapter's own persist step, mirrored: resume, open, save under `path`. */
  function persist(dir: string, pane: string, ids: string[], deliveries: number, now: number): string {
    const r = resumeIn(dir, pane)
    const opened = openDeliveryLedgerWindow({ existing: r.load.state, coverage: r.load.coverage, pane, now })
    saveDeliveryLedger(r.path, {
      ...opened,
      updatedAtMs: now,
      ids,
      counters: counters({ deliveries, newDeliveries: deliveries }),
    })
    return r.path
  }

  it("alternates both personas' persists and restarts: each keeps its own ids, counters and window", () => {
    const dir = ledgerDir()
    // A (@dev/6) and B (@dev_6) write in turn; A then B again.
    const pathA = persist(dir, ORIGINAL, ["only-a"], 1, NOW)
    const pathB = persist(dir, UNDERSCORE, ["only-b"], 5, NOW + 1)
    expect(pathA).not.toBe(pathB)
    persist(dir, ORIGINAL, ["only-a", "only-a2"], 2, NOW + 2)
    persist(dir, UNDERSCORE, ["only-b", "only-b2"], 6, NOW + 3)

    // A restart for each: its OWN window, ids and counters, not the other's.
    const a = resumeIn(dir, ORIGINAL)
    const b = resumeIn(dir, UNDERSCORE)
    expect(a.foreign).toBeNull()
    expect(b.foreign).toBeNull()
    expect(a.load.state?.pane).toBe(ORIGINAL)
    expect(b.load.state?.pane).toBe(UNDERSCORE)
    expect([...(a.load.state?.ids ?? [])].sort()).toEqual(["only-a", "only-a2"])
    expect([...(b.load.state?.ids ?? [])].sort()).toEqual(["only-b", "only-b2"])
    expect(a.load.state?.counters.deliveries).toBe(2)
    expect(b.load.state?.counters.deliveries).toBe(6)
    // Each kept its own window start: no roll, and no adopting the other's.
    expect(a.load.state?.windowStartMs).toBe(NOW)
    expect(b.load.state?.windowStartMs).toBe(NOW + 1)
    expect(a.load.coverage.gap).toBe(false)
    expect(b.load.coverage.gap).toBe(false)
  })

  // @failure Retired filenames seed suppression IDs and counters after migration ends.
  // @level l0 @consumer stdio adapter delivery ledger resume
  it("ignores a retired legacy filename and persists a fresh window only at the v2 path", () => {
    const dir = ledgerDir()
    const legacyPath = join(dir, "tribe-delivery-@dev_6.json")
    writeFileSync(legacyPath, fixture(UNDERSCORE, NOW - 60_000, ["legacy-row"]), "utf8")
    const legacyBefore = readFileSync(legacyPath, "utf8")

    const first = resumeIn(dir, UNDERSCORE)
    expect(first.foreign).toBeNull()
    expect(first.load.state).toBeNull()
    expect(first.load.coverage.gap).toBe(false)
    expect(first.path).toBe(pathIn(dir, UNDERSCORE))
    expect(first.path).not.toBe(legacyPath)

    persist(dir, UNDERSCORE, ["fresh-row"], 1, NOW)
    expect(readFileSync(legacyPath, "utf8")).toBe(legacyBefore)
    expect(existsSync(pathIn(dir, UNDERSCORE))).toBe(true)

    const second = resumeIn(dir, UNDERSCORE)
    expect(second.load.state?.ids).toEqual(["fresh-row"])
    expect(second.load.state?.counters.deliveries).toBe(1)
    expect(second.load.state?.windowStartMs).toBe(NOW)
  })

  it("never resumes a v2 window recorded for another persona; opens the named gap", () => {
    const dir = ledgerDir()
    const foreignPath = pathIn(dir, UNDERSCORE)
    writeFileSync(foreignPath, fixture(ORIGINAL, NOW - 60_000, ["only-a"]), "utf8")

    const r = resumeIn(dir, UNDERSCORE)
    expect(r.foreign).toEqual({ path: foreignPath, owner: ORIGINAL })
    const opened = openDeliveryLedgerWindow({
      existing: r.load.state,
      coverage: r.load.coverage,
      pane: UNDERSCORE,
      now: NOW,
    })
    expect(opened.ids).toEqual([])
    expect(opened.coverage).toMatchObject({ gap: true, gapReason: "schema" })

    // The fresh current window carries only this persona's new IDs.
    persist(dir, UNDERSCORE, ["only-b"], 1, NOW)
    expect(resumeIn(dir, UNDERSCORE).load.state?.ids).toEqual(["only-b"])
  })

  it("honours an explicit ledger file: no v2 namespace and no legacy adoption", () => {
    const dir = ledgerDir()
    const explicit = join(dir, "explicit.json")
    const env = { [TRIBE_DELIVERY_LEDGER_ENV]: explicit }
    expect(deliveryLedgerPath({ pane: ORIGINAL, env })).toBe(explicit)
    // A live window at the explicit path is resumed directly, never "adopted".
    writeFileSync(explicit, fixture(ORIGINAL, NOW - 60_000, ["row"]), "utf8")
    const r = resumeDeliveryLedger({ pane: ORIGINAL, env })
    expect(r?.load.state?.ids).toEqual(["row"])
  })
})

// #37430 - a failed hosted wake's stderr line has no reader in a hosted launch.
// The ledger is the durable half, so it must round-trip, stay bounded, and keep
// an older ledger readable as an empty list rather than a gap.
describe("failed hosted wakes (#37430)", () => {
  const opened = (): DeliveryLedgerState =>
    openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/luna6",
      now: NOW,
    })

  it("records newest-first and caps the list", () => {
    let state = opened()
    for (let index = 0; index < DELIVERY_WAKE_FAILURE_CAP + 2; index += 1) {
      state = recordDeliveryWakeFailure(state, {
        rowId: `row-${String(index)}`,
        cause: `cause-${String(index)}`,
        atMs: NOW + index,
      })
    }
    expect(state.wakeFailures).toHaveLength(DELIVERY_WAKE_FAILURE_CAP)
    expect(state.wakeFailures?.[0]).toEqual({ rowId: "row-6", cause: "cause-6", atMs: NOW + 6 })
  })

  it("round-trips a recorded failure through the atomic save", () => {
    const path = tempPath()
    saveDeliveryLedger(
      path,
      recordDeliveryWakeFailure(opened(), { rowId: "3898c622", cause: "exit 1: config-invalid", atMs: NOW }),
    )
    const loaded = loadDeliveryLedger(path)
    expect(loaded.coverage.gap).toBe(false)
    expect(loaded.state?.wakeFailures).toEqual([{ rowId: "3898c622", cause: "exit 1: config-invalid", atMs: NOW }])
    rmSync(path, { force: true })
  })

  it("reads a ledger written before this field as an empty list, never a gap", () => {
    const path = tempPath()
    const { wakeFailures: _omitted, ...legacy } = opened()
    writeFileSync(path, JSON.stringify(legacy))
    const loaded = loadDeliveryLedger(path)
    expect(loaded.coverage.gap).toBe(false)
    expect(loaded.state?.wakeFailures).toEqual([])
    rmSync(path, { force: true })
  })

  it("drops a malformed entry without losing the window", () => {
    const path = tempPath()
    writeFileSync(
      path,
      JSON.stringify({
        ...opened(),
        wakeFailures: [{ rowId: "ok", cause: "boom", atMs: NOW }, { rowId: "", cause: "x", atMs: NOW }, null],
      }),
    )
    const loaded = loadDeliveryLedger(path)
    expect(loaded.coverage.gap).toBe(false)
    expect(loaded.state?.wakeFailures).toEqual([{ rowId: "ok", cause: "boom", atMs: NOW }])
    rmSync(path, { force: true })
  })

  // #41281 (@cto 7897d42a): the cap may cut old records, but never silently - the count and the earliest
  // evicted time survive so health can say "+N earlier" and keep the outage start.
  const sevenFailures = (): DeliveryLedgerState => {
    let state = opened()
    for (let index = 0; index < DELIVERY_WAKE_FAILURE_CAP + 2; index += 1) {
      state = recordDeliveryWakeFailure(state, {
        rowId: `row-${String(index)}`,
        cause: "webhook POST 504",
        atMs: NOW + index,
      })
    }
    return state
  }

  it("41281: seven failures under a cap of five count two dropped, since the first one", () => {
    const state = sevenFailures()
    expect(state.wakeFailures).toHaveLength(DELIVERY_WAKE_FAILURE_CAP)
    expect(state.wakeFailuresDropped).toBe(2)
    expect(state.wakeFailuresDroppedSinceMs).toBe(NOW)
    expect(state.webhookWakeFailingSinceDroppedMs).toBe(NOW)
  })

  // @dev/13 b49431e1: an evicted ARGV failure counts in "+N earlier" but never starts the webhook clock.
  const argvThenFiveWebhook = (): DeliveryLedgerState => {
    let state = recordDeliveryWakeFailure(opened(), { rowId: "argv", cause: "exit 3", atMs: NOW - 180_000 })
    for (let index = 0; index < DELIVERY_WAKE_FAILURE_CAP; index += 1) {
      state = recordDeliveryWakeFailure(state, {
        rowId: `hook-${String(index)}`,
        cause: "webhook POST 504",
        atMs: NOW - 30_000,
      })
    }
    return state
  }

  it("41281: an evicted argv failure counts as dropped but leaves the webhook clock unset", () => {
    const state = argvThenFiveWebhook()
    expect(state.wakeFailuresDropped).toBe(1)
    expect(state.wakeFailuresDroppedSinceMs).toBe(NOW - 180_000)
    expect(state.webhookWakeFailingSinceDroppedMs).toBeUndefined()
  })

  it("41281: a webhook cure clears the webhook clock even while argv failures remain", () => {
    let state = recordDeliveryWakeFailure(opened(), { rowId: "argv", cause: "exit 3", atMs: NOW })
    for (let index = 0; index < DELIVERY_WAKE_FAILURE_CAP; index += 1) {
      state = recordDeliveryWakeFailure(state, {
        rowId: `hook-${String(index)}`,
        cause: "webhook POST 504",
        atMs: NOW + 1,
      })
    }
    // Push the argv row out too, then add one argv failure back, so argv failures remain after the cure.
    state = recordDeliveryWakeFailure(state, { rowId: "argv-2", cause: "exit 3", atMs: NOW + 2 })
    expect(state.webhookWakeFailingSinceDroppedMs).toBe(NOW + 1)
    const cured = cureDeliveryWakeFailures(state, (failure) => failure.cause.startsWith("webhook POST"))
    expect(cured.wakeFailures?.map((failure) => failure.rowId)).toEqual(["argv-2"])
    expect(cured.webhookWakeFailingSinceDroppedMs).toBeUndefined()
    expect(cured.wakeFailuresDropped).toBe(2)
  })

  it("41281: a cure that empties the list resets the dropped count; a partial cure keeps it", () => {
    const partial = cureDeliveryWakeFailures(sevenFailures(), (failure) => failure.rowId === "row-6")
    expect(partial.wakeFailuresDropped).toBe(2)
    const cured = cureDeliveryWakeFailures(sevenFailures(), () => true)
    expect(cured.wakeFailures).toEqual([])
    expect(cured.wakeFailuresDropped).toBeUndefined()
    expect(cured.wakeFailuresDroppedSinceMs).toBeUndefined()
    expect(cured.webhookWakeFailingSinceDroppedMs).toBeUndefined()
  })

  it("41281: the dropped fields round-trip and carry across a window roll; a malformed value reads as absent", () => {
    const path = tempPath()
    saveDeliveryLedger(path, sevenFailures())
    const loaded = loadDeliveryLedger(path).state
    expect(loaded?.wakeFailuresDropped).toBe(2)
    expect(loaded?.wakeFailuresDroppedSinceMs).toBe(NOW)
    expect(loaded?.webhookWakeFailingSinceDroppedMs).toBe(NOW)
    const rolled = openDeliveryLedgerWindow({
      existing: loaded,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/luna6",
      now: NOW + DELIVERY_LEDGER_WINDOW_MS + 1,
    })
    expect(rolled.wakeFailuresDropped).toBe(2)
    expect(rolled.wakeFailuresDroppedSinceMs).toBe(NOW)
    expect(rolled.webhookWakeFailingSinceDroppedMs).toBe(NOW)
    writeFileSync(
      path,
      JSON.stringify({
        ...sevenFailures(),
        wakeFailuresDropped: -1,
        wakeFailuresDroppedSinceMs: "x",
        webhookWakeFailingSinceDroppedMs: null,
      }),
    )
    const malformed = loadDeliveryLedger(path)
    expect(malformed.coverage.gap).toBe(false)
    expect(malformed.state?.wakeFailuresDropped).toBeUndefined()
    expect(malformed.state?.wakeFailuresDroppedSinceMs).toBeUndefined()
    expect(malformed.state?.webhookWakeFailingSinceDroppedMs).toBeUndefined()
    rmSync(path, { force: true })
  })
})
