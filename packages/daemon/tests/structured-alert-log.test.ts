/**
 * @failure  structured alert log lines emitted by wire omit service, span multiple lines, or produce invalid JSONL
 *           that Hab's stdio.log structured-line reader cannot decode.
 * @level    l0
 * @consumer wire daemon stdout structured alert emission (#31086 Q1, @cto c6ae2324)
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import { HAB_SERVICE_NAME_ENV } from "tribe-wire/lib/hab-session-env"
import { emitWireAlertLog, formatWireAlertLogLine } from "../src/lib/structured-alert-log.ts"

describe("structured-alert-log (#31086 Q1)", () => {
  test("formats a single compact JSONL line carrying time/level/name/msg and HAB_SERVICE_NAME_ENV", () => {
    const line = formatWireAlertLogLine({
      level: "warn",
      name: "wire:alert",
      msg: "vault-db refused",
      fields: { signal: "vault-db-missing", path: "/hh/pm/.km/state.db" },
      env: { [HAB_SERVICE_NAME_ENV]: "wire" },
      now: new Date("2026-12-01T10:00:00.000Z"),
    })
    expect(line.endsWith("\n")).toBe(true)
    expect(line.trim().includes("\n")).toBe(false)
    expect(JSON.parse(line)).toEqual({
      time: "2026-12-01T10:00:00.000Z",
      level: "warn",
      name: "wire:alert",
      msg: "vault-db refused",
      service: "wire",
      signal: "vault-db-missing",
      path: "/hh/pm/.km/state.db",
    })
  })

  test("falls back to service 'wire' when HAB_SERVICE_NAME is absent and writes through the provided sink", () => {
    const written: string[] = []
    const line = emitWireAlertLog(
      {
        level: "info",
        name: "wire:alert",
        msg: "vault-db present",
        fields: { signal: "vault-db-ok" },
        env: {},
        now: new Date("2026-12-01T10:05:00.000Z"),
      },
      (chunk) => written.push(chunk),
    )
    expect(written).toEqual([line])
    expect(JSON.parse(line)).toMatchObject({ service: "wire", signal: "vault-db-ok" })
  })
})
