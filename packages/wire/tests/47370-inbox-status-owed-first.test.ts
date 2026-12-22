import { describe, expect, test } from "vitest"
import { formatInboxStatus } from "../src/cli/read.ts"

describe("inbox-status leads with owed (#47370)", () => {
  test("a seat owing 2 with 66 unread verdicts reads as 2 owed, never 66 unanswered", () => {
    const line = formatInboxStatus({
      session: "@dev/24",
      unread_count: 66,
      oldest_unread_age_min: 9796,
      owed_count: 2,
      oldest_owed: { id: "b1", sender: "@chief", age_ms: 60_000, summary: null, alarm: false },
    }).split("\n")[0]
    expect(line).toBe("@dev/24: 2 owed (oldest 1min); 66 unread (oldest 9796min).")
  })
})
