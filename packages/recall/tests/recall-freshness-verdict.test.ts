/**
 * @failure  `recall search`'s provenance and `recall status`'s isStale drift onto
 *           separate freshness windows again, so one `index_meta.last_rebuild`
 *           stamp reads "stale" (exit 3) in one instrument and "fresh" in the
 *           other, and neither names the window it judged.
 * @level    l1
 * @consumer @ag/recall/27930 — the one freshness verdict (src/lib/staleness.ts,
 *           read by src/lib/search.ts and src/history/scanner.ts)
 * @testonly none
 * @source-grep evaluateStaleDefaultMs reads the exported cadence, timeout and slack constants from staleness.ts
 *           source, so a mutated timeout shows as a different stale window rather than the value the test imported
 */
/**
 * ONE freshness verdict — @ag/recall/27930.
 *
 * `recall search` reported `provenance: "stale"` (exit 3) while `recall status`
 * reported `isStale: false` for the SAME `index_meta.last_rebuild` stamp: status
 * carried its own hard-coded 1h window while search used
 * `RECALL_STALE_THRESHOLD` (default 5m), so the two instruments gave two
 * verdicts about one index. These tests pin the single verdict both now read,
 * and that a stale answer names the root and the window it judged.
 */
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import type { IndexProvenanceDetail } from "../src/history/recall-shared"

process.env.RECALL_DB_PATH = ":memory:"

const { closeDb, getDb, setIndexMeta } = await import("../src/history/db")
const {
  INDEX_FRESHNESS_ROOT,
  RECALL_INDEX_CADENCE,
  RECALL_INDEX_RUN_ALLOWANCE,
  RECALL_INDEX_RUN_SLACK,
  RECALL_INDEX_RUN_TIMEOUT_SEC,
  RECALL_STALE_THRESHOLD_DEFAULT,
  describeFreshness,
  getStaleThresholdMs,
  judgeIndexFreshness,
  parseThreshold,
  provenanceForRefreshCoverage,
} = await import("../src/lib/staleness")
const { readIndexFreshness, readIndexProvenance, unprovenSuffix } = await import("../src/lib/search")
const { reviewMemorySystem } = await import("../src/history/scanner")

const originalThreshold = process.env.RECALL_STALE_THRESHOLD

/** Evaluate cadence+allowance from staleness.ts source, so a timeout mutation is visible. */
function evaluateStaleDefaultMs(source: string): number {
  const timeout = Number(/export const RECALL_INDEX_RUN_TIMEOUT_SEC = (\d+)/.exec(source)?.[1])
  const cadence = /export const RECALL_INDEX_CADENCE = "([^"]+)"/.exec(source)?.[1]
  if (!Number.isFinite(timeout) || cadence === undefined) {
    throw new Error("could not read cadence/timeout from staleness.ts")
  }
  const slack = /export const RECALL_INDEX_RUN_SLACK = "([^"]+)"/.exec(source)?.[1]
  const allowanceQuoted = /export const RECALL_INDEX_RUN_ALLOWANCE = "([^"]+)"/.exec(source)?.[1]
  const allowanceTemplate = /export const RECALL_INDEX_RUN_ALLOWANCE = `([^`]+)`/.exec(source)?.[1]
  let allowance: string
  if (allowanceTemplate !== undefined) {
    allowance = new Function(
      "RECALL_INDEX_RUN_TIMEOUT_SEC",
      "parseThreshold",
      "RECALL_INDEX_RUN_SLACK",
      `return \`${allowanceTemplate}\``,
    )(timeout, parseThreshold, slack) as string
  } else if (allowanceQuoted !== undefined) {
    allowance = allowanceQuoted
  } else {
    throw new Error("could not read RECALL_INDEX_RUN_ALLOWANCE initializer")
  }
  return parseThreshold(cadence) + parseThreshold(allowance)
}

/** A `last_rebuild` stamp as it is stored, aged by `ms`. */
function stampAgedBy(ms: number): string {
  return new Date(Date.now() - ms).toISOString()
}

beforeEach(() => {
  delete process.env.RECALL_STALE_THRESHOLD
  closeDb()
  setIndexMeta(getDb(), "last_rebuild", stampAgedBy(60_000))
})

afterEach(() => {
  if (originalThreshold === undefined) delete process.env.RECALL_STALE_THRESHOLD
  else process.env.RECALL_STALE_THRESHOLD = originalThreshold
  closeDb()
})

describe("the one freshness verdict", () => {
  test("judges the documented window and names itself the default", () => {
    const fresh = judgeIndexFreshness(stampAgedBy(60_000))
    expect(RECALL_INDEX_CADENCE).toBe("4h")
    expect(RECALL_STALE_THRESHOLD_DEFAULT).toBe("275m")
    expect(parseThreshold(RECALL_STALE_THRESHOLD_DEFAULT)).toBe(
      parseThreshold(RECALL_INDEX_CADENCE) + parseThreshold(RECALL_INDEX_RUN_ALLOWANCE),
    )
    expect(fresh.windowMs).toBe(getStaleThresholdMs())
    expect(fresh.windowMs).toBe(275 * 60 * 1000)
    expect(fresh.windowSource).toBe("default")
    expect(fresh.root).toBe(INDEX_FRESHNESS_ROOT)
    expect(fresh.provenance).toBe("complete")
  })

  /**
   * @failure The reader window stays 275m when the recall-index timeout doubles,
   *          because allowance is a second literal instead of timeout plus slack.
   * @level l1
   * @consumer @i/1-instruments/28594/28600/28613 AC3 — window derived from cadence plus run time
   * @testonly none
   */
  test("allowance is timeout plus slack, so a timeout mutation changes the window", () => {
    const src = readFileSync(new URL("../src/lib/staleness.ts", import.meta.url), "utf8")
    expect(evaluateStaleDefaultMs(src)).toBe(275 * 60 * 1000)
    const mutated = src.replace(
      /export const RECALL_INDEX_RUN_TIMEOUT_SEC = 1800/,
      "export const RECALL_INDEX_RUN_TIMEOUT_SEC = 3600",
    )
    expect(evaluateStaleDefaultMs(mutated)).toBe(305 * 60 * 1000)
    expect(RECALL_INDEX_RUN_TIMEOUT_SEC).toBe(1800)
    expect(parseThreshold(RECALL_INDEX_RUN_ALLOWANCE)).toBe(
      parseThreshold(`${RECALL_INDEX_RUN_TIMEOUT_SEC}s`) + parseThreshold(RECALL_INDEX_RUN_SLACK),
    )
  })

  test("a stamp past the window is stale, and the verdict carries the age it judged", () => {
    const stale = judgeIndexFreshness(stampAgedBy(280 * 60 * 1000))
    expect(stale.provenance).toBe("stale")
    expect(stale.ageMs).toBeGreaterThanOrEqual(280 * 60 * 1000)
    expect(stale.lastRebuild).toBeTruthy()
  })

  test("an env override IS the window, and the verdict says which source judged", () => {
    process.env.RECALL_STALE_THRESHOLD = "1h"
    const thirtyMinutes = judgeIndexFreshness(stampAgedBy(30 * 60 * 1000))
    expect(thirtyMinutes.windowMs).toBe(60 * 60 * 1000)
    expect(thirtyMinutes.windowSource).toBe("RECALL_STALE_THRESHOLD")
    expect(thirtyMinutes.provenance).toBe("complete")
  })

  test("no stamp is missing; an unreadable stamp is unknown", () => {
    expect(judgeIndexFreshness(null).provenance).toBe("missing")
    expect(judgeIndexFreshness(null).ageMs).toBeNull()
    expect(judgeIndexFreshness("not-a-date").provenance).toBe("unknown")
  })

  test("a stale answer names the root and the window it judged", () => {
    const named = describeFreshness(judgeIndexFreshness(stampAgedBy(280 * 60 * 1000)))
    expect(named).toContain(INDEX_FRESHNESS_ROOT)
    expect(named).toContain("window")
    expect(named).toContain("old")
    expect(named).toContain("280m old vs 275m window (default)")
  })

  /**
   * @failure Normal 4h timer cycles are rejected by a shorter reader allowance.
   * @level l1
   * @consumer recall search/status using the recall-index timer's completed stamp
   * @testonly none
   */
  test.each([
    [30 * 60_000, "complete"],
    [275 * 60_000, "complete"],
    [275 * 60_000 + 1, "stale"],
    [280 * 60_000, "stale"],
  ] as const)("judges scheduled-cycle age %dms as %s", (ageMs, provenance) => {
    const now = Date.now()
    const verdict = judgeIndexFreshness(new Date(now - ageMs).toISOString(), now)
    expect(verdict.provenance).toBe(provenance)
    expect(verdict.ageMs).toBe(ageMs)
  })
})

describe("search and status cannot disagree about one stamp", () => {
  test("a stamp inside the window reads complete and not stale, in both instruments", async () => {
    setIndexMeta(getDb(), "last_rebuild", stampAgedBy(60_000))
    const search = readIndexProvenance({})
    const review = await reviewMemorySystem(process.cwd(), { skipLlm: true, skipSearchBenchmarks: true, vaultDb: null })
    expect(search).toBe("complete")
    expect(review.indexHealth.freshness.provenance).toBe(search)
    expect(review.indexHealth.isStale).toBe(false)
  })

  test("a stamp past the window reads stale and IS stale, in both instruments", async () => {
    setIndexMeta(getDb(), "last_rebuild", stampAgedBy(280 * 60 * 1000))
    const search = readIndexProvenance({})
    const review = await reviewMemorySystem(process.cwd(), { skipLlm: true, skipSearchBenchmarks: true, vaultDb: null })
    // The defect @ag/recall/27930 was this pair reading "stale" beside
    // isStale:false, because status judged a 1h window while search judged 5m.
    expect(search).toBe("stale")
    expect(review.indexHealth.isStale).toBe(true)
    expect(review.indexHealth.freshness.provenance).toBe(search)
    expect(review.indexHealth.freshness).toMatchObject({
      root: INDEX_FRESHNESS_ROOT,
      windowMs: 275 * 60 * 1000,
    })
  })

  test("the search answer itself carries the root and window it judged", () => {
    setIndexMeta(getDb(), "last_rebuild", stampAgedBy(280 * 60 * 1000))
    const freshness = readIndexFreshness({})
    expect(freshness.provenance).toBe("stale")
    expect(freshness.root).toBe(INDEX_FRESHNESS_ROOT)
    expect(freshness).toMatchObject({ windowMs: 275 * 60 * 1000 })
  })
})

/**
 * @failure A query answered `provenance: "complete"` (and exited 0 on an empty result) while its own refresh
 *          receipt listed Codex and Grok transcripts it could not read — a proven absence for two providers never
 *          searched (#40868).
 * @level l1
 * @consumer @ag/recall/40868; raw and synthesized CLI reads that lower an age-fresh verdict by their receipt.
 * @testonly none
 */
describe("a refresh coverage gap lowers an age-fresh verdict (#40868)", () => {
  const fresh = (provenance: "complete" | "stale" = "complete"): Parameters<typeof provenanceForRefreshCoverage>[0] =>
    provenance
  const scope = (overrides: {
    providerPartial?: { provider: "codex" | "grok"; reason: string }[]
    stoppedBy?: "cap" | "busy"
  }) => ({
    indexed: 0,
    notSearched: 0,
    providerPartial: [],
    ...overrides,
  })

  test("an age-fresh verdict with unreadable providers is partial, never complete", () => {
    expect(
      provenanceForRefreshCoverage(
        fresh(),
        scope({ providerPartial: [{ provider: "codex", reason: "Ag reported unreadable transcript sources" }] }),
      ),
    ).toBe("partial")
  })

  test("a pass that stopped at its cap or behind a writer is partial too", () => {
    expect(provenanceForRefreshCoverage(fresh(), scope({ stoppedBy: "cap" }))).toBe("partial")
    expect(provenanceForRefreshCoverage(fresh(), scope({ stoppedBy: "busy" }))).toBe("partial")
  })

  test("full coverage leaves the age verdict alone", () => {
    expect(provenanceForRefreshCoverage(fresh(), scope({}))).toBe("complete")
    expect(provenanceForRefreshCoverage(fresh(), null)).toBe("complete")
    expect(provenanceForRefreshCoverage(fresh(), undefined)).toBe("complete")
  })

  test("a worse age verdict is not upgraded or renamed by the receipt", () => {
    expect(
      provenanceForRefreshCoverage(
        fresh("stale"),
        scope({ providerPartial: [{ provider: "grok", reason: "Ag reported unreadable transcript sources" }] }),
      ),
    ).toBe("stale")
  })
})

/**
 * @failure The UNPROVEN suffix stamped every provider gap "transcripts unreadable", so a pass that
 *          merely hit its 10 s indexing cap told the reader Codex transcripts were unreadable (#41466).
 * @level l1
 * @consumer raw recall reads that print the suffix beside an empty or partial answer.
 * @testonly none
 */
describe("a partial refresh names each provider's own reason (#41466)", () => {
  test("a capped provider is never blanket-labelled unreadable", () => {
    const detail: IndexProvenanceDetail = {
      provenance: "partial",
      root: INDEX_FRESHNESS_ROOT,
      lastRebuild: null,
      ageMs: null,
      windowMs: 0,
      windowSource: "test",
      refresh: {
        indexed: 0,
        elapsedMs: 1,
        notSearched: 3,
        providerPartial: [
          { provider: "grok", reason: "Ag reported unreadable transcript sources" },
          { provider: "codex", reason: "the refresh reached its 10s cap" },
        ],
      },
    }

    expect(unprovenSuffix("partial", detail)).toBe(
      " — UNPROVEN (partial refresh: Ag reported unreadable transcript sources (grok); the refresh reached its 10s cap (codex))",
    )
  })
})
