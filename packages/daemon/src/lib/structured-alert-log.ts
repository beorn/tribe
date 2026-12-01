/**
 * #31086 Q1 (@cto c6ae2324): emit compact single-line structured JSONL alert observations to `stdout` so Hab's
 * supervisor captures them into the unit's `stdio.log` (single writer, no direct `stdlog.log` appends) and declared
 * Hab log rules evaluate them across process-compose boundaries via `service`.
 */

import { HAB_SERVICE_NAME_ENV } from "tribe-wire/lib/hab-session-env"

export interface WireStructuredAlertEvent {
  readonly level: "info" | "warn" | "error"
  readonly name: string
  readonly msg: string
  readonly fields?: Readonly<Record<string, unknown>>
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date
}

export function formatWireAlertLogLine(event: WireStructuredAlertEvent): string {
  const env = event.env ?? process.env
  const service = env[HAB_SERVICE_NAME_ENV]?.trim() || "wire"
  return `${JSON.stringify({
    ...event.fields,
    time: (event.now ?? new Date()).toISOString(),
    level: event.level,
    name: event.name,
    msg: event.msg,
    service,
  })}\n`
}

export function emitWireAlertLog(
  event: WireStructuredAlertEvent,
  write: (line: string) => void = (line) => {
    process.stdout.write(line)
  },
): string {
  const line = formatWireAlertLogLine(event)
  write(line)
  return line
}
