/**
 * @failure  Malformed or inconsistent state:sync alert observations fail to match habmod buckets or crash log evaluation
 * @level    l0
 * @consumer #42973 (@cto d5d021ec) tribe-wire/lib/alert-observation state:sync protocol helpers
 * @testonly none
 */
import { describe, expect, it } from "vitest"
import {
  ALERT_SYNC_INTERVAL_MS,
  alertSyncBucketKey,
  formatAlertSyncLine,
  parseAlertSyncOpenKeys,
} from "../src/lib/alert-observation.ts"

describe("#42973 (@cto d5d021ec): alert-observation state:sync helpers", () => {
  it("formats deterministic state:sync JSONL and round-trips through parseAlertSyncOpenKeys with the shared bucket key", () => {
    expect(ALERT_SYNC_INTERVAL_MS).toBe(5 * 60_000)
    const now = new Date("2026-12-09T18:00:00.000Z")
    const line = formatAlertSyncLine({
      emitter: "wait-watch",
      open: [
        ["@dev/24", "demand-unconsumed", "@chief"],
        ["@dev/12", "demand-unconsumed", "@chief"],
        ["@dev/24", "demand-unconsumed", "@chief"],
      ],
      now,
      env: {},
    })
    const parsed = JSON.parse(line) as { state: string; emitter: string; open: unknown; time: string }
    expect(parsed.state).toBe("sync")
    expect(parsed.emitter).toBe("wait-watch")
    expect(parsed.time).toBe("2026-12-09T18:00:00.000Z")
    expect(parsed.open).toEqual([
      ["@dev/12", "demand-unconsumed", "@chief"],
      ["@dev/24", "demand-unconsumed", "@chief"],
    ])
    const keys = parseAlertSyncOpenKeys("wait-watch", parsed.open)
    expect(keys).not.toBeNull()
    expect(
      keys!.has(
        alertSyncBucketKey({
          emitter: "wait-watch",
          subject: "@dev/24",
          condition: "demand-unconsumed",
          owner: "@chief",
        }),
      ),
    ).toBe(true)
    expect(
      keys!.has(
        alertSyncBucketKey({
          emitter: "quota-wall",
          subject: "@dev/24",
          condition: "demand-unconsumed",
          owner: "@chief",
        }),
      ),
    ).toBe(false)
  })

  it("rejects malformed open lists by returning null", () => {
    expect(parseAlertSyncOpenKeys("wait-watch", "bad")).toBeNull()
    expect(parseAlertSyncOpenKeys("wait-watch", [["only-two", "fields"]])).toBeNull()
    expect(parseAlertSyncOpenKeys("wait-watch", [["", "cond", "@chief"]])).toBeNull()
    expect(parseAlertSyncOpenKeys("", [])).toBeNull()
  })
})
