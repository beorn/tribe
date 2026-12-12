/**
 * #44621 (#44360): seat activity, so Hightea's Agents page reads a Tribe seat as working or idle instead of Unknown.
 *
 * Hightea's protocol is hi-ahp-ext seat-turn.ts: a host that declares `seat-activity@1` in initialize sends
 * `x-hh/seatSample` notifications, one seat per sample, every SEAT_SAMPLE_INTERVAL_MS (30 s). A sample is a state
 * (working | idle | failed), a time and the seat's member, and nothing else: no prompt, path or content. The host is
 * stateless (ahpd-ext-hi turn-reporter.ts): no sequence; Hightea stitches the samples into turn rows (hicloud-cf-team
 * active-turns.ts seatSample).
 *
 * What Tribe reads as working: the seat holds an open Hightea turn in this host's session table (sessions.ts
 * workingSeats). It is the one signal Tribe holds for every seat: the lifecycle snapshots are opaque, publisher-owned
 * and published by no fleet seat, and a member's idle time counts its MCP calls (an inbox wait polls as often as work
 * does). Idle is a seat connected to Tribe that holds no open turn. A seat with no live session gets no sample at all,
 * so Hightea's missed-sample rule reads it "unknown since" its last sample: `failed` would close its row as an error,
 * which a seat that only disconnected is not.
 *
 * Only a seat with a Hightea member in this team (its binding, or the seat file's memberId) is sampled: a sample
 * names its member. Every sample is checked with the same rules as Hightea's seatSampleRefusal before it is sent; a
 * refused one is said by name and never sent. Nothing here throws into the daemon: a tick that fails is said by name and
 * the next tick still comes.
 */
import { randomUUID } from "node:crypto"
import type { AhpSeat, HostTables, SeatRoster } from "./contract.ts"
import type { LinkLog, LinkTimers } from "./link.ts"

/** hi-ahp-ext SEAT_ACTIVITY_CAPABILITY: declared in initialize, or the Gateway ignores every sample. */
export const SEAT_ACTIVITY_CAPABILITY = "seat-activity@1"
/** hi-ahp-ext SEAT_SAMPLE_METHOD: host → Gateway notification, one seat, one sample. */
export const SEAT_SAMPLE_METHOD = "x-hh/seatSample"
/** hi-ahp-ext SEAT_SAMPLE_INTERVAL_MS. */
export const SEAT_SAMPLE_INTERVAL_MS = 30_000
export const SEAT_SAMPLE_STATES = ["working", "idle", "failed"] as const
export type SeatSampleState = (typeof SEAT_SAMPLE_STATES)[number]

/** hi-ahp-ext SeatSample. */
export interface SeatSample {
  readonly agentMemberId: string
  readonly seat: string
  /** This host's launch id: a new one closes the row an earlier start left open. Opaque to Hightea. */
  readonly generation: string
  readonly state: SeatSampleState
  readonly sampleMs: number
  readonly issue?: { readonly sourceId: string; readonly recordAddress: string }
}

const KEYS = ["agentMemberId", "generation", "issue", "sampleMs", "seat", "state"]
const text = (value: unknown): value is string => typeof value === "string" && value !== ""

/**
 * Why a frame is not a seat sample, or undefined when it is exactly one: hi-ahp-ext seatSampleRefusal, rule for rule
 * and word for word (Tribe cannot depend on @hi/ahp-ext). tribe-ahp-contract.hightea.test.ts holds the two equal.
 */
export function seatSampleRefusal(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return `${SEAT_SAMPLE_METHOD} carries no params object`
  }
  const frame = params as Readonly<Record<string, unknown>>
  const extra = Object.keys(frame)
    .filter((key) => !KEYS.includes(key))
    .sort()
  if (extra.length > 0) return `${SEAT_SAMPLE_METHOD} carries ${extra.join(", ")}, which a seat sample never has`
  for (const key of ["agentMemberId", "seat", "generation"] as const) {
    if (!text(frame[key])) return `${SEAT_SAMPLE_METHOD} names no ${key}`
  }
  if (!SEAT_SAMPLE_STATES.includes(frame.state as SeatSampleState)) {
    return `${SEAT_SAMPLE_METHOD} state is not one of ${SEAT_SAMPLE_STATES.join(", ")}`
  }
  if (typeof frame.sampleMs !== "number" || !Number.isSafeInteger(frame.sampleMs) || frame.sampleMs <= 0) {
    return `${SEAT_SAMPLE_METHOD} names no sampleMs`
  }
  if (frame.issue !== undefined) {
    const issue = frame.issue as Readonly<Record<string, unknown>> | null
    if (
      typeof issue !== "object" ||
      issue === null ||
      Object.keys(issue).sort().join(",") !== "recordAddress,sourceId" ||
      !text(issue.sourceId) ||
      !text(issue.recordAddress)
    ) {
      return `${SEAT_SAMPLE_METHOD} issue is not exactly sourceId and recordAddress`
    }
  }
  return undefined
}

/** The seat activity row: the capability alone. The samples go out on the link (startSeatSampler). */
export function registerSeatActivity(tables: HostTables): void {
  tables.capability({ capability: SEAT_ACTIVITY_CAPABILITY, enabled: () => true })
}

/** This host start's launch id; every sample of one start carries it. */
export const newGeneration = (): string => `tribe-${randomUUID().slice(0, 8)}`

/**
 * One tick's samples, before the clock: each seat with a member that is connected now, working when it holds an open
 * Hightea turn. Pure.
 */
export function seatSampleStates(
  seats: readonly AhpSeat[],
  live: (seat: AhpSeat) => boolean,
  working: ReadonlySet<string>,
): Array<{ readonly seat: AhpSeat & { readonly memberId: string }; readonly state: "working" | "idle" }> {
  return seats.flatMap((seat) =>
    seat.memberId === undefined || !live(seat)
      ? []
      : [{ seat: { ...seat, memberId: seat.memberId }, state: working.has(seat.seat) ? "working" : "idle" }],
  )
}

export interface SeatSamplerOptions {
  readonly roster: SeatRoster
  /** Seat names that hold an open Hightea turn now (SessionHost.workingSeats). */
  readonly workingSeats: () => ReadonlySet<string>
  readonly linkUp: () => boolean
  /** Send one notification on the live link; false when it could not be sent. */
  readonly send: (method: string, params: unknown) => boolean
  readonly log: LinkLog
  readonly timers?: LinkTimers
  readonly now?: () => number
  readonly generation?: string
  readonly intervalMs?: number
}

export interface SeatSampler {
  /** Sample every seat now (the timer's own tick); returns the samples sent. */
  tick(): SeatSample[]
  stop(): void
}

const realTimers: LinkTimers = {
  set(fn, ms) {
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Sample every SEAT_SAMPLE_INTERVAL_MS while the link is up; the first tick one interval after start. */
export function startSeatSampler(options: SeatSamplerOptions): SeatSampler {
  const timers = options.timers ?? realTimers
  const now = options.now ?? Date.now
  const generation = options.generation ?? newGeneration()
  const intervalMs = options.intervalMs ?? SEAT_SAMPLE_INTERVAL_MS
  /** The workspace drops a sample no newer than the row's last; two ticks in one millisecond stay in order. */
  const lastSampleMs = new Map<string, number>()
  let stopped = false
  let timer: unknown

  const tick = (): SeatSample[] => {
    if (stopped || !options.linkUp()) return []
    const working = options.workingSeats()
    const sent: SeatSample[] = []
    let dropped = 0
    for (const { seat, state } of seatSampleStates(
      options.roster.seats(),
      (one) => options.roster.wakeOf(one, true) === "awake",
      working,
    )) {
      const sampleMs = Math.max(now(), (lastSampleMs.get(seat.memberId) ?? 0) + 1)
      const sample: SeatSample = { agentMemberId: seat.memberId, seat: seat.seat, generation, state, sampleMs }
      const refusal = seatSampleRefusal(sample)
      if (refusal !== undefined) {
        options.log.error(
          `ahp-host: AHP_SEAT_SAMPLE_REFUSED: ${seat.seat} (member ${seat.memberId}): ${refusal}; not sent`,
        )
        continue
      }
      lastSampleMs.set(seat.memberId, sampleMs)
      if (options.send(SEAT_SAMPLE_METHOD, sample)) sent.push(sample)
      else dropped++
    }
    if (dropped > 0) {
      options.log.info(
        `ahp-host: AHP_SEAT_SAMPLE_DROPPED: the link closed before ${String(dropped)} seat samples could be sent; the next tick samples again`,
      )
    }
    return sent
  }

  const arm = () => {
    if (stopped) return
    timer = timers.set(() => {
      timer = undefined
      try {
        tick()
      } catch (error) {
        options.log.error(`ahp-host: AHP_SEAT_SAMPLE_FAILED: the seat sample tick threw: ${describe(error)}`)
      }
      arm()
    }, intervalMs)
  }
  arm()
  return {
    tick,
    stop() {
      stopped = true
      if (timer !== undefined) timers.clear(timer)
      timer = undefined
    },
  }
}
