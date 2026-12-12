/**
 * #44360 S2 (@cto 60f93f52): the seat's one local call, `hightea.turn.end` on its existing Tribe connection.
 *
 * The seat names the delivery its wake carried, its reply text and done (or failed with no text). The daemon checks the
 * caller is the seat the delivery named, by the connection's own session name and never a claimed argument, posts the
 * reply under the turn's in-memory token, then sends turnComplete, or the error. The token never enters the call's
 * arguments or its result.
 *
 * The running ahp-host plugin publishes each team's session host here when that team starts and withdraws it when the
 * team stops; with none published, the call refuses AHP_HOST_NOT_ACTIVE by name.
 *
 * #44572: one Tribe serves several teams, one session host each. A turn end goes to the one host that holds its
 * delivery, by deliveryId alone (never a default team): a delivery no host holds is AHP_TURN_UNKNOWN, and one two hosts
 * hold is AHP_TURN_AMBIGUOUS. That host posts through its own team's reply poster and ends the turn on its own link.
 */
import { HostRefusal } from "./contract.ts"
import type { SessionHost, TurnOutcome } from "./sessions.ts"

export type TurnEnder = Pick<SessionHost, "finishTurn">
/** One team's running host as the daemon sees it: its turn end, its wake balls, and which deliveries it holds. */
export type ActiveHost = Pick<SessionHost, "finishTurn" | "ownsBall" | "holds">

/** Every team's published host, in the order they started. */
const active: ActiveHost[] = []

/** A team's start publishes its session host; its stop withdraws exactly that one. */
export function publishTurnEnder(host: ActiveHost): () => void {
  active.push(host)
  return () => {
    const at = active.indexOf(host)
    if (at >= 0) active.splice(at, 1)
  }
}

/** The hosts that hold `deliveryId`: those running its turn, else those that ended it. */
function holders(hosts: readonly ActiveHost[], deliveryId: string): readonly ActiveHost[] {
  const open = hosts.filter((host) => host.holds(deliveryId) === "open")
  return open.length > 0 ? open : hosts.filter((host) => host.holds(deliveryId) === "ended")
}

/**
 * Every published host as one: finishTurn routed by deliveryId (see the module note), ownsBall asked of every host.
 * Undefined while no team's host runs.
 */
export function activeTurnEnder(): ActiveHost | undefined {
  if (active.length === 0) return undefined
  const hosts = [...active]
  return {
    finishTurn(request, outcome) {
      const found = holders(hosts, request.deliveryId)
      if (found.length > 1) {
        return Promise.reject(
          new HostRefusal(
            "AHP_TURN_AMBIGUOUS",
            `delivery ${request.deliveryId} is held by ${String(found.length)} teams' hosts on this Tribe; it is ended on none`,
          ),
        )
      }
      // One team: its own host names an unknown delivery as it always has.
      const host = found[0] ?? (hosts.length === 1 ? hosts[0] : undefined)
      if (host === undefined) {
        return Promise.reject(
          new HostRefusal(
            "AHP_TURN_UNKNOWN",
            `no open turn for delivery ${request.deliveryId} on any of this Tribe's ${String(hosts.length)} teams (never started, or forgotten when that team's Gateway link dropped)`,
          ),
        )
      }
      return host.finishTurn(request, outcome)
    },
    ownsBall: (ballId) => hosts.some((host) => host.ownsBall(ballId)),
    holds: (deliveryId) => {
      const found = holders(hosts, deliveryId)
      return found[0]?.holds(deliveryId)
    },
  }
}

/** The tool's whole answer: how the turn ended, whether a reply was posted, and a code when it was not complete. */
export type TurnEndAnswer =
  | { readonly ended: "complete" | "error"; readonly posted: boolean; readonly code?: string }
  | { readonly error: string; readonly code: string }

const refused = (code: string, message: string): TurnEndAnswer => ({ error: `${code}: ${message}`, code })

/**
 * `caller` is the connection's authenticated session name, or null when the connection has joined as no seat.
 * `args` is the tool's input, read for deliveryId, outcome and text only.
 */
export async function endHighteaTurn(
  caller: string | null,
  args: Readonly<Record<string, unknown>>,
  host: TurnEnder | undefined = activeTurnEnder(),
): Promise<TurnEndAnswer> {
  const deliveryId = args.deliveryId
  const outcome = args.outcome
  const text = args.text
  if (typeof deliveryId !== "string" || deliveryId.trim() === "") {
    return refused("AHP_TURN_END_INVALID", "deliveryId must be the delivery id your wake named")
  }
  if (outcome !== "done" && outcome !== "failed") {
    return refused("AHP_TURN_END_INVALID", `outcome must be done or failed, not ${JSON.stringify(outcome)}`)
  }
  if (text !== undefined && typeof text !== "string") {
    return refused("AHP_TURN_END_INVALID", "text must be a string: your reply")
  }
  if (caller === null) {
    return refused("AHP_CALLER_NOT_JOINED", "this connection has joined Tribe as no seat; join, then end the turn")
  }
  if (host === undefined) {
    return refused(
      "AHP_HOST_NOT_ACTIVE",
      "this Tribe daemon runs no AHP host (not joined to Hightea, or the ahp-host plugin is not loaded)",
    )
  }
  try {
    const result = await host.finishTurn(
      { caller, deliveryId, ...(text === undefined ? {} : { replyText: text }) },
      outcome as TurnOutcome,
    )
    return "code" in result
      ? { ended: result.ended, posted: result.posted, code: result.code }
      : { ended: result.ended, posted: result.posted }
  } catch (error) {
    if (error instanceof HostRefusal) return refused(error.code, error.message)
    throw error
  }
}
