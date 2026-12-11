/**
 * #44360 tribe-ahp: the seams between the three lanes of the Tribe AHP host.
 *
 * The Tribe daemon answers Hightea's Gateway as an AHP host over one WebSocket (lane 1, link.ts + sessions.ts),
 * lists its seats from one file (lane 2, seats.ts) and pins its frames against Hightea's validators (lane 3, tests).
 * Steps 2 and 3 of the operator's roadmap (Hab as waker, terminals) add rows to the two tables below on the same
 * connection, never a second host. Nothing here imports Hab or a Hightea package.
 */

/** A capability string this host declares in initialize `_meta.capabilities`, e.g. "agent-wake@1". */
export interface CapabilityRow {
  readonly capability: string
  /** Declared only while this returns true, so a row can ship dark (agents-changed@1 until named). */
  enabled(): boolean
}

/** What a handler may use: the live link and the request's routing ids. No socket, no secret. */
export interface HostContext {
  /** Send a host-originated notification (e.g. the agents-changed notice, a chat action). */
  notify(method: string, params: unknown): void
  /** False while the Gateway link is down: every seat then reads unwakable. */
  linkUp(): boolean
  /** The Gateway's `_meta` routing ids on this request (meta-routing-ids@1), as received. */
  readonly meta: Readonly<Record<string, unknown>> | undefined
}

/** Answers one Gateway request. Throw `HostRefusal` to refuse by name; any other throw is a named internal error. */
export type MethodHandler = (params: unknown, ctx: HostContext) => Promise<unknown> | unknown
/** Handles one Gateway notification (no id), e.g. the id-less dispatchAction chat/turnStarted (wake-notification@1). */
export type NotificationHandler = (params: unknown, ctx: HostContext) => Promise<void> | void

/** A refusal the Gateway reads by code. Never a silent drop. */
export class HostRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "HostRefusal"
  }
}

/** The two tables. Each lane registers its rows at module start; a duplicate method or capability throws by name. */
export interface HostTables {
  capability(row: CapabilityRow): void
  method(name: string, handler: MethodHandler): void
  notification(name: string, handler: NotificationHandler): void
}

/** Lane 2's seat list (seats.ts). The seat file is the list; presence only sets wake. */
export interface AhpSeat {
  readonly seat: string
  readonly memberId: string
  readonly nativeAgentId: string
}
export type SeatWake = "awake" | "wakable" | "unwakable"
export interface SeatRoster {
  seats(): readonly AhpSeat[]
  byMember(memberId: string): AhpSeat | undefined
  bySeat(seat: string): AhpSeat | undefined
  /** Step 1: connected = awake (idle or in a turn; busy is never unwakable); not connected or link down = unwakable. */
  wakeOf(seat: AhpSeat, linkUp: boolean): SeatWake
  /** Seat file edit, or a presence change that flips a wake. Lane 1 sends agents-changed@1 on it. */
  onChange(fn: () => void): () => void
}

/** Lane 1 → the seat: an id-only wake row (topic hightea:delivery), resolved once Tribe has durably stored it. */
export interface SeatWaker {
  wake(
    seat: AhpSeat,
    ids: { readonly session: string; readonly chat: string; readonly turnId: string; readonly threadRef: string },
  ): Promise<void>
}
