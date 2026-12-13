/**
 * #44921 (@cto ec92988d / d4342d59): in-memory client for Hightea's existing `x-hh/ownTurn` host request (#41525).
 *
 * Opens a short-lived own turn for a bound seat member over this team's existing AHP host socket (zero new keys),
 * holds its `authenticateToken` strictly in daemon memory, reuses it for reads within {@link OWN_TURN_IDLE_MS} (30 s),
 * and sends `action: "end"` once idle so the Agents directory does not stay "working".
 *
 * The token never enters any log line, error message, or tool result. Link loss or team stop drops every held token
 * immediately.
 */
import { HostRefusal } from "./contract.ts"
import { realTimers, type LinkLog, type LinkTimers } from "./link.ts"

/** Hightea's host request method (`hi-ahp-ext` `OWN_TURN_METHOD`). */
export const OWN_TURN_METHOD = "x-hh/ownTurn"
/** @cto d4342d59 change 1: close an idle read turn after 30 s, not 2 min. Reads within 30 s share one turn. */
export const OWN_TURN_IDLE_MS = 30_000
/** Maximum wait for the Gateway to answer `x-hh/ownTurn`. */
export const OWN_TURN_REQUEST_TIMEOUT_MS = 10_000

export interface OwnTurnOpenParams {
  readonly action: "open"
  readonly workspaceId: string
  readonly memberId: string
}

export interface OwnTurnEndParams {
  readonly action: "end"
  readonly workspaceId: string
  readonly memberId: string
  readonly deliveryId: string
}

export type OwnTurnParams = OwnTurnOpenParams | OwnTurnEndParams

export interface OwnTurnOpenResult {
  readonly deliveryId: string
  readonly turnId: string
  readonly authenticateToken: string
}

export interface OwnTurnLease {
  readonly deliveryId: string
  readonly turnId: string
  /** In-memory bearer for the team's MCP door only. Never log or return to a caller. */
  readonly token: string
  readonly cached: boolean
  release(): void
}

export interface OwnTurnClient {
  acquire(memberId: string): Promise<OwnTurnLease>
  invalidate(memberId: string, deliveryId: string): void
  dropAll(): void
}

export interface OwnTurnRequester {
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
}

export interface OwnTurnClientOptions {
  readonly workspaceId: string
  readonly requester: OwnTurnRequester
  readonly log: LinkLog
  readonly timers?: LinkTimers
  readonly idleMs?: number
  readonly timeoutMs?: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

/** Strict validator matching Hightea `OwnTurnOpenResultSchema`. Never echoes raw payload (holds token). */
export function parseOwnTurnOpenResult(raw: unknown): OwnTurnOpenResult {
  if (!isRecord(raw)) {
    throw new HostRefusal("AHP_OWN_TURN_UNAVAILABLE", "x-hh/ownTurn open returned a non-object answer")
  }
  const deliveryId = nonEmpty(raw.deliveryId)
  const turnId = nonEmpty(raw.turnId)
  const authenticateToken = nonEmpty(raw.authenticateToken)
  if (deliveryId === undefined || turnId === undefined || authenticateToken === undefined) {
    throw new HostRefusal(
      "AHP_OWN_TURN_UNAVAILABLE",
      "x-hh/ownTurn open returned an answer missing deliveryId, turnId or authenticateToken",
    )
  }
  const keys = Object.keys(raw)
  if (keys.length !== 3) {
    throw new HostRefusal("AHP_OWN_TURN_UNAVAILABLE", "x-hh/ownTurn open returned unexpected fields")
  }
  return { deliveryId, turnId, authenticateToken }
}

/** Strict validator matching Hightea `OwnTurnEndResultSchema`. */
export function parseOwnTurnEndResult(raw: unknown): { readonly ended: boolean } {
  if (!isRecord(raw) || typeof raw.ended !== "boolean" || Object.keys(raw).length !== 1) {
    throw new HostRefusal("AHP_OWN_TURN_END_FAILED", "x-hh/ownTurn end returned an invalid answer")
  }
  return { ended: raw.ended }
}

interface HeldOwnTurn {
  readonly memberId: string
  readonly deliveryId: string
  readonly turnId: string
  readonly token: string
  inFlight: number
  idleTimer?: unknown
}

export function createOwnTurnClient(options: OwnTurnClientOptions): OwnTurnClient {
  const timers = options.timers ?? realTimers
  const idleMs = options.idleMs ?? OWN_TURN_IDLE_MS
  const timeoutMs = options.timeoutMs ?? OWN_TURN_REQUEST_TIMEOUT_MS
  const held = new Map<string, HeldOwnTurn>()
  const opening = new Map<string, Promise<HeldOwnTurn>>()

  const clearTimer = (entry: HeldOwnTurn) => {
    if (entry.idleTimer !== undefined) {
      timers.clear(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  const endRemotely = async (memberId: string, deliveryId: string) => {
    const params: OwnTurnEndParams = {
      action: "end",
      workspaceId: options.workspaceId,
      memberId,
      deliveryId,
    }
    try {
      const raw = await options.requester.request(OWN_TURN_METHOD, params, timeoutMs)
      parseOwnTurnEndResult(raw)
    } catch (error) {
      // Token is already dropped from memory; Hightea expires the turn on its own clock. Never log token.
      const code = error instanceof HostRefusal ? error.code : "AHP_OWN_TURN_END_FAILED"
      options.log.error(
        `ahp-host: AHP_OWN_TURN_END_FAILED: could not end own turn ${deliveryId} for ${memberId} (${code})`,
      )
    }
  }

  const armIdle = (entry: HeldOwnTurn) => {
    clearTimer(entry)
    entry.idleTimer = timers.set(() => {
      entry.idleTimer = undefined
      if (held.get(entry.memberId) !== entry) return
      if (entry.inFlight > 0) return
      held.delete(entry.memberId)
      void endRemotely(entry.memberId, entry.deliveryId)
    }, idleMs)
  }

  const makeLease = (entry: HeldOwnTurn, cached: boolean): OwnTurnLease => {
    entry.inFlight += 1
    clearTimer(entry)
    let released = false
    return {
      deliveryId: entry.deliveryId,
      turnId: entry.turnId,
      token: entry.token,
      cached,
      release: () => {
        if (released) return
        released = true
        entry.inFlight = Math.max(0, entry.inFlight - 1)
        if (held.get(entry.memberId) === entry && entry.inFlight === 0) {
          armIdle(entry)
        }
      },
    }
  }

  const openFresh = async (memberId: string): Promise<HeldOwnTurn> => {
    const params: OwnTurnOpenParams = {
      action: "open",
      workspaceId: options.workspaceId,
      memberId,
    }
    let raw: unknown
    try {
      raw = await options.requester.request(OWN_TURN_METHOD, params, timeoutMs)
    } catch (error) {
      if (error instanceof HostRefusal) {
        if (error.code === "BUDGET_EXHAUSTED") {
          throw new HostRefusal("BUDGET_EXHAUSTED", `turn budget used up: ${error.message}`)
        }
        throw error
      }
      const why = error instanceof Error ? error.name : "error"
      throw new HostRefusal("AHP_OWN_TURN_UNAVAILABLE", `x-hh/ownTurn open failed (${why})`)
    }
    const parsed = parseOwnTurnOpenResult(raw)
    const entry: HeldOwnTurn = {
      memberId,
      deliveryId: parsed.deliveryId,
      turnId: parsed.turnId,
      token: parsed.authenticateToken,
      inFlight: 0,
    }
    const prior = held.get(memberId)
    if (prior !== undefined) clearTimer(prior)
    held.set(memberId, entry)
    return entry
  }

  return {
    async acquire(memberId: string): Promise<OwnTurnLease> {
      const existing = held.get(memberId)
      if (existing !== undefined) return makeLease(existing, true)
      let pending = opening.get(memberId)
      if (pending === undefined) {
        const created = openFresh(memberId)
        opening.set(memberId, created)
        pending = created
        try {
          const entry = await created
          return makeLease(entry, false)
        } finally {
          if (opening.get(memberId) === created) opening.delete(memberId)
        }
      }
      const entry = await pending
      return makeLease(entry, true)
    },
    invalidate(memberId: string, deliveryId: string) {
      const entry = held.get(memberId)
      if (entry === undefined || entry.deliveryId !== deliveryId) return
      clearTimer(entry)
      held.delete(memberId)
    },
    dropAll() {
      for (const entry of held.values()) clearTimer(entry)
      held.clear()
      opening.clear()
    },
  }
}
