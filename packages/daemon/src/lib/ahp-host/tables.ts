/** #44360: the host's two tables (capabilities and methods), one per connection, so later steps add rows, never a host. */
import { type CapabilityRow, type HostTables, type MethodHandler, type NotificationHandler } from "./contract.ts"

export interface HostTablesView extends HostTables {
  /** The capability strings to declare now, in registration order. */
  capabilities(): string[]
  handler(method: string): MethodHandler | undefined
  notificationHandler(method: string): NotificationHandler | undefined
}

export function createHostTables(): HostTablesView {
  const rows: CapabilityRow[] = []
  const methods = new Map<string, MethodHandler>()
  const notifications = new Map<string, NotificationHandler>()
  return {
    capability(row) {
      if (rows.some((one) => one.capability === row.capability)) {
        throw new Error(`ahp-host: capability ${row.capability} is registered twice`)
      }
      rows.push(row)
    },
    method(name, handler) {
      if (methods.has(name)) throw new Error(`ahp-host: method ${name} is registered twice`)
      methods.set(name, handler)
    },
    notification(name, handler) {
      if (notifications.has(name)) throw new Error(`ahp-host: notification ${name} is registered twice`)
      notifications.set(name, handler)
    },
    capabilities: () => rows.filter((row) => row.enabled()).map((row) => row.capability),
    handler: (method) => methods.get(method),
    notificationHandler: (method) => notifications.get(method),
  }
}
