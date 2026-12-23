/**
 * @failure #33867: `tribe inbox-status --json` named no send of the seat's own, so a seat that had sent but not
 *          read could be read as dark. The parser accepts `own_send_ts` and keeps UNKNOWN apart from "none".
 * @level l1
 * @consumer coordination-watch, `tribe inbox-status` human line, the Stop hook's readers.
 * @testonly none
 */
import { describe, expect, it } from "vitest"

import { parseTribeInboxStatusJson } from "../src/lib/inbox-status.ts"

const answer = (extra: Record<string, unknown>) => JSON.stringify({ session: "@dev/5", unread_count: 1, ...extra })

describe("#33867 own_send_ts", () => {
  it("carries the seat's newest send when the daemon names one", () => {
    const parsed = parseTribeInboxStatusJson(answer({ own_send_ts: 1_799_000_000_000 }))
    expect(parsed.ok && parsed.status.ownSendTs).toBe(1_799_000_000_000)
  })

  it("keeps null (sent none there) apart from absent (older daemon: unknown)", () => {
    const none = parseTribeInboxStatusJson(answer({ own_send_ts: null }))
    expect(none.ok && none.status.ownSendTs).toBeNull()
    const unknown = parseTribeInboxStatusJson(answer({}))
    expect(unknown.ok && unknown.status.ownSendTs).toBeUndefined()
  })

  it("refuses a value that is not a non-negative integer rather than reading it as zero", () => {
    const parsed = parseTribeInboxStatusJson(answer({ own_send_ts: "soon" }))
    expect(parsed.ok).toBe(false)
  })
})
