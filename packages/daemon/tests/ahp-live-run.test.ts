import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { ahpHostPaths, ahpHostStateDir } from "tribe-wire/lib/ahp-host-join"
import {
  assertHostJoined,
  assertNoTokenMaterial,
  assertTurnSeen,
  LiveRunError,
  parseJoinReceipt,
  parsePluginStatus,
  parseSeatFile,
  readSecret,
  upsertSeat,
} from "../scripts/ahp-live-run.ts"

function tempHost(files: { join: string; secret: string }, record: string, secret = "s-1"): void {
  writeFileSync(files.join, record, { mode: 0o600 })
  chmodSync(files.join, 0o600)
  writeFileSync(files.secret, `${secret}\n`, { mode: 0o600 })
  chmodSync(files.secret, 0o600)
}

describe("parseJoinReceipt", () => {
  it("reads a registered receipt", () => {
    const record = parseJoinReceipt({
      ok: true,
      origin: "https://hightea.example",
      workspaceId: "ws_abc",
      hostId: "h-1",
      state: "registered",
      agentMemberId: "m-host",
    })
    expect(record).toMatchObject({ hostId: "h-1", workspaceId: "ws_abc", state: "registered", agentMemberId: "m-host" })
  })

  it("refuses an ok:false receipt with its code", () => {
    expect(() => parseJoinReceipt({ ok: false, code: "AHP_JOIN_CODE_EXPIRED", error: "code expired" })).toThrow(
      /AHP_JOIN_CODE_EXPIRED/,
    )
  })

  it("names the keys it received when the pair is missing, never their values", () => {
    let message = ""
    try {
      parseJoinReceipt({ ok: true, host: "h", token: "leaky" })
    } catch (error) {
      expect(error).toBeInstanceOf(LiveRunError)
      message = (error as Error).message
    }
    expect(message).toContain("origin/workspaceId/hostId")
    expect(message).toContain("ok, host, token")
    expect(message).not.toContain("leaky")
  })

  it("refuses an unknown state", () => {
    expect(() =>
      parseJoinReceipt({ ok: true, origin: "https://x.example", workspaceId: "ws_a", hostId: "h", state: "weird" }),
    ).toThrow(/pending or registered/)
  })
})

describe("the file gate", () => {
  it("names both files when the host is not joined", () => {
    const dir = mkdtempSync(join(tmpdir(), "ahp-live-"))
    const files = ahpHostPaths(dir)
    expect(() => assertHostJoined(files)).toThrow(/missing .*host-secret, .*host-join\.json/)
  })

  it("reads a joined host and its secret", () => {
    const dir = mkdtempSync(join(tmpdir(), "ahp-live-"))
    const files = ahpHostPaths(dir)
    tempHost(files, JSON.stringify({ origin: "https://x.example", workspaceId: "ws_a", hostId: "h", state: "pending" }))
    expect(assertHostJoined(files)).toMatchObject({ hostId: "h", state: "pending" })
    expect(readSecret(files)).toBe("s-1")
  })

  it("refuses a join record that is not Tribe's shape", () => {
    const dir = mkdtempSync(join(tmpdir(), "ahp-live-"))
    const files = ahpHostPaths(dir)
    tempHost(files, JSON.stringify({ hello: "world" }))
    expect(() => assertHostJoined(files)).toThrow(/lacks origin\/workspaceId\/hostId/)
  })

  it("refuses an empty secret for the proof", () => {
    const dir = mkdtempSync(join(tmpdir(), "ahp-live-"))
    const files = ahpHostPaths(dir)
    tempHost(
      files,
      JSON.stringify({ origin: "https://x.example", workspaceId: "ws_a", hostId: "h", state: "pending" }),
      "",
    )
    expect(() => readSecret(files)).toThrow(/secret is empty/)
  })

  it("puts the folder under XDG_DATA_HOME/tribe/ahp-host", () => {
    expect(ahpHostStateDir({ XDG_DATA_HOME: "/data", HOME: "/home/x" })).toBe("/data/tribe/ahp-host")
    expect(ahpHostStateDir({ HOME: "/home/x" })).toBe("/home/x/.local/share/tribe/ahp-host")
  })
})

describe("seat file", () => {
  it("selects only the named origin when two workspaces share a slug", () => {
    const root = mkdtempSync(join(tmpdir(), "ahp-live-"))
    for (const name of ["prod", "stage"]) {
      const dir = join(root, "teams", `ws_${name}`)
      mkdirSync(dir, { recursive: true })
      tempHost(
        ahpHostPaths(dir),
        JSON.stringify({
          origin: `https://${name}.example`,
          workspaceId: `ws_${name}`,
          slug: "hh",
          hostId: "h",
          state: "registered",
        }),
      )
    }
    const args = [
      join(import.meta.dirname, "../scripts/ahp-live-run.ts"),
      "seat",
      "--state-dir",
      root,
      "--team",
      "hh",
      "--member-id",
      "mem_4",
    ]
    expect(() => execFileSync("bun", args, { stdio: "pipe" })).toThrow(/ambiguous/)
    execFileSync("bun", [...args, "--origin", "https://stage.example"])
    expect(
      parseSeatFile(JSON.parse(readFileSync(join(root, "teams/ws_stage/ahp-seats.json"), "utf8"))).workspaceId,
    ).toBe("ws_stage")
    expect(existsSync(join(root, "teams/ws_prod/ahp-seats.json"))).toBe(false)
    expect(existsSync(join(root, "ahp-seats.json"))).toBe(false)
    execFileSync("bun", [args[0]!, "rollback", "--state-dir", root, "--team", "ws_stage"])
    expect(existsSync(join(root, "teams/ws_stage"))).toBe(false)
    expect(existsSync(join(root, "teams/ws_prod/host-join.json"))).toBe(true)
  })

  it("writes lane 2's v1 shape for the host's workspace", () => {
    expect(upsertSeat({ seat: "@dev/4", memberId: "mem_4" }, "ws_a")).toEqual({
      v: 1,
      workspaceId: "ws_a",
      seats: [{ seat: "@dev/4", memberId: "mem_4" }],
    })
  })

  it("keeps an identical row and appends a second seat", () => {
    const first = upsertSeat({ seat: "@dev/4", memberId: "mem_4" }, "ws_a")
    expect(upsertSeat({ seat: "@dev/4", memberId: "mem_4" }, "ws_a", first).seats).toHaveLength(1)
    expect(upsertSeat({ seat: "@dev/5", memberId: "mem_5" }, "ws_a", first).seats).toHaveLength(2)
  })

  it("refuses a second team's workspace", () => {
    const first = upsertSeat({ seat: "@dev/4", memberId: "mem_4" }, "ws_a")
    expect(() => upsertSeat({ seat: "@dev/5", memberId: "mem_5" }, "ws_b", first)).toThrow(/another workspace/)
  })

  it("refuses to re-point an existing seat at another member", () => {
    const first = upsertSeat({ seat: "@dev/4", memberId: "mem_4" }, "ws_a")
    expect(() => upsertSeat({ seat: "@dev/4", memberId: "mem_other" }, "ws_a", first)).toThrow(/another memberId/)
  })

  it("refuses a memberId already bound to another seat, and a padded seat name", () => {
    const first = upsertSeat({ seat: "@dev/4", memberId: "mem_4" }, "ws_a")
    expect(() => upsertSeat({ seat: "@dev/5", memberId: "mem_4" }, "ws_a", first)).toThrow(/another seat/)
    expect(() => upsertSeat({ seat: " @dev/5", memberId: "mem_5" }, "ws_a")).toThrow(/surrounding space/)
  })

  it("reads back a valid file and refuses a bad one by name", () => {
    expect(parseSeatFile({ v: 1, workspaceId: "ws_a", seats: [{ seat: "@dev/4", memberId: "m" }] }).seats).toHaveLength(
      1,
    )
    expect(() => parseSeatFile({ v: 2, workspaceId: "ws_a", seats: [] })).toThrow(/not version 1/)
    expect(() => parseSeatFile({ v: 1, seats: [] })).toThrow(/no workspaceId/)
    expect(() => parseSeatFile({ v: 1, workspaceId: "ws_a", seats: [{ seat: "@dev/4" }] })).toThrow(
      /not \{seat, memberId\}/,
    )
  })
})

describe("token-absent proof", () => {
  it("fails when a captured line carries the secret", () => {
    expect(() => assertNoTokenMaterial(['{"msg":"turn ok"}', "secret=s-1"], "s-1", "/tmp/daemon.log")).toThrow(
      /contain the host secret/,
    )
  })

  it("passes when no line carries it", () => {
    expect(() => assertNoTokenMaterial(['{"msg":"turn ok"}'], "s-1", "/tmp/daemon.log")).not.toThrow()
  })

  it("names the log path and filter when nothing matched", () => {
    expect(() => assertTurnSeen([], "tribe:ahp-host", "/tmp/daemon.log", 5000)).toThrow(/\/tmp\/daemon\.log/)
    expect(() => assertTurnSeen([], "tribe:ahp-host", "/tmp/daemon.log", 5000)).toThrow(/tribe:ahp-host/)
  })

  it("passes when a turn line was seen", () => {
    expect(() => assertTurnSeen(['{"msg":"turn start"}'], "tribe:ahp-host", "/tmp/daemon.log", 5000)).not.toThrow()
  })

  it("refuses namespace lines that never name a turn, relay or wake", () => {
    expect(() =>
      assertTurnSeen(['{"msg":"tribe:ahp-host plugin started"}'], "tribe:ahp-host", "/tmp/daemon.log", 5000),
    ).toThrow(/none names a turn, relay or wake/)
  })
})

describe("parsePluginStatus", () => {
  it("reads an active plugin line", () => {
    expect(parsePluginStatus("TRIBE STATUS\n\n  Plugins:\n    ahp-host: active\n")).toEqual({
      name: "ahp-host",
      active: true,
    })
  })

  it("reads an inactive plugin and keeps its reason", () => {
    expect(parsePluginStatus("  Plugins:\n    ahp-host: inactive — AHP_HOST_NOT_JOINED\n")).toEqual({
      name: "ahp-host",
      active: false,
      reason: "AHP_HOST_NOT_JOINED",
    })
  })

  it("reads a DOWN plugin as an error, not a reason", () => {
    expect(parsePluginStatus("  Plugins:\n    ahp-host: DOWN — join refused\n")).toEqual({
      name: "ahp-host",
      active: false,
      error: "join refused",
    })
  })

  it("names the plugin lines it did see when ahp-host is absent", () => {
    const text = "  Plugins:\n    github: active\n    health-monitor: inactive — off\n"
    expect(() => parsePluginStatus(text)).toThrow(/plugin lines seen: \[github, health-monitor\]/)
    expect(() => parsePluginStatus("")).toThrow(/printed no plugin line for ahp-host/)
  })
})
