/**
 * #37430 (@cto 7d6af1c0) - the failed hosted wake must have a READER, not just
 * a durable record. `tribe health` is that reader: this test pins what it
 * names, and pins that the two "nothing to show" states are distinguished from
 * a clean "none failed" instead of collapsing into silence.
 *
 * @failure  A recorded failed hosted wake stays silent: `tribe health` shows nothing, or reports a clean
 *           "none failed" when there is no kpi root or no ledger directory at all.
 * @level    l2
 * @consumer #37430 / tribe health delivery section
 * @testonly none
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { formatDeliveryWakeHealth } from "../src/cli/read.ts"
import {
  openDeliveryLedgerWindow,
  recordDeliveryWakeFailure,
  recordDeliveryWakeQueued,
  saveDeliveryLedger,
} from "../src/lib/delivery-ledger.ts"

const NOW = Date.parse("2026-11-21T12:30:00.000Z")

function emptyEnv(dir?: string): NodeJS.ProcessEnv {
  return dir === undefined ? {} : { TRIBE_DELIVERY_LEDGER_DIR: dir }
}

function writeLedger(
  dir: string,
  pane: string,
  failures: Array<{ rowId: string; cause: string }>,
  file = "tribe-delivery-v2-ledger.json",
): void {
  let state = openDeliveryLedgerWindow({
    existing: null,
    coverage: { restarts: 0, gap: false, gapReason: "none" },
    pane,
    now: NOW - 60_000,
  })
  for (const failure of failures) {
    state = recordDeliveryWakeFailure(state, { ...failure, atMs: NOW - 1_000 })
  }
  saveDeliveryLedger(join(dir, file), state)
}

describe("tribe health names failed hosted wakes (#37430)", () => {
  it("names the seat, the count, and the newest row id, cause and time", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-health-wake-"))
    writeLedger(dir, "@dev/luna6", [
      { rowId: "3898c622-1111-2222-3333-444455556666", cause: "exit 3, signal null, timeout 30000ms" },
    ])

    const lines = formatDeliveryWakeHealth(emptyEnv(dir), NOW).join("\n")

    expect(lines).toContain("@dev/luna6")
    expect(lines).toContain("1 failed hosted wake(s)")
    expect(lines).toContain("3898c622-1111-2222-3333-444455556666")
    expect(lines).toContain("exit 3")
    expect(lines).toContain("2026-11-21T12:29:59.000Z")
  })

  it("counts every failure but names the newest, and skips seats with none", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-health-wake-"))
    writeLedger(
      dir,
      "@dev/loud",
      [
        { rowId: "older-row", cause: "first" },
        { rowId: "newest-row", cause: "second" },
      ],
      "tribe-delivery-v2-loud.json",
    )
    writeLedger(dir, "@dev/quiet", [], "tribe-delivery-v2-quiet.json")

    const lines = formatDeliveryWakeHealth(emptyEnv(dir), NOW).join("\n")
    expect(lines).toContain("@dev/loud")
    expect(lines).toContain("2 failed hosted wake(s)")
    expect(lines).toContain("newest-row")
    expect(lines).not.toContain("older-row")
    expect(lines).not.toContain("@dev/quiet")
  })

  // #39832: a wake the host QUEUED behind a running turn is a busy seat, not a broken one. It must be
  // named as queued and must never enter the failed count.
  it("names a queued wake apart from failed wakes, never in the failed count", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-health-wake-"))
    const failedSeat = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/failed",
      now: NOW - 60_000,
    })
    saveDeliveryLedger(
      join(dir, "tribe-delivery-v2-failed.json"),
      recordDeliveryWakeFailure(failedSeat, { rowId: "failed-row", cause: "exit 3", atMs: NOW - 1_000 }),
    )
    const queuedSeat = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/busy",
      now: NOW - 60_000,
    })
    saveDeliveryLedger(
      join(dir, "tribe-delivery-v2-busy.json"),
      recordDeliveryWakeQueued(queuedSeat, {
        rowId: "queued-row",
        cause: "exit 6, WAKE_QUEUED: input queued behind a running turn",
        atMs: NOW - 1_000,
      }),
    )

    const lines = formatDeliveryWakeHealth(emptyEnv(dir), NOW).join("\n")
    expect(lines).toContain("Failed hosted wakes (a pushed row never started a turn):")
    expect(lines).toContain("@dev/failed: 1 failed hosted wake(s)")
    expect(lines).toContain("Queued hosted wakes (held by the host until the running turn ends; not failures):")
    expect(lines).toContain("@dev/busy: 1 queued hosted wake(s)")
    expect(lines).toContain("queued-row")
    expect(lines).not.toContain("@dev/busy: 1 failed")
    expect(lines).not.toContain("@dev/busy: 0 failed")
  })

  it("is silent when no seat recorded a failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-health-wake-"))
    writeLedger(dir, "@dev/quiet", [])
    expect(formatDeliveryWakeHealth(emptyEnv(dir), NOW)).toEqual([])
  })

  it("says the failure cannot be durable when there is no kpi root", () => {
    const lines = formatDeliveryWakeHealth(emptyEnv(), NOW).join("\n")
    expect(lines).toContain("not durable")
    expect(lines).toContain("25231")
  })

  it("names the missing ledger directory instead of reporting a clean none", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "tribe-health-wake-")), "absent")
    const lines = formatDeliveryWakeHealth(emptyEnv(dir), NOW).join("\n")
    expect(lines).toContain("no ledger directory at")
    expect(lines).toContain(dir)
  })

  // #41281 REQ 7: a webhook wake that has failed for over two minutes names the seat, since when, and why.
  it("names a webhook wake failing for over two minutes with its first failure time and newest cause", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-health-wake-"))
    let state = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/hosted",
      now: NOW - 600_000,
    })
    state = recordDeliveryWakeFailure(state, {
      rowId: "row-a",
      cause: "webhook POST 504: gateway",
      atMs: NOW - 180_000,
    })
    state = recordDeliveryWakeFailure(state, {
      rowId: "row-b",
      cause: "webhook POST failed: ECONNREFUSED",
      atMs: NOW - 150_000,
    })
    saveDeliveryLedger(join(dir, "tribe-delivery-v2-hosted.json"), state)
    let young = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/retrying",
      now: NOW - 600_000,
    })
    young = recordDeliveryWakeFailure(young, { rowId: "row-c", cause: "webhook POST 503", atMs: NOW - 30_000 })
    saveDeliveryLedger(join(dir, "tribe-delivery-v2-retrying.json"), young)

    const lines = formatDeliveryWakeHealth(emptyEnv(dir), NOW).join("\n")
    expect(lines).toContain(
      `@dev/hosted: webhook wake failing since ${new Date(NOW - 180_000).toISOString()}: webhook POST failed: ECONNREFUSED`,
    )
    // Under two minutes is a retry in progress: still counted among failed wakes, not yet "failing".
    expect(lines).not.toContain("@dev/retrying: webhook wake failing")
    expect(lines).toContain("@dev/retrying: 1 failed hosted wake(s)")
  })

  // #41281 (@cto 7897d42a): evicted failures are named as "+N earlier", and the outage start stays the first one.
  it("says how many older failures the cap dropped and keeps the first failure as the outage start", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-health-wake-"))
    let state = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/hosted",
      now: NOW - 600_000,
    })
    for (let index = 0; index < 7; index += 1) {
      state = recordDeliveryWakeFailure(state, {
        rowId: `row-${String(index)}`,
        cause: "webhook POST 504: gateway",
        atMs: NOW - 300_000 + index * 10_000,
      })
    }
    saveDeliveryLedger(join(dir, "tribe-delivery-v2-hosted.json"), state)

    const lines = formatDeliveryWakeHealth(emptyEnv(dir), NOW).join("\n")
    expect(lines).toContain(
      `@dev/hosted: webhook wake failing since ${new Date(NOW - 300_000).toISOString()}: webhook POST 504: gateway (+2 earlier)`,
    )
    expect(lines).toContain("@dev/hosted: 5 failed hosted wake(s) (+2 earlier); newest row-6")
  })

  // @dev/13 b49431e1 mixed-transport witness: one argv failure 180 s ago, then five webhook 504s 30 s ago, cap 5.
  // The argv row is evicted and counted, but webhook began failing 30 s ago, not 180 s ago.
  it("never dates a webhook outage from an evicted argv failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-health-wake-"))
    let state = openDeliveryLedgerWindow({
      existing: null,
      coverage: { restarts: 0, gap: false, gapReason: "none" },
      pane: "@dev/mixed",
      now: NOW - 600_000,
    })
    state = recordDeliveryWakeFailure(state, { rowId: "old-argv", cause: "argv error", atMs: NOW - 180_000 })
    for (let index = 0; index < 5; index += 1) {
      state = recordDeliveryWakeFailure(state, {
        rowId: `new-${String(index)}`,
        cause: "webhook POST 504",
        atMs: NOW - 30_000,
      })
    }
    saveDeliveryLedger(join(dir, "tribe-delivery-v2-mixed.json"), state)

    // At the witness instant the webhook is 30 s into its outage: a retry in progress, not yet "failing".
    const atWitness = formatDeliveryWakeHealth(emptyEnv(dir), NOW).join("\n")
    expect(atWitness).not.toContain("webhook wake failing since")
    expect(atWitness).toContain("@dev/mixed: 5 failed hosted wake(s) (+1 earlier)")
    // Past two minutes of webhook outage, the line dates it from the first webhook failure, with the overall count.
    const later = formatDeliveryWakeHealth(emptyEnv(dir), NOW + 100_000).join("\n")
    expect(later).toContain(
      `@dev/mixed: webhook wake failing since ${new Date(NOW - 30_000).toISOString()}: webhook POST 504 (+1 earlier)`,
    )
  })
})
