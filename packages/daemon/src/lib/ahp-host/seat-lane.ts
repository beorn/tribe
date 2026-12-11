/**
 * #44360 lane 2 wired into lane 1's plugin: the seat file's roster as the session host's `roster`, and the agents rows
 * (agent-wake@1, x-hh/agents/list, the retired x-ahpd name refused, agents-changed@1 dark until named) as one
 * `registrations` entry, on the same tables and the same link. The seat file sits beside the host secret:
 * `<ahp-host dir>/ahp-seats.json`.
 */
import type { TribeClientApi } from "../plugin-api.ts"
import { registerAgentsList } from "./agents-list.ts"
import type { HostRegistration } from "./index.ts"
import { type LoadedSeatRoster, loadSeatRoster } from "./seats.ts"

export interface SeatLaneOptions {
  /** The ahp-host folder (AhpHostPaths.dir); the seat file is `ahp-seats.json` in it. */
  readonly dir: string
  readonly log: { info(line: string): void; error(line: string): void }
  /** Set once the Gateway's agents-changed notice name is settled; until then the capability stays dark. */
  readonly agentsChangedMethod?: string
  readonly pollMs?: number
}

export interface SeatLane {
  readonly roster: (api: TribeClientApi) => LoadedSeatRoster
  readonly registrations: readonly HostRegistration[]
  /** The roster lane 1 started, for the daemon's health issue; undefined before start. */
  readonly current: () => LoadedSeatRoster | undefined
}

/** One roster per start: the session host and the agents read share it, so both name the same seats. */
export function seatLane(options: SeatLaneOptions): SeatLane {
  let roster: LoadedSeatRoster | undefined
  return {
    roster(api) {
      roster?.close()
      roster = loadSeatRoster({
        stateDir: options.dir,
        presence: () => api.getActiveSessions().map((session) => session.name),
        log: (event, detail) =>
          event === "seat-file-refused"
            ? options.log.error(`ahp-host: ${detail}`)
            : options.log.info(`ahp-host: ${detail}`),
        ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      })
      return roster
    },
    registrations: [
      (tables) => {
        // Lane 1 builds the roster before any registration runs; without one there is no seat to answer for.
        if (roster === undefined) {
          throw new Error("ahp-host: AHP_SEAT_UNKNOWN: the seat lane registered before its roster was built")
        }
        registerAgentsList(
          tables,
          roster,
          options.agentsChangedMethod === undefined ? {} : { agentsChangedMethod: options.agentsChangedMethod },
        )
      },
    ],
    current: () => roster,
  }
}
