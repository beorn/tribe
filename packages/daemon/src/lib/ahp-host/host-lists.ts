/**
 * #44621 (#44360): the Gateway's relayed list asks (hi-ahp-ext host-lists.ts), answered as Hightea's own host answers a
 * team it shares no list with (ahpd-ext-hi host-lists.ts). A Tribe host shares no lists.
 *
 * While someone views Lists, the Gateway asks every host of the team for its catalogue (`x-hh-lists/relayCatalogue`,
 * about every 20 s) and reads a refusal as "this host is unavailable" (gateway.ts #hostCatalogue). So the catalogue is
 * answered `{ lists: [] }`, as ahpd-ext-hi answers a team with no share, and says nothing in the log.
 *
 * A row read (`x-hh-lists/relayContent`) or a subscribe (`x-hh-lists/relaySubscribe`) names a list, which this host
 * does not share with the team: refused -32009 NOT_A_MEMBER with Hightea's own words (admitHostList), as ahpd-ext-hi
 * refuses an unshared list. The Gateway sends `x-hh-lists/relayUnsubscribe` as a notification for a channel it held; a
 * Tribe host holds none, so it is taken quietly instead of said as an unknown method.
 *
 * Every relayed request's id starts HOST_LIST_RELAY_ID_PREFIX (gateway.ts #askHostList), which is how the Gateway tells
 * its answer from every other on the socket; one without it is refused REQUEST_INVALID by name (ahpd-ext-hi drops it).
 */
import { type HostContext, HostRefusal, type HostTables } from "./contract.ts"

export const HOST_LIST_RELAY_CATALOGUE = "x-hh-lists/relayCatalogue"
export const HOST_LIST_RELAY_CONTENT = "x-hh-lists/relayContent"
export const HOST_LIST_RELAY_SUBSCRIBE = "x-hh-lists/relaySubscribe"
export const HOST_LIST_RELAY_UNSUBSCRIBE = "x-hh-lists/relayUnsubscribe"
export const HOST_LIST_RELAY_ID_PREFIX = "host-list:"

/** ahpd-ext-hi host-lists.ts ERROR: the JSON-RPC codes its refusals carry. */
export const LIST_ERROR = { invalidParams: -32602, permissionDenied: -32009 } as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** hi-ahp-ext hostListPrincipal: the member the Gateway built the relay frame for, or undefined. */
function principalOf(params: unknown): string | undefined {
  const principal = isRecord(params) ? params.principal : undefined
  const memberId = isRecord(principal) ? principal.memberId : undefined
  return typeof memberId === "string" && memberId !== "" ? memberId : undefined
}

function relayed(method: string, ctx: HostContext): void {
  const id = ctx.requestId
  if (typeof id !== "string" || !id.startsWith(HOST_LIST_RELAY_ID_PREFIX)) {
    throw new HostRefusal(
      "REQUEST_INVALID",
      `${method} came with id ${JSON.stringify(id ?? null)}, not a relay id (${HOST_LIST_RELAY_ID_PREFIX}…)`,
      LIST_ERROR.invalidParams,
    )
  }
}

/** The refusal for a list this host does not share: hi-ahp-ext admitHostList's words, ahpd-ext-hi's code. */
export function unsharedListRefusal(params: unknown, workspaceId: string, shape: string): HostRefusal {
  const list = isRecord(params) ? params.list : undefined
  if (typeof list !== "string" || list === "") {
    return new HostRefusal("REQUEST_INVALID", shape, LIST_ERROR.invalidParams)
  }
  if (principalOf(params) === undefined) {
    return new HostRefusal(
      "NOT_A_MEMBER",
      `the relayed subscribe names no member, so list ${list} is read for nobody`,
      LIST_ERROR.permissionDenied,
    )
  }
  return new HostRefusal(
    "NOT_A_MEMBER",
    `list ${list} is not shared with team ${workspaceId}`,
    LIST_ERROR.permissionDenied,
  )
}

/** The relayed list rows: an empty catalogue, and the named refusals for a list this host does not share. */
export function registerHostLists(tables: HostTables, workspaceId: string): void {
  tables.method(HOST_LIST_RELAY_CATALOGUE, (params, ctx) => {
    relayed(HOST_LIST_RELAY_CATALOGUE, ctx)
    if (principalOf(params) === undefined) {
      throw new HostRefusal(
        "NOT_A_MEMBER",
        "the relayed catalogue names no member, so it lists nothing",
        LIST_ERROR.permissionDenied,
      )
    }
    return { lists: [] }
  })
  tables.method(HOST_LIST_RELAY_CONTENT, (params, ctx) => {
    relayed(HOST_LIST_RELAY_CONTENT, ctx)
    throw unsharedListRefusal(params, workspaceId, "a relayed content read names its channel, list and row key")
  })
  tables.method(HOST_LIST_RELAY_SUBSCRIBE, (params, ctx) => {
    relayed(HOST_LIST_RELAY_SUBSCRIBE, ctx)
    throw unsharedListRefusal(params, workspaceId, "a relayed subscribe names its channel, list and query")
  })
  // A channel this host never held: nothing to let go of.
  tables.notification(HOST_LIST_RELAY_UNSUBSCRIBE, () => {})
}
