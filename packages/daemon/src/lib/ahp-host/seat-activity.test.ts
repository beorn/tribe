/**
 * @failure #44621: Hightea's Agents page reads every Tribe seat "Unknown": the host never declares seat-activity@1 or
 *          never samples, samples a seat with no member or no live session, maps working/idle wrongly, or sends a
 *          sample Hightea's Gateway refuses.
 * @level l1
 * @consumer the ahp-host seat sampler (seat-activity.ts) and Hightea's seat rows (hicloud-cf-team active-turns.ts).
 * @testonly none: the sampler, the capability row and the refusal mirror are what the daemon runs.
 *
 * Timers are a manual clock: the 30 s cadence is stepped, never slept. tribe-ahp-contract.hightea.test.ts holds the
 * refusal mirror equal to Hightea's own seatSampleRefusal.
 */
import { describe, expect, it } from "vitest"
import type { AhpSeat, SeatRoster } from "./contract.ts"
import type { LinkTimers } from "./link.ts"
import {
  registerSeatActivity,
  SEAT_ACTIVITY_CAPABILITY,
  SEAT_SAMPLE_INTERVAL_MS,
  SEAT_SAMPLE_METHOD,
  type SeatSample,
  seatSampleRefusal,
  startSeatSampler,
} from "./seat-activity.ts"
import { createHostTables } from "./tables.ts"

const BOUND = { seat: "@dev/5", memberId: "mem_dev5", nativeAgentId: "@dev/5" } satisfies AhpSeat
const OTHER = { seat: "@dev/9", memberId: "mem_dev9", nativeAgentId: "@dev/9" } satisfies AhpSeat
const UNBOUND = { seat: "@dev/7", nativeAgentId: "@dev/7" } satisfies AhpSeat

function manualTimers() {
  let next = 1
  const pending = new Map<number, { fn: () => void; ms: number }>()
  const timers: LinkTimers = {
    set(fn, ms) {
      const id = next++
      pending.set(id, { fn, ms })
      return id
    },
    clear: (handle) => void pending.delete(handle as number),
  }
  return {
    timers,
    delays: () => [...pending.values()].map((one) => one.ms),
    /** Fire every pending timer (one interval passing). */
    fire() {
      for (const [id, entry] of Array.from(pending)) {
        pending.delete(id)
        entry.fn()
      }
    },
  }
}

function harness(
  opts: { seats?: AhpSeat[]; generation?: string; send?: (method: string, params: unknown) => boolean } = {},
) {
  const clock = manualTimers()
  const connected = new Set([BOUND.seat, OTHER.seat, UNBOUND.seat])
  const working = new Set<string>()
  const linkUp = { value: true }
  const nowMs = { value: 1_796_320_000_000 }
  const sent: Array<{ method: string; params: SeatSample }> = []
  const infos: string[] = []
  const errors: string[] = []
  const seats = { value: opts.seats ?? [BOUND, OTHER, UNBOUND] }
  const roster: SeatRoster = {
    seats: () => seats.value,
    byMember: () => undefined,
    bySeat: () => undefined,
    wakeOf: (seat, up) => (up && connected.has(seat.seat) ? "awake" : "unwakable"),
    onChange: () => () => {},
  }
  const sampler = startSeatSampler({
    roster,
    workingSeats: () => working,
    linkUp: () => linkUp.value,
    send:
      opts.send ??
      ((method, params) => {
        sent.push({ method, params: params as SeatSample })
        return true
      }),
    log: { info: (line) => infos.push(line), error: (line) => errors.push(line) },
    timers: clock.timers,
    now: () => nowMs.value,
    generation: opts.generation ?? "tribe-test0001",
  })
  return { clock, connected, working, linkUp, nowMs, sent, infos, errors, sampler, seats }
}

describe("seat activity: the capability and the cadence", () => {
  it("declares seat-activity@1 in the host's capabilities", () => {
    const tables = createHostTables()
    registerSeatActivity(tables)
    expect(tables.capabilities()).toEqual([SEAT_ACTIVITY_CAPABILITY])
    expect(SEAT_ACTIVITY_CAPABILITY).toBe("seat-activity@1")
    expect(SEAT_SAMPLE_METHOD).toBe("x-hh/seatSample")
  })

  it("samples every 30 s, the first one interval after start, and stops when stopped", () => {
    const h = harness()
    expect(h.sent).toEqual([])
    expect(h.clock.delays()).toEqual([SEAT_SAMPLE_INTERVAL_MS])
    expect(SEAT_SAMPLE_INTERVAL_MS).toBe(30_000)
    h.clock.fire()
    expect(h.sent).toHaveLength(2)
    expect(h.clock.delays()).toEqual([SEAT_SAMPLE_INTERVAL_MS])
    h.nowMs.value += SEAT_SAMPLE_INTERVAL_MS
    h.clock.fire()
    expect(h.sent).toHaveLength(4)
    h.sampler.stop()
    expect(h.clock.delays()).toEqual([])
  })
})

describe("seat activity: what a sample says", () => {
  it("a seat holding an open Hightea turn is working; a connected seat holding none is idle", () => {
    const h = harness()
    h.working.add(BOUND.seat)
    h.clock.fire()
    expect(h.sent).toEqual([
      {
        method: SEAT_SAMPLE_METHOD,
        params: {
          agentMemberId: "mem_dev5",
          seat: "@dev/5",
          generation: "tribe-test0001",
          state: "working",
          sampleMs: 1_796_320_000_000,
        },
      },
      {
        method: SEAT_SAMPLE_METHOD,
        params: {
          agentMemberId: "mem_dev9",
          seat: "@dev/9",
          generation: "tribe-test0001",
          state: "idle",
          sampleMs: 1_796_320_000_000,
        },
      },
    ])
    for (const one of h.sent) expect(seatSampleRefusal(one.params)).toBeUndefined()
    // The turn ended: the next sample is idle, at a later time, under the same generation (stateless: no sequence).
    h.working.clear()
    h.nowMs.value += SEAT_SAMPLE_INTERVAL_MS
    h.clock.fire()
    expect(h.sent.slice(2).map((one) => [one.params.seat, one.params.state, one.params.sampleMs])).toEqual([
      ["@dev/5", "idle", 1_796_320_030_000],
      ["@dev/9", "idle", 1_796_320_030_000],
    ])
  })

  it("samples only seats with a Hightea member, and none with no live session or while the link is down", () => {
    const h = harness()
    h.clock.fire()
    expect(h.sent.map((one) => one.params.seat)).not.toContain(UNBOUND.seat)
    h.connected.delete(OTHER.seat)
    h.clock.fire()
    expect(h.sent.slice(2).map((one) => one.params.seat)).toEqual([BOUND.seat])
    h.linkUp.value = false
    h.clock.fire()
    expect(h.sent).toHaveLength(3)
    // The timer stays armed: the link coming back samples again.
    h.linkUp.value = true
    h.clock.fire()
    expect(h.sent).toHaveLength(4)
  })

  it("keeps each member's sampleMs strictly increasing when the clock does not move", () => {
    const h = harness({ seats: [BOUND] })
    h.clock.fire()
    h.clock.fire()
    expect(h.sent.map((one) => one.params.sampleMs)).toEqual([1_796_320_000_000, 1_796_320_000_001])
  })

  it("never sends a sample Hightea would refuse: it is said by name instead", () => {
    const h = harness({ generation: "" })
    h.clock.fire()
    expect(h.sent).toEqual([])
    expect(h.errors).toEqual([
      "ahp-host: AHP_SEAT_SAMPLE_REFUSED: @dev/5 (member mem_dev5): x-hh/seatSample names no generation; not sent",
      "ahp-host: AHP_SEAT_SAMPLE_REFUSED: @dev/9 (member mem_dev9): x-hh/seatSample names no generation; not sent",
    ])
  })

  it("a sample the link could not send is said once per tick at info, and a tick that throws is said and re-armed", () => {
    const failing = harness({ send: () => false })
    failing.clock.fire()
    expect(failing.infos).toEqual([
      "ahp-host: AHP_SEAT_SAMPLE_DROPPED: the link closed before 2 seat samples could be sent; the next tick samples again",
    ])
    const h = harness()
    h.seats.value = new Proxy([], {
      get() {
        throw new Error("the seat file vanished")
      },
    })
    h.clock.fire()
    expect(h.errors).toEqual(["ahp-host: AHP_SEAT_SAMPLE_FAILED: the seat sample tick threw: the seat file vanished"])
    expect(h.clock.delays()).toEqual([SEAT_SAMPLE_INTERVAL_MS])
  })
})

describe("seat activity: the refusal mirror", () => {
  it("passes exactly one sample, and names each way a frame is not one", () => {
    const ok = { agentMemberId: "m", seat: "s", generation: "g", state: "idle", sampleMs: 1 }
    expect(seatSampleRefusal(ok)).toBeUndefined()
    expect(seatSampleRefusal({ ...ok, issue: { sourceId: "src", recordAddress: "issue:src/1" } })).toBeUndefined()
    expect(seatSampleRefusal(null)).toBe("x-hh/seatSample carries no params object")
    expect(seatSampleRefusal({ ...ok, text: "hi", path: "/x" })).toBe(
      "x-hh/seatSample carries path, text, which a seat sample never has",
    )
    expect(seatSampleRefusal({ ...ok, seat: "" })).toBe("x-hh/seatSample names no seat")
    expect(seatSampleRefusal({ ...ok, state: "busy" })).toBe(
      "x-hh/seatSample state is not one of working, idle, failed",
    )
    expect(seatSampleRefusal({ ...ok, sampleMs: 1.5 })).toBe("x-hh/seatSample names no sampleMs")
    expect(seatSampleRefusal({ ...ok, issue: { sourceId: "src" } })).toBe(
      "x-hh/seatSample issue is not exactly sourceId and recordAddress",
    )
  })
})
