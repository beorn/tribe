import { describe, expect, it } from "vitest"
import {
  assertNoTokenMaterial,
  assertTurnSeen,
  LiveRunError,
  parseJoinAnswer,
  parsePluginStatus,
  upsertSeat,
  type SeatsFile,
} from "../scripts/ahp-live-run.ts"

describe("parseJoinAnswer", () => {
  it("reads the top-level hostId+secret", () => {
    const record = parseJoinAnswer({ hostId: "h-1", secret: "s-1" }, "2026-12-11T00:00:00Z")
    expect(record.hostId).toBe("h-1")
    expect(record.secret).toBe("s-1")
  })

  it("reads the same pair under result", () => {
    const record = parseJoinAnswer({ result: { hostId: "h-2", secret: "s-2" } }, "2026-12-11T00:00:00Z")
    expect(record).toMatchObject({ hostId: "h-2", secret: "s-2", schema: "tribe.ahp-host/host/1" })
  })

  it("refuses loudly, naming the keys it received and never their values", () => {
    let message = ""
    try {
      parseJoinAnswer({ host: "h-3", token: "leaky-value" }, "2026-12-11T00:00:00Z")
    } catch (error) {
      expect(error).toBeInstanceOf(LiveRunError)
      message = (error as Error).message
    }
    expect(message).toContain("hostId+secret")
    expect(message).toContain("host, token")
    expect(message).not.toContain("leaky-value")
  })
})

describe("upsertSeat", () => {
  const row = { seat: "@dev/4", memberId: "m-4", wake: "push" as const }

  it("adds the first seat", () => {
    expect(upsertSeat(undefined, row).seats).toEqual([row])
  })

  it("keeps an existing row identical", () => {
    const file: SeatsFile = { schema: "tribe.ahp-host/seats/1", seats: [row] }
    expect(upsertSeat(file, row).seats).toEqual([row])
  })

  it("refuses to overwrite a seat with a different member id", () => {
    const file: SeatsFile = { schema: "tribe.ahp-host/seats/1", seats: [row] }
    expect(() => upsertSeat(file, { ...row, memberId: "m-other" })).toThrow(/refusing to overwrite/)
  })
})

describe("token-absent proof", () => {
  it("fails when a captured line carries the secret", () => {
    expect(() => assertNoTokenMaterial(['{"msg":"turn ok"}', 'secret=s-1'], "s-1", "/tmp/daemon.log")).toThrow(
      /contain the host secret/,
    )
  })

  it("passes when no line carries it", () => {
    expect(() => assertNoTokenMaterial(['{"msg":"turn ok"}'], "s-1", "/tmp/daemon.log")).not.toThrow()
  })

  it("refuses to call an empty-secret run token-absent", () => {
    expect(() => assertNoTokenMaterial([], "", "/tmp/daemon.log")).toThrow(/secret is empty/)
  })

  it("names the log path and filter when nothing matched", () => {
    expect(() => assertTurnSeen([], "tribe:ahp-host", "/tmp/daemon.log", 5000)).toThrow(/\/tmp\/daemon\.log/)
    expect(() => assertTurnSeen([], "tribe:ahp-host", "/tmp/daemon.log", 5000)).toThrow(/tribe:ahp-host/)
  })

  it("passes when a turn line was seen", () => {
    expect(() => assertTurnSeen(['{"msg":"turn start"}'], "tribe:ahp-host", "/tmp/daemon.log", 5000)).not.toThrow()
  })

  it("refuses namespace lines that never name a turn", () => {
    expect(() =>
      assertTurnSeen(['{"msg":"tribe:ahp-host plugin started"}'], "tribe:ahp-host", "/tmp/daemon.log", 5000),
    ).toThrow(/none names a turn/)
  })
})

describe("parsePluginStatus", () => {
  it("reads an active plugin line", () => {
    const text = "TRIBE STATUS\n\n  Plugins:\n    ahp-host: active\n"
    expect(parsePluginStatus(text)).toEqual({ name: "ahp-host", active: true })
  })

  it("reads an inactive plugin and keeps its reason", () => {
    const text = "  Plugins:\n    ahp-host: inactive — TRIBE_AHP_URL unset\n"
    expect(parsePluginStatus(text)).toEqual({
      name: "ahp-host",
      active: false,
      reason: "TRIBE_AHP_URL unset",
    })
  })

  it("reads a DOWN plugin as an error, not a reason", () => {
    const text = "  Plugins:\n    ahp-host: DOWN — join refused\n"
    expect(parsePluginStatus(text)).toEqual({ name: "ahp-host", active: false, error: "join refused" })
  })

  it("names the plugin lines it did see when ahp-host is absent", () => {
    const text = "  Plugins:\n    github: active\n    health-monitor: inactive — off\n"
    expect(() => parsePluginStatus(text)).toThrow(/plugin lines seen: \[github, health-monitor\]/)
    expect(() => parsePluginStatus("")).toThrow(/printed no plugin line for ahp-host/)
  })
})
