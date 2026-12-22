/**
 * @failure 46552 (W1) — `tribe health` passed the delivery-ledger gaps into the report and printed none of
 *          them: a `tribe-delivery-*.json` that exists but cannot be parsed is a LOST window, and the health
 *          page said the same healthy lines it says when every ledger reads back. The reader that names it
 *          is `formatDeliveryWakeHealth`, so the case is on that function: a gap line by name, and no such
 *          line when the directory holds nothing to lose.
 * @level l0 - one pure formatter and a temporary ledger directory
 * @consumer `tribe health`'s text output; @hh/hightea/46552
 * @testonly none
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { TRIBE_DELIVERY_LEDGER_DIR_ENV } from "../src/lib/delivery-ledger.ts"
import { formatDeliveryWakeHealth } from "../src/cli/read.ts"

describe("46552 — health names a delivery ledger it could not read", () => {
  let dir: string | undefined
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it("says a ledger could not be read, by file name, instead of only the healthy lines", () => {
    dir = mkdtempSync(join(tmpdir(), "tribe-46552-w1-"))
    writeFileSync(join(dir, "tribe-delivery-@agent-lost.json"), "{ this is not a delivery ledger")
    const lines = formatDeliveryWakeHealth({ [TRIBE_DELIVERY_LEDGER_DIR_ENV]: dir }, Date.now())
    const text = lines.join("\n")
    expect(text, "an unreadable ledger is a lost window, not silence").toMatch(/could not be read/i)
    expect(text, "the gap names the file it lost").toContain("tribe-delivery-@agent-lost.json")
  })

  it("says nothing of gaps when there is no ledger at all", () => {
    dir = mkdtempSync(join(tmpdir(), "tribe-46552-w1-"))
    const lines = formatDeliveryWakeHealth({ [TRIBE_DELIVERY_LEDGER_DIR_ENV]: dir }, Date.now())
    expect(lines.join("\n")).not.toMatch(/could not be read/i)
  })
})
