/**
 * #31086 Q1 (@cto c6ae2324, 58deaf4e): the ONE canonical structured JSONL alert observation formatter and edge-only
 * emitter shared across `tribe`, `ag`, and root `tools/`.
 *
 * Output is captured by Hab's supervisor into `<sessionDir>/stdio.log` (`o` or `e` channel) and evaluated by declared
 * Hab log rules. Reserved `decodeStructuredLogRow` keys are written last so caller `extra` fields cannot override them;
 * `level` defaults from `state` (`error` for firing, `info` for resolved); `service` defaults to `HAB_SERVICE_NAME`
 * when set and otherwise `input.emitter`.
 */

import { HAB_SERVICE_NAME_ENV } from "./hab-session-env.ts"

export interface AlertObservationInput {
  readonly emitter: string
  readonly subject: string
  readonly condition: string
  readonly state: "firing" | "resolved"
  readonly owner?: string
  readonly summary?: string
  readonly level?: "info" | "warn" | "error"
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date
  readonly extra?: Readonly<Record<string, unknown>>
}

export function alertObservationKey(input: Pick<AlertObservationInput, "emitter" | "subject" | "condition">): string {
  return `${input.emitter}\u0000${input.subject}\u0000${input.condition}`
}

export function formatAlertObservationLine(input: AlertObservationInput): string {
  const env = input.env ?? process.env
  const service = env[HAB_SERVICE_NAME_ENV]?.trim() || input.emitter
  const level = input.level ?? (input.state === "resolved" ? "info" : "error")
  return `${JSON.stringify({
    ...input.extra,
    time: (input.now ?? new Date()).toISOString(),
    level,
    name: `alert:${input.emitter}`,
    msg: `${input.condition}:${input.state}`,
    service,
    emitter: input.emitter,
    subject: input.subject,
    condition: input.condition,
    state: input.state,
    ...(input.owner === undefined ? {} : { owner: input.owner }),
    ...(input.summary === undefined ? {} : { summary: input.summary }),
  })}\n`
}

export interface EdgeAlertObservationEmitter {
  /**
   * Emit one observation ONLY on state transition:
   * - absent -> "firing" (first raise)
   * - "firing" -> "resolved" (resolve)
   * - "resolved" -> "firing" (re-raise)
   * - absent -> "resolved" (clearing a prior process's open condition; emitted once, repeat clears suppressed)
   * Repeats of the same state emit nothing and return `null` (@cto 58deaf4e item 2).
   */
  emit(input: AlertObservationInput): string | null
  /** Record a known prior state (e.g. seeded from open incidents on startup) without emitting a line. */
  seed(key: Pick<AlertObservationInput, "emitter" | "subject" | "condition">, state: "firing" | "resolved"): void
  reset(): void
}

export function createEdgeAlertEmitter(
  write: (line: string) => void = (line) => {
    process.stdout.write(line)
  },
): EdgeAlertObservationEmitter {
  const states = new Map<string, "firing" | "resolved">()
  return {
    emit(input) {
      const key = alertObservationKey(input)
      const prior = states.get(key)
      if (prior === input.state) return null
      const line = formatAlertObservationLine(input)
      write(line)
      states.set(key, input.state)
      return line
    },
    seed(key, state) {
      states.set(alertObservationKey(key), state)
    },
    reset() {
      states.clear()
    },
  }
}
