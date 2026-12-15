import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { atomicWriteFileSync } from "@bearly/durable-file"
import {
  incidentKey,
  parseIncidentKey,
  type EmitterIncidentRow,
  type EmitterIncidentSnapshot,
  type IncidentIdentity,
} from "../barrels/records.ts"
import {
  ALERT_SYNC_INTERVAL_MS,
  formatAlertObservationLine,
  formatAlertSyncLine,
  type AlertSyncOpenEntry,
} from "./alert-observation.ts"
import type {
  TribeIncidentReadFn,
  TribeIncidentSend,
  TribeIncidentSendFn,
  TribeIncidentSendResult,
} from "./incident-send.ts"
import type { DaemonCallOutcome } from "../barrels/client.ts"
import type { SendOutcome } from "../service-send.ts"

export type LocalAlertRow = EmitterIncidentRow & {
  readonly content?: string
}

export type LocalAlertSnapshot = Omit<EmitterIncidentSnapshot, "pending"> & {
  readonly pending: readonly LocalAlertRow[]
}

export type LocalAlertTransition = "opened" | "changed" | "repeated" | "cleared" | "noop"

export interface LocalAlertHolding {
  readonly recipient: string
  readonly message_id: string
}

export interface LocalAlertConflict {
  readonly request_id: string
  readonly expected: readonly LocalAlertHolding[]
  readonly current: readonly LocalAlertHolding[]
}

export interface LocalAlertWriteInput {
  readonly identity: IncidentIdentity
  readonly to: string
  readonly active: boolean
  readonly summary: string
  readonly content?: string
  readonly incidentData?: unknown
  readonly ifCurrent?: readonly LocalAlertHolding[]
  readonly nowMs?: number
}

export type LocalAlertWriteResult =
  | {
      readonly kind: "conflict"
      readonly key: string
      readonly conflict: LocalAlertConflict
    }
  | {
      readonly kind: "applied"
      readonly key: string
      readonly messageId: string
      readonly transition: LocalAlertTransition
      readonly wakesOwner: boolean
    }

export interface LocalAlertSend {
  readonly to: string
  readonly summary: string
  readonly message: string
  readonly incident: {
    readonly emitter: string
    readonly subject: string
    readonly condition: string
    readonly active: boolean
  }
}

export interface LocalAlertWire<TSend extends LocalAlertSend = LocalAlertSend> {
  readonly pendingFor: (owner: string) => Promise<DaemonCallOutcome<unknown>>
  readonly send: (send: TSend) => Promise<SendOutcome>
  /** Emit a rate-limited `state: "sync"` snapshot when every key this emitter owns was measured (#42973, @cto d5d021ec). */
  readonly emitSyncIfDue?: (input: {
    readonly emitter: string
    readonly clean: boolean
    readonly nowMs?: number
    readonly intervalMs?: number
    readonly write?: (line: string) => void
    readonly env?: NodeJS.ProcessEnv
  }) => string | null
}

let localAlertSeq = 0

export function truncateAlertDetail(body: string, maxChars = 500): string {
  return body.length > maxChars ? `${body.slice(0, maxChars - 1)}…` : body
}

interface LocalAlertStoreFile {
  readonly open: LocalAlertRow[]
  readonly lastSyncAt: Record<string, number>
}

function readLocalAlertStoreFile(storePath: string): LocalAlertStoreFile {
  if (!existsSync(storePath)) return { open: [], lastSyncAt: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(storePath, "utf8"))
  } catch (error) {
    throw new Error(`${storePath} does not parse: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${storePath} is not a local alert store`)
  }
  const store = parsed as { version?: unknown; open?: unknown; last_sync_at?: unknown }
  if (store.version !== 1 || !Array.isArray(store.open)) {
    throw new Error(`${storePath} has invalid local alert store schema`)
  }
  const lastSyncAt: Record<string, number> = {}
  if (store.last_sync_at !== undefined) {
    if (typeof store.last_sync_at !== "object" || store.last_sync_at === null || Array.isArray(store.last_sync_at)) {
      throw new Error(`${storePath} has invalid last_sync_at map`)
    }
    for (const [emitter, ts] of Object.entries(store.last_sync_at)) {
      if (typeof ts !== "number" || !Number.isFinite(ts)) {
        throw new Error(`${storePath} has invalid last_sync_at for ${emitter}`)
      }
      lastSyncAt[emitter] = ts
    }
  }
  const rows: LocalAlertRow[] = []
  for (const item of store.open) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`${storePath} contains malformed alert row`)
    }
    const row = item as Record<string, unknown>
    if (
      typeof row.request_id !== "string" ||
      typeof row.recipient !== "string" ||
      typeof row.sender !== "string" ||
      typeof row.opened_at !== "string" ||
      typeof row.message_id !== "string"
    ) {
      throw new Error(`${storePath} contains incomplete alert row`)
    }
    const identity = parseIncidentKey(row.request_id)
    if (identity === null) {
      throw new Error(`${storePath} contains invalid alert key ${row.request_id}`)
    }
    rows.push({
      request_id: row.request_id,
      identity,
      recipient: row.recipient,
      sender: row.sender,
      opened_at: row.opened_at,
      message_id: row.message_id,
      summary: typeof row.summary === "string" ? row.summary : null,
      incident_data: row.incident_data ?? null,
      ...(typeof row.content === "string" ? { content: row.content } : {}),
    })
  }
  return { open: rows, lastSyncAt }
}

function readAllLocalAlertRows(storePath: string): LocalAlertRow[] {
  return readLocalAlertStoreFile(storePath).open
}

function writeLocalAlertStoreFile(
  storePath: string,
  open: readonly LocalAlertRow[],
  lastSyncAt: Readonly<Record<string, number>> = {},
): void {
  mkdirSync(dirname(storePath), { recursive: true })
  const payload =
    Object.keys(lastSyncAt).length === 0 ? { version: 1, open } : { version: 1, open, last_sync_at: lastSyncAt }
  atomicWriteFileSync(storePath, `${JSON.stringify(payload, null, 2)}\n`)
}

function holdingKeys(holdings: readonly LocalAlertHolding[]): string {
  return JSON.stringify(holdings.map((row) => JSON.stringify([row.recipient, row.message_id])).sort())
}

/**
 * Read and validate a version-1 local alert store (`{ version: 1, open: [...] }`), filtered to one emitter.
 * Absent file returns an empty snapshot; corrupt JSON, bad schema, or invalid keys throw loudly.
 */
export function readLocalAlertStore(storePath: string, emitter: string): LocalAlertSnapshot {
  const pending = readAllLocalAlertRows(storePath).filter((row) => row.identity.emitter === emitter)
  return { scope: "emitter", emitter, count: pending.length, pending }
}

/**
 * Single-writer read-modify-write for the canonical version-1 local alert store (#31086, @cto 480f5cd8).
 * Enforces optional `ifCurrent` CAS holdings, computes Wire transition semantics (`opened|changed|repeated|cleared|noop`
 * with `wakesOwner`), preserves other emitters' rows, and persists atomically via rename. Each store file assumes one
 * writer process (e.g. a single timer/service under its own run lock); any future second writer must take a lock.
 */
export function applyLocalAlertWrite(storePath: string, input: LocalAlertWriteInput): LocalAlertWriteResult {
  const key = incidentKey(input.identity)
  const storeFile = readLocalAlertStoreFile(storePath)
  const allRows = storeFile.open
  const currentForKey = allRows.filter((row) => row.request_id === key)
  if (input.ifCurrent !== undefined && holdingKeys(input.ifCurrent) !== holdingKeys(currentForKey)) {
    return {
      kind: "conflict",
      key,
      conflict: {
        request_id: key,
        expected: input.ifCurrent,
        current: currentForKey.map((row) => ({ recipient: row.recipient, message_id: row.message_id })),
      },
    }
  }
  const existing = allRows.find((row) => row.request_id === key && row.recipient === input.to)
  const transition: LocalAlertTransition = !input.active
    ? existing !== undefined
      ? "cleared"
      : "noop"
    : existing === undefined
      ? "opened"
      : existing.summary !== input.summary
        ? "changed"
        : "repeated"
  const wakesOwner = transition === "opened" || transition === "changed"
  const nowMs = input.nowMs ?? Date.now()
  const messageId = `${key}@${nowMs}-${++localAlertSeq}`
  if (transition !== "noop") {
    const nextRows = allRows.filter((row) => !(row.request_id === key && row.recipient === input.to))
    if (input.active) {
      nextRows.push({
        request_id: key,
        identity: input.identity,
        recipient: input.to,
        sender: input.identity.emitter,
        opened_at: existing?.opened_at ?? new Date(nowMs).toISOString(),
        message_id: messageId,
        summary: input.summary,
        incident_data: input.incidentData ?? null,
        ...(input.content === undefined ? {} : { content: input.content }),
      })
    }
    writeLocalAlertStoreFile(storePath, nextRows, storeFile.lastSyncAt)
  }
  return { kind: "applied", key, messageId, transition, wakesOwner }
}

/**
 * Shared clean-tick and 5-minute rate-limit gate for `state: "sync"` alert snapshots (#42973, @cto d5d021ec Bound 1).
 * Emits once at emitter start (`lastSyncAtMs` unset), then at most once per `intervalMs` (default 5 min), and NEVER
 * on a degraded or partly unmeasured tick (`clean === false`).
 */
export function emitAlertSyncIfDue(input: {
  readonly emitter: string
  readonly open: readonly AlertSyncOpenEntry[]
  readonly clean: boolean
  readonly lastSyncAtMs?: number | null
  readonly nowMs?: number
  readonly intervalMs?: number
  readonly write?: (line: string) => void
  readonly env?: NodeJS.ProcessEnv
}): { readonly emitted: true; readonly line: string; readonly syncedAtMs: number } | { readonly emitted: false } {
  if (!input.clean) return { emitted: false }
  const nowMs = input.nowMs ?? Date.now()
  const intervalMs = input.intervalMs ?? ALERT_SYNC_INTERVAL_MS
  if (
    input.lastSyncAtMs !== undefined &&
    input.lastSyncAtMs !== null &&
    Number.isFinite(input.lastSyncAtMs) &&
    nowMs - input.lastSyncAtMs < intervalMs
  ) {
    return { emitted: false }
  }
  const line = formatAlertSyncLine({
    emitter: input.emitter,
    open: input.open,
    now: new Date(nowMs),
    env: input.env,
  })
  const write =
    input.write ??
    ((text: string) => {
      process.stderr.write(text)
    })
  write(line)
  return { emitted: true, line, syncedAtMs: nowMs }
}

/**
 * Emit a rate-limited `state: "sync"` snapshot for one emitter from its version-1 local alert store (#42973,
 * @cto d5d021ec). Persists `last_sync_at[emitter]` atomically only when a line is emitted.
 */
export function emitLocalAlertSyncIfDue(input: {
  readonly storePath: string
  readonly emitter: string
  readonly clean: boolean
  readonly nowMs?: number
  readonly intervalMs?: number
  readonly write?: (line: string) => void
  readonly env?: NodeJS.ProcessEnv
}): string | null {
  if (!input.clean) return null
  const storeFile = readLocalAlertStoreFile(input.storePath)
  const open: AlertSyncOpenEntry[] = storeFile.open
    .filter((row) => row.identity.emitter === input.emitter)
    .map((row) => [row.identity.subject, row.identity.condition, row.recipient])
  const result = emitAlertSyncIfDue({
    emitter: input.emitter,
    open,
    clean: true,
    lastSyncAtMs: storeFile.lastSyncAt[input.emitter],
    nowMs: input.nowMs,
    intervalMs: input.intervalMs,
    write: input.write,
    env: input.env,
  })
  if (!result.emitted) return null
  writeLocalAlertStoreFile(input.storePath, storeFile.open, {
    ...storeFile.lastSyncAt,
    [input.emitter]: result.syncedAtMs,
  })
  return result.line
}

/**
 * Single shared local file-backed drop-in replacement for Wire's `(readTribeIncidents, sendTribeIncident)` pair
 * (#31086, @cto cc83c11c). Used by both root emitters (`tools/lib/incident-reconciler.ts`) and hab-controller's
 * page-alert session (`controller-page-incidents-production.ts`). Each store file assumes one writer process
 * (atomic rename protects readers); any future second writer must take a cross-process lock.
 */
export function createLocalIncidentTransport(
  storePath: string,
  write: (line: string) => void = (line) => {
    process.stderr.write(line)
  },
): {
  readonly readIncidents: TribeIncidentReadFn
  readonly sendIncident: TribeIncidentSendFn
  readonly emitSyncIfDue: (input: {
    readonly emitter: string
    readonly clean: boolean
    readonly nowMs?: number
    readonly intervalMs?: number
    readonly env?: NodeJS.ProcessEnv
  }) => string | null
} {
  // oxlint-disable-next-line typescript/require-await -- #43156 read immediately and reject the promise on IO errors.
  const readIncidents: TribeIncidentReadFn = async (emitter) => readLocalAlertStore(storePath, emitter)
  const sendIncident: TribeIncidentSendFn = async (
    send: TribeIncidentSend,
    options,
    // oxlint-disable-next-line typescript/require-await -- #43156 write immediately and reject the promise on store or sink errors.
  ): Promise<TribeIncidentSendResult> => {
    const result = applyLocalAlertWrite(storePath, {
      identity: send.identity,
      to: send.to,
      active: send.cleared !== true,
      summary: send.summary,
      content: send.body,
      incidentData: send.incidentData,
      ifCurrent: send.ifCurrent,
    })
    if (result.kind === "conflict") {
      return {
        key: result.key,
        conflict: result.conflict,
        outcome: {
          kind: "ok",
          value: {
            content: [{ type: "text", text: JSON.stringify({ sent: false, conflict: result.conflict }) }],
          },
        },
      }
    }
    if (result.transition === "cleared" || result.wakesOwner) {
      write(
        formatAlertObservationLine({
          emitter: send.identity.emitter,
          subject: send.identity.subject,
          condition: send.identity.condition,
          state: send.cleared === true ? "resolved" : "firing",
          owner: send.to,
          summary: send.summary,
          extra: { detail: truncateAlertDetail(send.body) },
          env: options?.env,
        }),
      )
    }
    return {
      key: result.key,
      outcome: {
        kind: "ok",
        value: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                sent: true,
                id: result.messageId,
                incident: {
                  request_id: result.key,
                  transition: result.transition,
                  wakesOwner: result.wakesOwner,
                },
              }),
            },
          ],
        },
      },
    }
  }
  return {
    readIncidents,
    sendIncident,
    emitSyncIfDue: (input: {
      readonly emitter: string
      readonly clean: boolean
      readonly nowMs?: number
      readonly intervalMs?: number
      readonly env?: NodeJS.ProcessEnv
    }) => emitLocalAlertSyncIfDue({ storePath, write, ...input }),
  }
}

/**
 * Single-writer file-backed local alert wire replacing Wire `--incident` state for `quota-wall` and `wait-watch`
 * (#31086 slice 2k-b2c). Each store file assumes one timer/service writer process (atomic rename protects readers);
 * any future second writer must take a cross-process lock.
 */
export function createLocalAlertWire<TSend extends LocalAlertSend = LocalAlertSend>(
  storePath: string,
  now: () => number = () => Date.now(),
): LocalAlertWire<TSend> {
  return {
    // oxlint-disable-next-line typescript/require-await -- #43156 read immediately and return the result through the async Wire interface.
    pendingFor: async (owner) => {
      try {
        const pending = readAllLocalAlertRows(storePath).filter((row) => row.recipient === owner)
        return {
          kind: "ok",
          value: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ scope: "owner", owner, count: pending.length, pending }),
              },
            ],
          },
        }
      } catch (error) {
        return {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
    // oxlint-disable-next-line typescript/require-await -- #43156 persist immediately and return the result through the async Wire interface.
    send: async (send) => {
      try {
        const applied = applyLocalAlertWrite(storePath, {
          identity: {
            emitter: send.incident.emitter,
            subject: send.incident.subject,
            condition: send.incident.condition,
          },
          to: send.to,
          active: send.incident.active,
          summary: send.summary,
          content: send.message,
          nowMs: now(),
        })
        if (applied.kind === "conflict") {
          return {
            kind: "ok",
            value: {
              content: [{ type: "text", text: JSON.stringify({ sent: false, conflict: applied.conflict }) }],
            },
          }
        }
        return {
          kind: "ok",
          value: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  sent: true,
                  id: applied.messageId,
                  incident: {
                    request_id: applied.key,
                    transition: applied.transition,
                    wakesOwner: applied.wakesOwner,
                  },
                }),
              },
            ],
          },
        }
      } catch (error) {
        return {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
    emitSyncIfDue: (input) =>
      emitLocalAlertSyncIfDue({
        storePath,
        emitter: input.emitter,
        clean: input.clean,
        nowMs: input.nowMs ?? now(),
        intervalMs: input.intervalMs,
        write: input.write,
        env: input.env,
      }),
  }
}
