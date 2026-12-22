import { expect, test } from "vitest"
import { parseTribeInboxStatusJson } from "../src/lib/inbox-status.ts"

test("counts-only answers serve a reader that needs counts (fleet-wake)", () => {
  const parsed = parseTribeInboxStatusJson('{"session":"@chief","unread_count":2,"owed_count":1}')
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  expect(parsed.status.unreadCount).toBe(2)
  expect(parsed.status.owedCount).toBe(1)
  expect(parsed.status.owedAlarmCount).toBeUndefined()
  expect(parsed.status.owedBalls).toBeUndefined()
})

test("owed details are typed when present, including an explicit empty oldest_owed", () => {
  const ball = { id: "b1", sender: "@chief", age_ms: 5, summary: null, alarm: false }
  const parsed = parseTribeInboxStatusJson(
    JSON.stringify({ unread_count: 0, owed_count: 1, owed_alarm_count: 0, owed_balls: [ball], oldest_owed: ball }),
  )
  expect(parsed.ok && parsed.status.oldestOwed?.id).toBe("b1")
  const empty = parseTribeInboxStatusJson('{"unread_count":0,"owed_count":0,"owed_balls":[],"oldest_owed":null}')
  expect(empty.ok).toBe(true)
})

test("a malformed field is a named refusal, never a zero", () => {
  expect(parseTribeInboxStatusJson("not json")).toMatchObject({ ok: false })
  expect(parseTribeInboxStatusJson('{"unread_count":-1,"owed_count":0}')).toMatchObject({
    ok: false,
    reason: "source read returned no valid unread_count",
  })
  expect(parseTribeInboxStatusJson('{"unread_count":0,"owed_count":0,"owed_balls":[{}]}')).toMatchObject({
    ok: false,
    reason: "source read returned malformed owed_balls entry",
  })
})
