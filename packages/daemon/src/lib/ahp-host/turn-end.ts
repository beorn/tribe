/**
 * #44360 S2 (@cto 60f93f52): the seat's one local call, `hightea.turn.end` on its existing Tribe connection.
 *
 * The seat names the delivery its wake carried, its reply text and done (or failed with no text). The daemon checks the
 * caller is the seat the delivery named, by the connection's own session name and never a claimed argument, posts the
 * reply under the turn's in-memory token, then sends turnComplete, or the error. The token never enters the call's
 * arguments or its result.
 *
 * The running ahp-host plugin publishes its session host here at start and withdraws it at stop; with none published,
 * the call refuses AHP_HOST_NOT_ACTIVE by name.
 */
import { HostRefusal } from "./contract.ts"
import type { SessionHost, TurnOutcome } from "./sessions.ts"

export type TurnEnder = Pick<SessionHost, "finishTurn">
/** The running host as the daemon sees it: the seat's turn end, and whether a wake ball is one of its open turns'. */
export type ActiveHost = Pick<SessionHost, "finishTurn" | "ownsBall">

let active: ActiveHost | undefined

/** The ahp-host plugin's start publishes its session host; its stop withdraws exactly that one. */
export function publishTurnEnder(host: ActiveHost): () => void {
  active = host
  return () => {
    if (active === host) active = undefined
  }
}

export function activeTurnEnder(): ActiveHost | undefined {
  return active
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
