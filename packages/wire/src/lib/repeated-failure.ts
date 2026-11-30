/**
 * Raise a failure that keeps repeating, once (@cto a64c2ce9, first adopter #39582).
 *
 * Many tools retry a step that can fail for good: a stage that will not delete, a refused restart, a send that is
 * refused every time. Each grew its own counter, or none, so a failure that never cures was either retried silently
 * for ever or paged on every attempt. This is the one shared shape, beside Tribe's incident rail that it wraps:
 *
 * - every failure is logged, with its count against the threshold;
 * - the `threshold`th consecutive failure of one `emitter:subject:condition` upserts ONE incident to `owner` and
 *   returns a backoff hint for the caller's next attempt;
 * - a recovery sends the clearing edge (when an incident was raised) and resets the count.
 *
 * The count lives in this process only: no state file, no service. The incident does not, so on its first use for an
 * emitter a reporter reads the rail's own complete open-incident snapshot for that emitter and seeds each open one as
 * already raised (@cto 05b57ac5): after a restart the cure still sends its clear and a vanished subject is still swept,
 * instead of an incident staying open for good. A snapshot that cannot be read is said and read again on the next
 * call, never taken to mean nothing is open. A raise or clear that could not be delivered is logged and owed again on
 * the next failure or recovery, never dropped.
 *
 * A repo that cannot depend on tribe-wire keeps a local copy with a comment naming this module as the reference.
 */
import { incidentKey, type EmitterIncidentSnapshot, type IncidentIdentity } from "./incident.ts"
import {
  readTribeIncidents,
  sendTribeIncident,
  tribeIncidentSendFailure,
  type TribeIncidentSend,
  type TribeIncidentSendResult,
} from "./incident-send.ts"

/** Consecutive failures of one condition before it is raised. */
export const REPEATED_FAILURE_THRESHOLD = 3
/** The backoff hint at the threshold; it doubles per later failure up to {@link REPEATED_FAILURE_MAX_BACKOFF_MS}. */
export const REPEATED_FAILURE_BASE_BACKOFF_MS = 60_000
export const REPEATED_FAILURE_MAX_BACKOFF_MS = 3_600_000

export type RepeatedFailure = IncidentIdentity &
  Readonly<{
    /** The seat that holds the incident once it is raised. */
    owner: string
    /** This failure, verbatim: logged every time and carried in the incident's body. */
    detail: string
    /** Consecutive failures before the raise; defaults to {@link REPEATED_FAILURE_THRESHOLD}. */
    threshold?: number
  }>

export type RepeatedFailureOutcome = Readonly<{
  /** Consecutive failures of this condition seen by this process. */
  count: number
  /** True once the incident is delivered; false below the threshold or while its delivery is still owed. */
  raised: boolean
  /** How long the caller should wait before its next attempt: 0 below the threshold. */
  backoffMs: number
}>

export type RepeatedFailureRecovery = IncidentIdentity & Readonly<{ detail?: string }>

export type RepeatedFailureReporter = Readonly<{
  /** Count one failure; at the threshold upsert one incident. */
  reportRepeatedFailure: (failure: RepeatedFailure) => Promise<RepeatedFailureOutcome>
  /** The condition cured: clear a raised incident and reset the count. True when nothing more is owed. */
  reportRecovered: (recovery: RepeatedFailureRecovery) => Promise<boolean>
  /** The subjects counted or open for one emitter and condition, so a caller can recover the ones now gone. */
  heldSubjects: (emitter: string, condition: string) => Promise<readonly string[]>
}>

export type RepeatedFailureDependencies = Readonly<{
  send?: (send: TribeIncidentSend) => Promise<TribeIncidentSendResult>
  /** The rail's complete open-incident snapshot for one emitter; readTribeIncidents by default. */
  read?: (emitter: string) => Promise<EmitterIncidentSnapshot>
  /** Where each failure and each undelivered edge is said; stderr by default. */
  log?: (line: string) => void
}>

type Held = { identity: IncidentIdentity; owner: string; count: number; detail: string; raised: boolean }

function backoffFor(count: number, threshold: number): number {
  if (count < threshold) return 0
  return Math.min(REPEATED_FAILURE_BASE_BACKOFF_MS * 2 ** (count - threshold), REPEATED_FAILURE_MAX_BACKOFF_MS)
}

/** A reporter with its own count; the module's exports share one per process. */
export function createRepeatedFailureReporter(deps: RepeatedFailureDependencies = {}): RepeatedFailureReporter {
  const send = deps.send ?? ((edge) => sendTribeIncident(edge))
  const read = deps.read ?? ((emitter) => readTribeIncidents(emitter))
  const log = deps.log ?? ((line) => void process.stderr.write(`${line}\n`))
  const held = new Map<string, Held>()
  const seeded = new Set<string>()

  /** Seed the emitter's open incidents once; false while the rail's snapshot cannot be read. */
  async function seed(emitter: string): Promise<boolean> {
    if (seeded.has(emitter)) return true
    let snapshot: EmitterIncidentSnapshot
    try {
      snapshot = await read(emitter)
    } catch (error) {
      log(
        `could not read the open incidents for ${emitter}, so one raised before this process started may be open: ` +
          `${error instanceof Error ? error.message : String(error)}; reading again on the next call`,
      )
      return false
    }
    for (const row of snapshot.pending) {
      const key = incidentKey(row.identity)
      if (held.has(key)) continue
      // Raised before this process: counted at the threshold, so the next failure raises nothing new.
      held.set(key, {
        identity: row.identity,
        owner: row.recipient,
        count: REPEATED_FAILURE_THRESHOLD,
        detail: row.summary ?? `raised before this process started (opened ${row.opened_at})`,
        raised: true,
      })
    }
    seeded.add(emitter)
    return true
  }

  async function deliver(edge: TribeIncidentSend, key: string): Promise<boolean> {
    try {
      const failure = tribeIncidentSendFailure(await send(edge))
      if (failure === undefined) return true
      log(`${failure}; it is owed again on the next ${edge.cleared ? "recovery" : "failure"}`)
    } catch (error) {
      log(
        `could not send incident ${key}: ${error instanceof Error ? error.message : String(error)}; ` +
          `it is owed again on the next ${edge.cleared ? "recovery" : "failure"}`,
      )
    }
    return false
  }

  return {
    async reportRepeatedFailure(failure) {
      const threshold = failure.threshold ?? REPEATED_FAILURE_THRESHOLD
      // Unseeded still counts: the rail upserts one incident per key, so a raise it already holds is not a second.
      await seed(failure.emitter)
      const identity = { emitter: failure.emitter, subject: failure.subject, condition: failure.condition }
      const key = incidentKey(identity)
      const prior = held.get(key)
      const entry: Held = {
        identity,
        owner: failure.owner,
        count: (prior?.count ?? 0) + 1,
        detail: failure.detail,
        raised: prior?.raised ?? false,
      }
      held.set(key, entry)
      log(`${key}: failure ${String(entry.count)} of ${String(threshold)} before it is raised: ${failure.detail}`)
      if (entry.count >= threshold && !entry.raised) {
        entry.raised = await deliver(
          {
            to: entry.owner,
            identity,
            cleared: false,
            summary: `${failure.emitter}: ${failure.condition} for ${failure.subject} after ${String(entry.count)} failures`,
            body: [
              `${failure.subject} failed ${String(entry.count)} times in a row (${failure.condition}, seen by ${failure.emitter}).`,
              `The last failure: ${failure.detail}`,
              `${failure.emitter} keeps retrying and clears this incident when the condition cures.`,
            ].join("\n"),
          },
          key,
        )
      }
      return { count: entry.count, raised: entry.raised, backoffMs: backoffFor(entry.count, threshold) }
    },

    async reportRecovered(recovery) {
      const identity = { emitter: recovery.emitter, subject: recovery.subject, condition: recovery.condition }
      const key = incidentKey(identity)
      const known = await seed(recovery.emitter)
      const entry = held.get(key)
      // Not counted here: nothing is owed only when the rail's snapshot was read and holds nothing open for it.
      if (entry === undefined) return known
      if (!entry.raised) {
        // Cured before it was ever raised: nobody was told, so nothing is owed.
        held.delete(key)
        return true
      }
      const cleared = await deliver(
        {
          to: entry.owner,
          identity,
          cleared: true,
          summary: `${recovery.emitter}: ${recovery.condition} for ${recovery.subject} cured`,
          body: [
            `${recovery.subject} recovered after ${String(entry.count)} failures (${recovery.condition}, seen by ${recovery.emitter}).`,
            ...(recovery.detail === undefined ? [] : [recovery.detail]),
            `The last failure was: ${entry.detail}`,
          ].join("\n"),
        },
        key,
      )
      if (cleared) held.delete(key)
      return cleared
    },

    async heldSubjects(emitter, condition) {
      await seed(emitter)
      return [...held.values()]
        .filter((entry) => entry.identity.emitter === emitter && entry.identity.condition === condition)
        .map((entry) => entry.identity.subject)
    },
  }
}

const shared = createRepeatedFailureReporter()

/** Count one failure in this process; at the threshold upsert one incident to its owner (@cto a64c2ce9). */
export const reportRepeatedFailure = shared.reportRepeatedFailure
/** Clear a raised incident and reset its count; true when nothing more is owed. */
export const reportRecovered = shared.reportRecovered
/** The subjects this process counts for one emitter and condition. */
export const heldSubjects = shared.heldSubjects
