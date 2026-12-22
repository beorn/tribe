/**
 * @failure #44360: the Gateway reads the wrong agents shape from a Tribe host, sends wake to a seat that never asked, or a retired or unknown request is answered instead of refused by name.
 * @level l0
 * @consumer the ahp-host x-hh/agents/list row (agents-list.ts) and the Gateway agents read.
 * @testonly none
 *
 * #44360 lane 2: the agents read answers the shape the Gateway reads (a native row and a binding per seat), sends wake
 * only when asked, refuses the ahpd name and unknown params by name, and the agents-changed notice stays dark until named.
 */
import { describe, expect, test } from "vitest"
import {
  HostRefusal,
  type AhpSeat,
  type CapabilityRow,
  type HostContext,
  type HostTables,
  type MethodHandler,
  type SeatRoster,
} from "./contract.ts"
import { agentsListResult, registerAgentsList } from "./agents-list.ts"

const seats: AhpSeat[] = [
  { seat: "@dev/8", memberId: "mem_8", nativeAgentId: "@dev/8" },
  { seat: "@dev/7", memberId: "mem_7", nativeAgentId: "@dev/7" },
]

function fakeTables() {
  const capabilities: CapabilityRow[] = []
  const methods = new Map<string, MethodHandler>()
  const tables: HostTables = {
    capability: (row) => void capabilities.push(row),
    method: (name, handler) => void methods.set(name, handler),
    notification: () => {},
  }
  return { tables, capabilities, methods }
}

function fakeRoster(connected: string[]) {
  const listeners = new Set<() => void>()
  const roster: SeatRoster = {
    seats: () => seats,
    byMember: (memberId) => seats.find((seat) => seat.memberId === memberId),
    bySeat: (name) => seats.find((seat) => seat.seat === name),
    wakeOf: (seat, linkUp) => (linkUp && connected.includes(seat.seat) ? "awake" : "unwakable"),
    onChange: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
  }
  return { roster, fire: () => listeners.forEach((fn) => fn()) }
}

const ctx = (linkUp = true, sent: unknown[] = []): HostContext => ({
  notify: (method, params) => void sent.push({ method, params }),
  linkUp: () => linkUp,
  meta: undefined,
})

describe("agentsListResult", () => {
  test("#45361: every row carries the agent-record fields Hightea's host tab validates", () => {
    const result = agentsListResult(seats, { reads: [], wakeOf: () => "awake" })
    for (const row of result.rows) {
      expect(typeof row.id).toBe("string")
      expect(Number.isInteger(row.revision) && row.revision >= 0).toBe(true)
      expect(typeof row.state).toBe("string")
      expect(Array.isArray(row.operations)).toBe(true)
    }
  })

  test("gives every seat a native row and a binding, sorted, with no wake unless asked", () => {
    expect(agentsListResult(seats, { reads: [], wakeOf: () => "awake" })).toEqual({
      rows: [
        { id: "@dev/7", name: "@dev/7", revision: 0, state: "ready", operations: [] },
        { id: "@dev/8", name: "@dev/8", revision: 0, state: "ready", operations: [] },
      ],
      inventoryCoverage: "all",
      configuredAgents: {
        kind: "ok",
        entries: [
          { memberId: "mem_7", nativeAgentId: "@dev/7" },
          { memberId: "mem_8", nativeAgentId: "@dev/8" },
        ],
      },
    })
  })
})

describe("registerAgentsList", () => {
  test("declares agent-wake@1 and agents-changed@1 by default, and allows disabling agents-changed@1 (#44895)", () => {
    const { tables, capabilities } = fakeTables()
    registerAgentsList(tables, fakeRoster([]).roster)
    expect(capabilities.map((row) => [row.capability, row.enabled()])).toEqual([
      ["agent-wake@1", true],
      ["agents-changed@1", true],
    ])

    const disabled = fakeTables()
    registerAgentsList(disabled.tables, fakeRoster([]).roster, { agentsChanged: false })
    expect(disabled.capabilities.find((row) => row.capability === "agents-changed@1")?.enabled()).toBe(false)
  })

  test("answers wake when the read asks for it, and every seat is unwakable while the link is down", async () => {
    const { tables, methods } = fakeTables()
    registerAgentsList(tables, fakeRoster(["@dev/7"]).roster)
    const list = methods.get("x-hh/agents/list")!
    const up = (await list({ reads: ["wake"] }, ctx(true))) as ReturnType<typeof agentsListResult>
    expect(up.configuredAgents.entries.map((entry) => [entry.memberId, entry.wake])).toEqual([
      ["mem_7", "awake"],
      ["mem_8", "unwakable"],
    ])
    const down = (await list({ reads: ["wake"] }, ctx(false))) as ReturnType<typeof agentsListResult>
    expect(down.configuredAgents.entries.map((entry) => entry.wake)).toEqual(["unwakable", "unwakable"])
    const plain = (await list(undefined, ctx(true))) as ReturnType<typeof agentsListResult>
    expect(plain.configuredAgents.entries.every((entry) => !("wake" in entry))).toBe(true)
  })

  test.each([
    ["an unknown param", { channel: "agents" }, "INVALID_PARAMS"],
    ["reads that are not names", { reads: [1] }, "INVALID_PARAMS"],
    ["a read this host does not know", { reads: ["wake", "mood"] }, "UNKNOWN_READ"],
  ])("refuses %s by name", async (_label, params, code) => {
    const { tables, methods } = fakeTables()
    registerAgentsList(tables, fakeRoster([]).roster)
    await expect(async () => methods.get("x-hh/agents/list")!(params, ctx())).rejects.toMatchObject({
      name: "HostRefusal",
      code,
    })
  })

  test("refuses AHP_SEATS_UNREADABLE while the seat file never read well, and answers from a kept roster (F1)", async () => {
    const { roster } = fakeRoster([])
    const reading = { state: "unreadable" as const, detail: "SEAT_FILE_INVALID: bad", keptLast: false }
    const { tables, methods } = fakeTables()
    registerAgentsList(tables, { ...roster, reading: () => reading })
    await expect(async () => methods.get("x-hh/agents/list")!({}, ctx())).rejects.toMatchObject({
      code: "AHP_SEATS_UNREADABLE",
      message: "SEAT_FILE_INVALID: bad",
    })
    const kept = fakeTables()
    registerAgentsList(kept.tables, { ...roster, reading: () => ({ ...reading, keptLast: true }) })
    expect(await kept.methods.get("x-hh/agents/list")!({}, ctx())).toMatchObject({ inventoryCoverage: "all" })
  })

  test("refuses ahpd's method name by name", async () => {
    const { tables, methods } = fakeTables()
    registerAgentsList(tables, fakeRoster([]).roster)
    await expect(async () => methods.get("x-ahpd/agents/list")!({}, ctx())).rejects.toBeInstanceOf(HostRefusal)
    await expect(async () => methods.get("x-ahpd/agents/list")!({}, ctx())).rejects.toMatchObject({
      code: "METHOD_RETIRED",
    })
  })

  test("sends throttled agents-changed notices while linked, including after a refused read is repaired, and cleans up on stop (#44895)", async () => {
    const { roster, fire } = fakeRoster([])
    const disabled = registerAgentsList(fakeTables().tables, roster, { agentsChanged: false })
    const disabledSent: unknown[] = []
    disabled.notifyChanges(ctx(true, disabledSent))
    fire()
    expect(disabledSent).toEqual([])

    let clock = 10_000
    const pending: { fn: () => void; ms: number; cleared: boolean }[] = []
    const timers = {
      set(fn: () => void, ms: number) {
        const entry = { fn, ms, cleared: false }
        pending.push(entry)
        return entry
      },
      clear(handle: unknown) {
        ;(handle as { cleared: boolean }).cleared = true
      },
    }
    let reading: { state: "ok" | "unreadable"; detail: string; keptLast: boolean } = {
      state: "unreadable",
      detail: "SEAT_FILE_INVALID: broken",
      keptLast: false,
    }
    const wired = fakeTables()
    const controller = registerAgentsList(
      wired.tables,
      { ...roster, reading: () => reading },
      {
        throttleMs: 1000,
        timers,
        now: () => clock,
      },
    )
    const sent: unknown[] = []
    let up = true
    const stop = controller.notifyChanges({
      notify: (method, params) => void sent.push({ method, params }),
      linkUp: () => up,
    })

    // First read fails because the seat file is unreadable.
    await expect(async () =>
      wired.methods.get("x-hh/agents/list")!({ reads: ["wake"] }, ctx(true)),
    ).rejects.toMatchObject({
      code: "AHP_SEATS_UNREADABLE",
    })

    // Repairing the seat file fires onChange and emits one notice even though no read succeeded yet.
    reading = { state: "ok", detail: "ok", keptLast: false }
    fire()
    expect(sent).toEqual([
      {
        method: "action",
        params: { channel: "x-ahpd-agents://", action: { type: "x-ahpd-agents/changed", seq: 0 } },
      },
    ])

    // Burst inside 1000 ms folds into one trailing notice.
    clock += 200
    fire()
    clock += 200
    fire()
    expect(sent).toHaveLength(1)
    expect(pending).toHaveLength(1)
    expect(pending[0]!.ms).toBe(800)

    // Trailing timer fires at 1000 ms with seq 1.
    clock += 600
    pending[0]!.fn()
    expect(sent).toEqual([
      {
        method: "action",
        params: { channel: "x-ahpd-agents://", action: { type: "x-ahpd-agents/changed", seq: 0 } },
      },
      {
        method: "action",
        params: { channel: "x-ahpd-agents://", action: { type: "x-ahpd-agents/changed", seq: 1 } },
      },
    ])

    // Link down suppresses emission (including a late trailing timer).
    clock += 100
    fire()
    expect(pending).toHaveLength(2)
    up = false
    clock += 900
    pending[1]!.fn()
    expect(sent).toHaveLength(2)

    // Link back up resumes notices; stop() clears pending timer and unsubscribes.
    up = true
    clock += 1000
    fire()
    expect(sent).toHaveLength(3)
    expect(sent[2]).toEqual({
      method: "action",
      params: { channel: "x-ahpd-agents://", action: { type: "x-ahpd-agents/changed", seq: 2 } },
    })
    clock += 100
    fire()
    expect(pending).toHaveLength(3)
    stop()
    expect(pending[2]!.cleared).toBe(true)
    clock += 2000
    fire()
    expect(sent).toHaveLength(3)
  })
})
