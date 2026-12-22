/**
 * #44360 tribe-ahp, lane 2: what this host answers to the Gateway's agents read, and its notice when that answer moves.
 *
 * The answer has the shape Hightea's own host plug-in gives (ahpd-ext-hi listHostAgents): `rows` with one native record
 * per seat, `inventoryCoverage: "all"`, and `configuredAgents` binding each seat's member id to that record. The Gateway
 * refuses a complete answer whose declared member has no native record, so every seat with a member gets both.
 *
 * #40107: a seat with no member yet (never shared) is a native row alone, `{id, name}`, so its owner sees it in "Your
 * agents" and can share it. An entry without a memberId would refuse the whole answer (hi-ahp-ext agent-records.ts),
 * so it gets none. The row's name is the seat's display label, or the seat name.
 *
 * `wake` is sent only when the read asks for it (`reads: ["wake"]`, agent-wake@1), so an older Gateway never sees it.
 */
import { HostRefusal, type AhpSeat, type HostTables, type SeatRoster, type SeatWake } from "./contract.ts"
import type { SeatReading } from "./seats.ts"

export const AGENTS_LIST_METHOD = "x-hh/agents/list"
/** The ahpd method name Hightea maps to the one above; this host answers only the Hightea name. */
export const RETIRED_AGENTS_LIST_METHOD = "x-ahpd/agents/list"
export const AGENT_WAKE_CAPABILITY = "agent-wake@1"
export const AGENTS_CHANGED_CAPABILITY = "agents-changed@1"
/** Hightea's agents channel and data-free change action (#44363 / #44895, hi-ahp-ext host-requests.ts). */
export const AGENTS_CHANNEL = "x-ahpd-agents://"
export const AGENTS_CHANGED_ACTION = "x-ahpd-agents/changed"
export const AGENTS_CHANGED_METHOD = "action"
/** Minimum interval between emitted agents-changed notices, matching Gateway's 1/s throttle. */
export const AGENTS_CHANGED_THROTTLE_MS = 1000
/** The reads this host knows (hi-ahp-ext AGENT_READS). */
const KNOWN_READS = ["wake"] as const

export interface AgentsListResult {
  readonly rows: readonly AgentRecordRow[]
  readonly inventoryCoverage: "all"
  readonly configuredAgents: {
    readonly kind: "ok"
    readonly entries: readonly { readonly memberId: string; readonly nativeAgentId: string; readonly wake?: SeatWake }[]
  }
}

/**
 * #45361: the Gateway's host tab validates every row as an agent record (AgentRecordRowSchema, hi-ahp-ext
 * agent-records.ts) and reads a missing `revision` as an ahpd that predates PR 6, refusing the whole list with
 * HOST_ANSWER_INVALID. A seat this host does not count versions for reports revision 0, and `operations` stays empty:
 * the Gateway's own edit verbs answer for the records it can write, and these are not they.
 */
export interface AgentRecordRow {
  readonly id: string
  readonly name: string
  readonly revision: number
  readonly state: string
  readonly operations: readonly string[]
}

/** The answer to one agents read. Pure: the seats and each seat's wake are given. */
export function agentsListResult(
  seats: readonly AhpSeat[],
  options: { readonly reads: readonly string[]; readonly wakeOf: (seat: AhpSeat) => SeatWake },
): AgentsListResult {
  const askedWake = options.reads.includes("wake")
  const sorted = [...seats].sort((left, right) =>
    left.nativeAgentId < right.nativeAgentId ? -1 : left.nativeAgentId > right.nativeAgentId ? 1 : 0,
  )
  return {
    rows: sorted.map((seat) => ({
      id: seat.nativeAgentId,
      name: seat.name ?? seat.seat,
      revision: 0,
      state: "ready",
      operations: [],
    })),
    inventoryCoverage: "all",
    configuredAgents: {
      kind: "ok",
      entries: sorted.flatMap((seat) =>
        seat.memberId === undefined
          ? []
          : [
              {
                memberId: seat.memberId,
                nativeAgentId: seat.nativeAgentId,
                ...(askedWake ? { wake: options.wakeOf(seat) } : {}),
              },
            ],
      ),
    },
  }
}

/** The reads an agents read asks for. Any other key, or a read this host does not know, is refused by name. */
export function agentsListReads(params: unknown): readonly string[] {
  if (params === undefined || params === null) return []
  if (typeof params !== "object" || Array.isArray(params)) {
    throw new HostRefusal("INVALID_PARAMS", `${AGENTS_LIST_METHOD} takes an object of params`)
  }
  const keys = Object.keys(params)
  const extra = keys.filter((key) => key !== "reads")
  if (extra.length > 0) {
    throw new HostRefusal("INVALID_PARAMS", `${AGENTS_LIST_METHOD} takes only reads; unknown: ${extra.join(", ")}`)
  }
  const reads = (params as { reads?: unknown }).reads
  if (reads === undefined) return []
  const names: unknown[] = Array.isArray(reads) ? reads : []
  const strings = names.filter((read): read is string => typeof read === "string")
  if (!Array.isArray(reads) || strings.length !== names.length) {
    throw new HostRefusal("INVALID_PARAMS", `${AGENTS_LIST_METHOD} reads must be an array of names`)
  }
  const unknown = strings.filter((read) => !(KNOWN_READS as readonly string[]).includes(read))
  if (unknown.length > 0) {
    throw new HostRefusal("UNKNOWN_READ", `${AGENTS_LIST_METHOD}: this host cannot read ${unknown.join(", ")}`)
  }
  return strings
}

/**
 * The agents-changed@1 notice (#44363 / #44895, @cto/hightea fc956a68): an AHP `action` frame on `x-ahpd-agents://`
 * carrying no agent data, only `type: "x-ahpd-agents/changed"` and optional monotonic `seq`.
 */
export function agentsChangedNotification(seq?: number): {
  readonly method: typeof AGENTS_CHANGED_METHOD
  readonly params: {
    readonly channel: typeof AGENTS_CHANNEL
    readonly action: { readonly type: typeof AGENTS_CHANGED_ACTION; readonly seq?: number }
  }
} {
  return {
    method: AGENTS_CHANGED_METHOD,
    params: {
      channel: AGENTS_CHANNEL,
      action: {
        type: AGENTS_CHANGED_ACTION,
        ...(seq === undefined ? {} : { seq }),
      },
    },
  }
}

export interface AgentsListTimers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export interface AgentsListRegistration {
  /** Declare agents-changed@1 and emit throttled notices on roster changes while linked (default true; #44895). */
  readonly agentsChanged?: boolean
  /** Minimum interval between emitted notices (default 1000 ms). */
  readonly throttleMs?: number
  readonly timers?: AgentsListTimers
  readonly now?: () => number
}

const defaultTimers: AgentsListTimers = {
  set(fn, ms) {
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * Lane 2's rows in lane 1's tables: agent-wake@1, the agents read, the retired ahpd name refused by name, and the
 * agents-changed@1 capability (#44895). Returns the wiring lane 1 calls per connection: it emits throttled notices
 * on roster changes while the link is up, and returns the unsubscribe (which clears any pending trailing timer).
 */
export function registerAgentsList(
  tables: HostTables,
  roster: SeatRoster & { reading?(): SeatReading },
  registration: AgentsListRegistration = {},
): {
  readonly notifyChanges: (ctx: { notify(method: string, params: unknown): void; linkUp(): boolean }) => () => void
} {
  const enabled = registration.agentsChanged !== false
  const throttleMs = registration.throttleMs ?? AGENTS_CHANGED_THROTTLE_MS
  const timers = registration.timers ?? defaultTimers
  const now = registration.now ?? (() => Date.now())
  let seq = 0
  let lastSentAt = -Infinity
  let trailing: unknown
  const clearTrailing = () => {
    if (trailing !== undefined) {
      timers.clear(trailing)
      trailing = undefined
    }
  }
  tables.capability({ capability: AGENT_WAKE_CAPABILITY, enabled: () => true })
  tables.capability({ capability: AGENTS_CHANGED_CAPABILITY, enabled: () => enabled })
  tables.method(AGENTS_LIST_METHOD, (params, ctx) => {
    const reads = agentsListReads(params)
    // F1: a seat file that never read well in this run is refused by name, never answered as "no seats".
    const reading = roster.reading?.()
    if (reading?.state === "unreadable" && !reading.keptLast) {
      throw new HostRefusal("AHP_SEATS_UNREADABLE", reading.detail)
    }
    const linkUp = ctx.linkUp()
    return agentsListResult(roster.seats(), { reads, wakeOf: (seat) => roster.wakeOf(seat, linkUp) })
  })
  tables.method(RETIRED_AGENTS_LIST_METHOD, () => {
    throw new HostRefusal(
      "METHOD_RETIRED",
      `${RETIRED_AGENTS_LIST_METHOD} is ahpd's name; this host answers ${AGENTS_LIST_METHOD}`,
    )
  })
  return {
    notifyChanges(ctx) {
      if (!enabled) return () => {}
      const emit = () => {
        if (!ctx.linkUp()) return
        lastSentAt = now()
        const notice = agentsChangedNotification(seq++)
        ctx.notify(notice.method, notice.params)
      }
      const unsub = roster.onChange(() => {
        if (!ctx.linkUp()) return
        const elapsed = now() - lastSentAt
        if (elapsed >= throttleMs) {
          clearTrailing()
          emit()
          return
        }
        if (trailing === undefined) {
          trailing = timers.set(
            () => {
              trailing = undefined
              emit()
            },
            Math.max(0, throttleMs - elapsed),
          )
        }
      })
      return () => {
        clearTrailing()
        unsub()
      }
    },
  }
}
