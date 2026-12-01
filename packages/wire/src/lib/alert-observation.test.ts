/**
 * @failure Multiple alert emitters drift on JSONL schema or spam a log line every tick on active incident upserts (#31086, @cto 58deaf4e).
 * @level l0
 * @consumer tribe-wire/lib/alert-observation (shared by ag, tribe daemon, and root tools)
 * @testonly none
 */

import { describe, expect, it } from "vitest"
import { createEdgeAlertEmitter, formatAlertObservationLine } from "./alert-observation.ts"
import { HAB_SERVICE_NAME_ENV } from "./hab-session-env.ts"

describe("alert-observation (#31086, @cto 58deaf4e)", () => {
  it("formats reserved keys last, derives level from state, and falls back service to emitter", () => {
    const line = formatAlertObservationLine({
      emitter: "quota-wall",
      subject: "claude acme 7d",
      condition: "wall",
      state: "firing",
      owner: "@chief",
      summary: "acme 7d walled",
      env: {},
      now: new Date("2026-12-01T12:00:00.000Z"),
      extra: { level: "info", service: "spoofed", detail: "kept" },
    })
    expect(line.endsWith("\n")).toBe(true)
    const parsed = JSON.parse(line) as Record<string, unknown>
    expect(parsed).toEqual({
      time: "2026-12-01T12:00:00.000Z",
      level: "error",
      name: "alert:quota-wall",
      msg: "wall:firing",
      service: "quota-wall",
      emitter: "quota-wall",
      subject: "claude acme 7d",
      condition: "wall",
      state: "firing",
      owner: "@chief",
      summary: "acme 7d walled",
      detail: "kept",
    })

    const resolved = JSON.parse(
      formatAlertObservationLine({
        emitter: "wire",
        subject: "vault-db",
        condition: "missing",
        state: "resolved",
        env: { [HAB_SERVICE_NAME_ENV]: "wire-svc" },
        now: new Date("2026-12-01T12:01:00.000Z"),
      }),
    ) as Record<string, unknown>
    expect(resolved.level).toBe("info")
    expect(resolved.service).toBe("wire-svc")
    expect(resolved.msg).toBe("missing:resolved")
  })

  it("emits on state transitions only: raising twice then resolving writes exactly 2 lines", () => {
    const lines: string[] = []
    const edge = createEdgeAlertEmitter((line) => lines.push(line))
    const base = {
      emitter: "health-monitor",
      subject: "@dev/3",
      condition: "bridge-lost",
      owner: "@chief",
      env: {},
      now: new Date("2026-12-01T12:00:00.000Z"),
    } as const

    expect(edge.emit({ ...base, state: "firing", summary: "lost 5m" })).not.toBeNull()
    expect(edge.emit({ ...base, state: "firing", summary: "lost 10m" })).toBeNull()
    expect(edge.emit({ ...base, state: "resolved", summary: "live again" })).not.toBeNull()
    expect(edge.emit({ ...base, state: "resolved", summary: "still live" })).toBeNull()

    expect(lines).toHaveLength(2)
    expect((JSON.parse(lines[0]!) as { state: string }).state).toBe("firing")
    expect((JSON.parse(lines[1]!) as { state: string }).state).toBe("resolved")

    // Re-raising after resolve emits a third line.
    expect(edge.emit({ ...base, state: "firing", summary: "lost again" })).not.toBeNull()
    expect(lines).toHaveLength(3)
  })

  it("emits absent -> resolved once for restart-safe clears, suppresses repeats, and does not advance state when write throws", () => {
    const lines: string[] = []
    let failWrite = true
    const edge = createEdgeAlertEmitter((line) => {
      if (failWrite) throw new Error("stdout broken")
      lines.push(line)
    })
    const base = {
      emitter: "wire",
      subject: "proc-80",
      condition: "proc-read-pinned",
      owner: "@chief",
      env: {},
      now: new Date("2026-12-01T12:00:00.000Z"),
    } as const

    expect(() => edge.emit({ ...base, state: "firing", summary: "pinned" })).toThrow("stdout broken")
    failWrite = false
    // Retry succeeds because failed write did not advance edge state.
    expect(edge.emit({ ...base, state: "firing", summary: "pinned" })).not.toBeNull()
    expect(lines).toHaveLength(1)

    // Fresh emitter after restart: absent -> resolved emits once, second resolved is suppressed.
    const restarted = createEdgeAlertEmitter((line) => lines.push(line))
    expect(restarted.emit({ ...base, state: "resolved", summary: "healthy" })).not.toBeNull()
    expect(restarted.emit({ ...base, state: "resolved", summary: "still healthy" })).toBeNull()
    expect(lines).toHaveLength(2)
    expect((JSON.parse(lines[1]!) as { state: string }).state).toBe("resolved")
  })
})
