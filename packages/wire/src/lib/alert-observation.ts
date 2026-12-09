/**
 * #31086 Q1 (@cto c6ae2324, 58deaf4e): the ONE canonical structured JSONL alert observation formatter and edge-only
 * emitter shared across `tribe`, `ag`, and root `tools/`.
 *
 * Output is captured by Hab's supervisor into `<sessionDir>/stdio.log` (`o` or `e` channel) and evaluated by declared
 * Hab log rules. Reserved `decodeStructuredLogRow` keys are written last so caller `extra` fields cannot override them;
 * `level` defaults from `state` (`error` for firing, `info` for resolved/sync); `service` defaults to
 * `HAB_SERVICE_NAME` when set and otherwise `input.emitter`.
 *
 * `state: "sync"` (#42973, @cto d5d021ec): level-triggered periodic statement of an emitter's entire open set
 * (`open: readonly [subject, condition, owner][]`). Edge-only signalling loses clears whenever a single `"resolved"`
 * line is truncated or dropped; once the emitter's local store reads empty it never emits another edge, leaving
 * `habmod`'s alarm open indefinitely. Emitting `"sync"` once at emitter start and then at most every 5 minutes —
 * strictly on clean ticks where every key the emitter owns was measured — heals any lost clear while keeping
 * one-way producer→log→consumer data flow and one store per side. A `"sync"` row NEVER opens anything and applies
 * strictly to buckets whose `emitter` equals the sync row's `emitter`.
 */

import { HAB_SERVICE_NAME_ENV } from "./hab-session-env.ts"

export type AlertObservationState = "firing" | "resolved" | "sync"

export type AlertSyncOpenEntry = readonly [subject: string, condition: string, owner: string]

/** Rate limit for periodic level-triggered `state: "sync"` lines (#42973, @cto d5d021ec Bound 1). */
export const ALERT_SYNC_INTERVAL_MS = 5 * 60_000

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

export interface AlertSyncObservationInput {
  readonly emitter: string
  readonly open: readonly AlertSyncOpenEntry[]
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date
}

export function alertObservationKey(input: Pick<AlertObservationInput, "emitter" | "subject" | "condition">): string {
  return `${input.emitter}\u0000${input.subject}\u0000${input.condition}`
}

/**
 * Shared canonical identity key for `(emitter, subject, condition, owner)` used by both emitters when building
 * `state: "sync"` open sets and `habmod` when checking whether a bucket is present in a sync (#42973, @cto d5d021ec
 * Bound 4 — one key computation on both sides, matching the four labels `habmod` hashes for `emitterObservationRule`).
 */
export function alertSyncBucketKey(input: {
  readonly emitter: string
  readonly subject: string
  readonly condition: string
  readonly owner: string
}): string {
  return JSON.stringify([input.emitter, input.subject, input.condition, input.owner])
}

/**
 * Parse and validate a `state: "sync"` row's `open` array into canonical {@link alertSyncBucketKey} values.
 * Returns `null` when malformed so `habmod` ignores invalid sync rows without crashing or opening anything.
 */
export function parseAlertSyncOpenKeys(emitter: string, open: unknown): ReadonlySet<string> | null {
  if (typeof emitter !== "string" || emitter.trim() === "" || !Array.isArray(open)) return null
  const keys = new Set<string>()
  for (const entry of open) {
    if (!Array.isArray(entry) || entry.length !== 3) return null
    const tuple: readonly unknown[] = entry
    const [subject, condition, owner] = tuple
    if (
      typeof subject !== "string" ||
      subject.trim() === "" ||
      typeof condition !== "string" ||
      condition.trim() === "" ||
      typeof owner !== "string" ||
      owner.trim() === ""
    ) {
      return null
    }
    keys.add(alertSyncBucketKey({ emitter, subject, condition, owner }))
  }
  return keys
}

export function formatAlertSyncLine(input: AlertSyncObservationInput): string {
  const env = input.env ?? process.env
  const service = env[HAB_SERVICE_NAME_ENV]?.trim() || input.emitter
  const seen = new Set<string>()
  const open: AlertSyncOpenEntry[] = []
  for (const entry of input.open) {
    const [subject, condition, owner] = entry
    const key = alertSyncBucketKey({ emitter: input.emitter, subject, condition, owner })
    if (seen.has(key)) continue
    seen.add(key)
    open.push([subject, condition, owner])
  }
  open.sort((a, b) =>
    alertSyncBucketKey({ emitter: input.emitter, subject: a[0], condition: a[1], owner: a[2] }).localeCompare(
      alertSyncBucketKey({ emitter: input.emitter, subject: b[0], condition: b[1], owner: b[2] }),
    ),
  )
  return `${JSON.stringify({
    time: (input.now ?? new Date()).toISOString(),
    level: "info",
    name: `alert:${input.emitter}`,
    msg: "sync",
    service,
    emitter: input.emitter,
    state: "sync",
    open,
  })}\n`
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
