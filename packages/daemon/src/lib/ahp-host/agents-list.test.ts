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
  test("gives every seat a native row and a binding, sorted, with no wake unless asked", () => {
    expect(agentsListResult(seats, { reads: [], wakeOf: () => "awake" })).toEqual({
      rows: [
        { id: "@dev/7", name: "@dev/7" },
        { id: "@dev/8", name: "@dev/8" },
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
  test("declares agent-wake@1 and keeps agents-changed@1 dark until its name is set", () => {
    const { tables, capabilities } = fakeTables()
    registerAgentsList(tables, fakeRoster([]).roster)
    expect(capabilities.map((row) => [row.capability, row.enabled()])).toEqual([
      ["agent-wake@1", true],
      ["agents-changed@1", false],
    ])

    const named = fakeTables()
    registerAgentsList(named.tables, fakeRoster([]).roster, { agentsChangedMethod: "x-hh/agents/changed" })
    expect(named.capabilities.find((row) => row.capability === "agents-changed@1")?.enabled()).toBe(true)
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

  test("sends the agents-changed notice on a roster change while the link is up, and only once it is named", () => {
    const { roster, fire } = fakeRoster([])
    const dark = registerAgentsList(fakeTables().tables, roster)
    const darkSent: unknown[] = []
    dark.notifyChanges(ctx(true, darkSent))
    fire()
    expect(darkSent).toEqual([])

    const named = registerAgentsList(fakeTables().tables, roster, { agentsChangedMethod: "x-hh/agents/changed" })
    const sent: unknown[] = []
    let up = true
    const stop = named.notifyChanges({
      notify: (method, params) => void sent.push({ method, params }),
      linkUp: () => up,
    })
    fire()
    up = false
    fire()
    expect(sent).toEqual([{ method: "x-hh/agents/changed", params: {} }])
    stop()
    up = true
    fire()
    expect(sent).toHaveLength(1)
  })
})
