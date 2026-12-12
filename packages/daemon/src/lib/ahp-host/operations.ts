/**
 * #44572: `x-ahpd/invokeOperation` dispatched by operationId, so each operation registers beside the others (agent-share
 * today, S3's pair next) and the one method row is registered once per link's tables. A frame on another channel, or
 * naming an operation nobody registered, is refused OPERATION_NOT_ALLOWLISTED naming what this host serves, as ahpd-ext-hi
 * refuses an operation it cannot serve.
 */
import { type HostContext, HostRefusal, type HostTables } from "./contract.ts"

/** hi-ahp-ext COMPUTER_PAIRING_CHANNEL and the method that carries every computer operation. */
export const COMPUTER_PAIRING_CHANNEL = "x-hh-pairing://"
export const INVOKE_OPERATION_METHOD = "x-ahpd/invokeOperation"

/** One operation: given the frame's whole params (channel, operationId, input), as its own reader expects them. */
export type OperationHandler = (params: unknown, ctx: HostContext) => Promise<unknown> | unknown

const routers = new WeakMap<HostTables, Map<string, OperationHandler>>()

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Register `operationId` on these tables; the first registration also registers the method row. Twice throws. */
export function registerOperation(tables: HostTables, operationId: string, handler: OperationHandler): void {
  let operations = routers.get(tables)
  if (operations === undefined) {
    const served = new Map<string, OperationHandler>()
    operations = served
    routers.set(tables, served)
    tables.method(INVOKE_OPERATION_METHOD, (params, ctx) => {
      const named = isRecord(params) && params.channel === COMPUTER_PAIRING_CHANNEL ? params.operationId : undefined
      const run = typeof named === "string" ? served.get(named) : undefined
      if (run === undefined) {
        throw new HostRefusal(
          "OPERATION_NOT_ALLOWLISTED",
          `this Tribe host serves only ${[...served.keys()].join(", ") || "no operation"} on ${COMPUTER_PAIRING_CHANNEL}`,
        )
      }
      return run(params, ctx)
    })
  }
  if (operations.has(operationId)) throw new Error(`ahp-host: operation ${operationId} is registered twice`)
  operations.set(operationId, handler)
}
