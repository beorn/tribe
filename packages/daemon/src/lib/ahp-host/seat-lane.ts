/**
 * #44360 lane 2 wired into lane 1's plugin: the seat file's roster as the session host's `roster`, and the agents rows
 * (agent-wake@1, x-hh/agents/list, the retired x-ahpd name refused, agents-changed@1 dark until named) as one
 * `registrations` entry, on the same tables and the same link. The seat file sits beside the host secret:
 * `<ahp-host dir>/ahp-seats.json`.
 *
 * #40107: Hightea's agent bindings (bindings.ts) are read from `bindingsPath(<ahp-host dir>)` at each start, set by
 * the Gateway's agent-share operation (a second registration) and replaced whole by each initialize
 * (`reconcileBindings`, which the plugin hands its link). The roster takes each seat's member from them.
 *
 * #40107: `aliasMembers` is who the installation proof gives a signed local alias: each member a seat serves from the
 * seat file, never a member Hightea bound (a share). Hightea proves a share by its own share row, and an alias beside a
 * native share makes its reader see a binding whose localAgentId the share does not carry (computer-agent-access.ts
 * binding-disagrees), which reads the whole computer AGENT_IDENTITY_UNREAD. ahpd-ext-hi aliases its configured agents
 * alone, the same split.
 */
import type { TribeClientApi } from "../plugin-api.ts"
import { registerAgentsList } from "./agents-list.ts"
import {
  type BindingStore,
  dropUnlistedBindings,
  loadBindingStore,
  reconcileAgentBindings,
  registerAgentShare,
} from "./bindings.ts"
import type { HostRegistration } from "./index.ts"
import { type LoadedSeatRoster, loadSeatRoster } from "./seats.ts"

export interface SeatLaneOptions {
  /** The ahp-host folder (AhpHostPaths.dir); the seat file is `ahp-seats.json` in it. */
  readonly dir: string
  readonly log: { info(line: string): void; error(line: string): void }
  /** Declare agents-changed@1 and emit throttled roster change notices (default true; #44895). */
  readonly agentsChanged?: boolean
  readonly agentsChangedThrottleMs?: number
  readonly pollMs?: number
  /**
   * #44572 (@cto/hightea condition 4): this installation's alias for a member (frames.ts localAgentId with the one key),
   * so a share naming {localAgentId} resolves to one of this team's seats by exact match. Absent: every alias share is
   * LOCAL_AGENT_UNKNOWN.
   */
  readonly localAgentId?: (memberId: string) => string
}

export interface SeatLane {
  readonly roster: (api: TribeClientApi) => LoadedSeatRoster
  readonly registrations: readonly HostRegistration[]
  /** The roster lane 1 started, for the daemon's health issue; undefined before start. */
  readonly current: () => LoadedSeatRoster | undefined
  /** An initialize's agentBindings replace the store whole (the plugin's link calls it); refuses by name. */
  readonly reconcileBindings: (raw: unknown) => void
  /** #45350: this team's Hightea bindings store; undefined before the roster is built. */
  readonly bindings: BindingStore | undefined
  /** The members the proof aliases: seat-file members a seat serves now, minus every bound member; sorted, once each. */
  readonly aliasMembers: () => readonly string[]
  /** #44895: send throttled agents-changed notices on roster changes while the link is up. */
  readonly notifyChanges: (ctx: { notify(method: string, params: unknown): void; linkUp(): boolean }) => () => void
}

/** One roster per start: the session host and the agents read share it, so both name the same seats. */
export function seatLane(options: SeatLaneOptions): SeatLane {
  let roster: LoadedSeatRoster | undefined
  let bindings: BindingStore | undefined
  let agentsList: ReturnType<typeof registerAgentsList> | undefined
  let presence: () => readonly string[] = () => []
  /** pmr-1211-J LOW 1: the last initialize's set was kept whole while the seat file did not read. */
  let unfiltered = false
  const say = (level: "info" | "error", line: string) => options.log[level](line)
  /** This team's seats by alias, recomputed per read (no cache to go stale with the seat file). */
  const localAgents = (): ReadonlyMap<string, string> => {
    const alias = options.localAgentId
    const out = new Map<string, string>()
    if (alias === undefined || roster === undefined) return out
    for (const seat of roster.seats()) {
      if (seat.memberId !== undefined) out.set(alias(seat.memberId), seat.seat)
    }
    return out
  }
  const started = (): { store: BindingStore; roster: LoadedSeatRoster } => {
    // Lane 1 builds the roster before any registration runs or the link dials; without one there is no seat.
    if (roster === undefined || bindings === undefined) {
      throw new Error("ahp-host: AHP_SEAT_UNKNOWN: the seat lane was used before its roster was built")
    }
    return { store: bindings, roster }
  }
  return {
    roster(api) {
      roster?.close()
      presence = () => api.getActiveSessions().map((session) => session.name)
      bindings = loadBindingStore({ stateDir: options.dir, log: say })
      roster = loadSeatRoster({
        bindings,
        stateDir: options.dir,
        presence,
        log: (event, detail) =>
          event === "seat-file-read"
            ? options.log.info(`ahp-host: ${detail}`)
            : options.log.error(`ahp-host: ${detail}`),
        ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      })
      unfiltered = false
      const seats = roster
      const store = bindings
      seats.onChange(() => {
        if (!unfiltered || seats.reading().state !== "ok") return
        unfiltered = false
        dropUnlistedBindings({ store, roster: seats, presence, log: say })
      })
      return roster
    },
    registrations: [
      (tables) => {
        // Lane 1 builds the roster before any registration runs; without one there is no seat to answer for.
        if (roster === undefined) {
          throw new Error("ahp-host: AHP_SEAT_UNKNOWN: the seat lane registered before its roster was built")
        }
        agentsList = registerAgentsList(tables, roster, {
          ...(options.agentsChanged === undefined ? {} : { agentsChanged: options.agentsChanged }),
          ...(options.agentsChangedThrottleMs === undefined ? {} : { throttleMs: options.agentsChangedThrottleMs }),
        })
      },
      (tables) => registerAgentShare(tables, () => ({ ...started(), presence, log: say, localAgents })),
    ],
    current: () => roster,
    get bindings() {
      return bindings
    },
    reconcileBindings: (raw) => {
      unfiltered = reconcileAgentBindings(raw, { ...started(), presence, log: say }).unfiltered
    },
    aliasMembers: () => {
      const { store, roster: seats } = started()
      const shared = new Set(store.all().map((binding) => binding.memberId))
      const served = seats.seats().flatMap((seat) => (seat.memberId === undefined ? [] : [seat.memberId]))
      return [...new Set(served.filter((memberId) => !shared.has(memberId)))].sort()
    },
    notifyChanges: (ctx) => agentsList?.notifyChanges(ctx) ?? (() => {}),
  }
}
