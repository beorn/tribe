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
export function initializeResult(opts: {
  name: string
  version: string
  capabilities: readonly string[]
  hostName?: string
}) {
  return {
    protocolVersion: AHP_PROTOCOL_VERSION,
    serverInfo: { name: opts.name, version: opts.version },
    _meta: {
      capabilities: [...opts.capabilities],
      ...(opts.hostName === undefined ? {} : { hostName: opts.hostName }),
    },
  }
}

/** AHP's error answer to an initialize that offers no version this host speaks (ahpd-ext-hi runtime.ts initialize). */
export function unsupportedProtocolVersionError() {
  return {
    code: UNSUPPORTED_PROTOCOL_VERSION,
    message: "UnsupportedProtocolVersion",
    data: { supportedVersions: [AHP_PROTOCOL_VERSION] },
  }
}

/**
 * The Gateway's keepalive pair (hi-ahp-ext host-socket-ping.ts). The edge answers this exact text byte for byte; any
 * other ping text gets no answer, so these are copied, never rebuilt from parts.
 */
export const HOST_PING = JSON.stringify({
  jsonrpc: "2.0",
  id: "ping",
  method: "ping",
  params: { channel: "ahp-root://" },
})
export const HOST_PONG = JSON.stringify({ jsonrpc: "2.0", id: "ping", result: null })

/** JSON-RPC's method-not-found, naming the method the Gateway asked for. */
export function methodNotFoundError(method: string) {
  return { code: -32601, message: `Method not found: ${method}`, data: { code: "METHOD_NOT_FOUND", method } }
}

/**
 * A handler's named refusal. The message is the code, as ahpd-ext-hi answers its own refusals (`-32000`, message = code),
 * so the Gateway's hostRequestOutcome reads it as `refused`; the handler's sentence rides in `data.detail`.
 */
export function refusalError(refusal: HostRefusal) {
  if (refusal.rpcCode !== undefined)
    return { code: refusal.rpcCode, message: refusal.message, data: { code: refusal.code } }
  return { code: -32000, message: refusal.code, data: { detail: refusal.message } }
}

/**
 * AHP's NotFound for a resource this host does not serve. The Gateway's servicesRefusal reads -32001 naming an
 * hh-services:// URI as a standing refusal, so its backup pull is not retried every quarter hour.
 */
export const AHP_NOT_FOUND = -32001
export function resourceNotServed(uri: string): HostRefusal {
  return new HostRefusal(
    "RESOURCE_UNSUPPORTED",
    `Resource not found: ${uri} (a Tribe host serves no resources)`,
    AHP_NOT_FOUND,
  )
}

/** listSessions on the root channel: a Tribe host keeps no AHP sessions of its own yet (ahpd answers `{items}`). */
export function emptySessionList() {
  return { items: [] as unknown[] }
}

/** A handler that threw something other than a HostRefusal: a bounded code, never the exception text. */
export const HOST_INTERNAL_ERROR = "HOST_INTERNAL_ERROR"
export function internalError() {
  return { code: -32603, message: HOST_INTERNAL_ERROR }
}

/** A request that arrived before this connection's initialize was answered (AHP: initialize comes first). */
export const HOST_NOT_INITIALIZED = "HOST_NOT_INITIALIZED"
export function notInitializedError() {
  return { code: -32000, message: HOST_NOT_INITIALIZED }
}

export interface TurnIds {
  readonly chat: string
  readonly turnId: string
}

/** A seat said "done": the turn finished. No assistant text: the seat's own thread reply is the answer. */
export function turnCompleteAction(ids: TurnIds, durationMs: number) {
  return { channel: ids.chat, action: { type: "chat/turnComplete", turnId: ids.turnId, duration: durationMs } }
}

/** A seat said "failed", or the host could not wake it: the turn ends with a bounded code the Gateway reads. */
export function turnErrorAction(ids: TurnIds, durationMs: number, errorType: string, message: string) {
  return {
    channel: ids.chat,
    action: {
      type: "chat/error",
      turnId: ids.turnId,
      duration: durationMs,
      part: { kind: "error", error: { errorType, message } },
    },
  }
}

/** A pane seat cannot be interrupted from the host: a running-turn cancel is refused by name, never dropped. */
export function turnCancelledRefusal(turnId: string): HostRefusal {
  return new HostRefusal(
    "TURN_CANCEL_UNSUPPORTED",
    `turn ${turnId} runs in a Tribe seat's own pane, which this host cannot interrupt`,
  )
}
