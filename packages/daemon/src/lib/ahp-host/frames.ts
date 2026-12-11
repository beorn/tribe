/**
 * #44360: the frames the Tribe AHP host sends, as pure builders (no socket), so the contract test pins them.
 * Shapes follow Hightea's Gateway (gateway.ts initialize checks ~6001-6062) and its reference host plugin
 * (ahpd-ext-hi runtime.ts ~300-330 turn actions).
 */
import { HostRefusal } from "./contract.ts"

/** The only AHP version this host speaks; the Gateway closes 4004 on anything else. */
export const AHP_PROTOCOL_VERSION = "1.1.0"
/** AHP's error for a protocol version the host does not speak. */
export const UNSUPPORTED_PROTOCOL_VERSION = -32005

/** The answer to the Gateway's initialize. `_meta` is always present: the Gateway reads a missing one as unreported. */
export function initializeResult(opts: { name: string; version: string; capabilities: readonly string[]; hostName?: string }) {
  return {
    protocolVersion: AHP_PROTOCOL_VERSION,
    serverInfo: { name: opts.name, version: opts.version },
    _meta: { capabilities: [...opts.capabilities], ...(opts.hostName === undefined ? {} : { hostName: opts.hostName }) },
  }
}

export interface TurnIds { readonly chat: string; readonly turnId: string }

/** A seat said "done": the turn finished. No assistant text: the seat's own thread reply is the answer. */
export function turnCompleteAction(ids: TurnIds, durationMs: number) {
  return { channel: ids.chat, action: { type: "chat/turnComplete", turnId: ids.turnId, duration: durationMs } }
}

/** A seat said "failed", or the host could not wake it: the turn ends with a bounded code the Gateway reads. */
export function turnErrorAction(ids: TurnIds, durationMs: number, errorType: string, message: string) {
  return {
    channel: ids.chat,
    action: { type: "chat/error", turnId: ids.turnId, duration: durationMs, part: { kind: "error", error: { errorType, message } } },
  }
}

/** A pane seat cannot be interrupted from the host: a running-turn cancel is refused by name, never dropped. */
export function turnCancelledRefusal(turnId: string): HostRefusal {
  return new HostRefusal("TURN_CANCEL_UNSUPPORTED", `turn ${turnId} runs in a Tribe seat's own pane, which this host cannot interrupt`)
}
