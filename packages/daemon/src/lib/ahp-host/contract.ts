/**
 * #44360 tribe-ahp: the seams between the three lanes of the Tribe AHP host.
 *
 * The Tribe daemon answers Hightea's Gateway as an AHP host over one WebSocket (lane 1, link.ts + sessions.ts),
 * lists its seats from one file (lane 2, seats.ts) and pins its frames against Hightea's validators (lane 3, tests).
 * Steps 2 and 3 of the operator's roadmap (Hab as waker, terminals) add rows to the two tables below on the same
 * connection, never a second host. Nothing here imports Hab or a Hightea package.
 */
import {
  AHP_HOST_FILE_CODES,
  AHP_JOIN_CODES,
  type AhpHostFileCode,
  type AhpJoinErrorCode,
} from "tribe-wire/lib/ahp-host-join"
import type { RoomReadOutcome } from "./room-read.ts"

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
  /** The request's JSON-RPC id as received (e.g. `member-removal:<uuid>`); absent for a notification. */
  readonly requestId?: string | number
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
    /**
     * The JSON-RPC error code when AHP names one the Gateway classifies (e.g. -32001 NotFound for a resource this host
     * does not serve); absent, the answer is -32000 with the code as its message, as ahpd-ext-hi refuses.
     */
    readonly rpcCode?: number,
  ) {
    super(message)
    this.name = "HostRefusal"
  }
}

/**
 * Every code lane 1 emits, by where it goes, so golden tests import one list. Lane 1 has no other code: a new one is
 * added here first.
 */
/** Codes the Gateway reads in a JSON-RPC error answer (the message, or `data.code` for an AHP-coded refusal). */
export const AHP_WIRE_CODES = [
  "HOST_NOT_INITIALIZED",
  "HOST_INTERNAL_ERROR",
  "TURN_CANCEL_UNSUPPORTED",
  "METHOD_NOT_FOUND",
  "RESOURCE_UNSUPPORTED",
  // sessions.ts: Hightea's own bounded codes (hi-ahp-ext BOUNDED_ERROR_CODES), so the Gateway keeps them as the
  // attempt's code instead of reading OPERATION_SHAPE_INVALID.
  "AGENT_NOT_MAPPED",
  "FOREIGN_SESSION",
  "SEAT_UNREACHABLE",
  "WAKE_NOT_SENT",
  "OPERATION_SHAPE_INVALID",
  "OPERATION_NOT_ALLOWLISTED",
  // sessions.ts: a running turn whose token renewal the Gateway left unanswered to the turn deadline ends with this
  // error class (an empty authenticate while a renewal is pending ends AHP_TOKEN_REVOKED: pmr-1211-J LOW 3).
  "TOKEN_RENEWAL_REFUSED",
  // link.ts: an initialize installation challenge this host will not sign (the Gateway closes 4004 naming it).
  "COMPUTER_INSTALLATION_CHALLENGE_INVALID",
  "COMPUTER_INSTALLATION_MISMATCH",
  "COMPUTER_INSTALLATION_KEY_UNREADABLE",
  // #40107 bindings.ts: Hightea's own agent-share refusals (ahpd-ext-hi computer-agent-mappings.ts), and an initialize
  // whose agentBindings this host cannot read (ahpd-ext-hi runtime.ts).
  "LOCAL_AGENT_UNKNOWN",
  "AGENT_SHARE_CONFLICT",
  // pmr-1211-J LOW 2: said in this host's log only; the Gateway is answered LOCAL_AGENT_UNKNOWN.
  "AGENT_SHARE_NOT_LISTED",
  "COMPUTER_AGENT_RECONCILIATION_INVALID",
  // #44621 host-lists.ts: Hightea's own refusals of a relayed list ask (ahpd-ext-hi host-lists.ts), for a list this host
  // does not share (a Tribe host shares none) or a relay frame it cannot read.
  "NOT_A_MEMBER",
  "REQUEST_INVALID",
  // #45361 signed-asks.ts: a signed wake this host cannot verify, or signed by a key it does not trust yet.
  "ASK_UNSIGNED",
  "ROOM_ASKS_UNTRUSTED",
  "ASK_STALE",
  "ASK_REPLAYED",
] as const
/** The session host's own codes (sessions.ts): log lines, refusals to the seat, and a turn error's class. */
export const AHP_SESSION_CODES = [
  "AHP_SEAT_UNKNOWN",
  "AHP_SEAT_UNREACHABLE",
  "AHP_SEAT_WAKE_FAILED",
  "AHP_SESSION_UNKNOWN",
  "AHP_TURN_SHAPE_INVALID",
  "AHP_TURN_BUSY",
  "AHP_TURN_STARTED",
  "AHP_TURN_ENDED",
  "AHP_TURN_REMOVED",
  // The Gateway revoked a turn's token (an empty authenticate): it does so only once the attempt is over on its side.
  "AHP_TOKEN_REVOKED",
  // A member-removal read of a session or chat this host forgot (link loss or restart ended every turn on it).
  "AHP_SESSION_FORGOTTEN",
  // A running turn the host ends itself: its seat left Tribe, read twice SEAT_GONE_RECHECK_MS apart (sessions.ts
  // armClocks); the first missed read is AHP_SEAT_ABSENT and ends nothing (@cto 8782f679 row 8).
  "AHP_SEAT_ABSENT",
  "AHP_SEAT_GONE",
  "SEAT_DID_NOT_ANSWER",
  // @cto 8782f679 row 5: a turn that ran TURN_LONG_MS pages @chief once and runs on; nothing caps it.
  "AHP_TURN_LONG",
  "AHP_TURN_FAILED",
  "AHP_TURN_UNKNOWN",
  // #44572: two teams' hosts each hold the delivery a turn end names; it goes to neither (turn-end.ts).
  "AHP_TURN_AMBIGUOUS",
  "AHP_TURN_NOT_YOURS",
  "AHP_TOKEN_RENEW_ASKED",
  // #44360 P1: a turn clock's callback threw; caught and said by name (the daemon has no uncaughtException handler).
  "AHP_TOKEN_RENEW_FAILED",
  "AHP_TURN_DEADLINE_FAILED",
  "AHP_TURN_LONG_FAILED",
  "AHP_SESSIONS_DROPPED",
  "AHP_REPLY_POST_UNWIRED",
  "AHP_REPLY_ALREADY_POSTED",
  // @cto pmr-1211-D MED 2: a finish after a turn that ended without a post; the message names how it ended.
  "AHP_TURN_ENDED_UNPOSTED",
  "AHP_REPLY_EMPTY",
  "AHP_REPLY_TOO_LARGE",
  "AHP_REPLY_TOKEN_MISSING",
  "AHP_REPLY_POSTED",
  "AHP_REPLY_POST_FAILED",
  "AHP_REPLY_POST_UNREACHABLE",
  "AHP_REPLY_POST_TIMEOUT",
  "AHP_REPLY_POST_UNREADABLE",
  "AHP_THREAD_REF_INVALID",
  // #40107 (@cto/hightea 2bca537c): the room read at wake (room-read.ts). A failure is said by name and written into the
  // ball; the wake goes on. ABANDONED: the turn ended while its room was read, so no wake is stored for it.
  "AHP_ROOM_READ_FAILED",
  "AHP_ROOM_READ_ABANDONED",
  // The wake ball (@cto 1cc8d6ae): settled on every end of the turn; one a restart left open closes AHP_HOST_RESTARTED.
  "AHP_TURN_BALL_UNSETTLED",
  // @cto pmr-1211-D MED 1: the ball the host moves or settles is no longer open (closed outside hightea.turn.end).
  "AHP_TURN_BALL_GONE",
  "AHP_HOST_RESTARTED",
  // The seat's hightea.turn.end call (turn-end.ts).
  "AHP_HOST_NOT_ACTIVE",
  "AHP_CALLER_NOT_JOINED",
  "AHP_TURN_END_INVALID",
  // #44921 (@cto ec92988d / d4342d59): the seat's hightea.chat.read call via x-hh/ownTurn (own-turn.ts, chat-read.ts).
  "AHP_CHAT_READ_INVALID",
  "AHP_SEAT_NOT_MAPPED",
  "AHP_TEAM_AMBIGUOUS",
  "AHP_TEAM_UNKNOWN",
  "AHP_OWN_TURN_UNAVAILABLE",
  "AHP_OWN_TURN_END_FAILED",
  "AHP_CHAT_READ_FAILED",
  "AHP_CHAT_READ_TIMEOUT",
  "AHP_CHAT_READ_UNREACHABLE",
  "AHP_CHAT_READ_UNREADABLE",
  // #45196 (@cto cbc433af): the seat's hightea.chat.post call, beside the read (chat-read.ts postHighteaChat).
  "AHP_CHAT_POST_INVALID",
  "AHP_CHAT_POST_TIMEOUT",
  "AHP_CHAT_POST_UNREACHABLE",
  "AHP_CHAT_POST_FAILED",
  "AHP_CHAT_POST_UNREADABLE",
  // @cto bb7100a9: until Hightea e63c9c30 is live (#45196 follow-up removes it).
  "AHP_CHAT_POST_THREAD_NOT_YET",
  // #44360 (@cto 12281821 / 8634dc29): sanitized per-mint/close lines and loud voice-mint ready/off state lines (voice-mint.ts).
  "AHP_VOICE_MINT",
  "AHP_VOICE_CLOSE",
  "AHP_VOICE_MINT_READY",
  "AHP_VOICE_MINT_OFF",
] as const
/** The link's own log lines (`ahp-host: <CODE>: …`); the terminal ones also raise a health alert. */
export const AHP_LINK_CODES = [
  "AHP_LINK_UP",
  "AHP_LINK_DOWN",
  "AHP_LINK_REVOKED",
  "AHP_LINK_REFUSED",
  "AHP_PROTOCOL_UNSUPPORTED",
  "AHP_METHOD_NOT_FOUND",
  "AHP_METHOD_REFUSED",
  "AHP_HOST_INTERNAL",
  "AHP_NOT_INITIALIZED",
  "AHP_NOTIFICATION_UNKNOWN",
  "AHP_NOTIFICATION_FAILED",
  "AHP_FRAME_INVALID",
  "AHP_ANSWER_UNEXPECTED",
  "AHP_ANSWER_DROPPED",
  "AHP_NOTIFY_DROPPED",
  "AHP_REQUEST_TIMEOUT",
  "AHP_REQUEST_DROPPED",
  "AHP_LINK_OBSERVER_FAILED",
  // #44360 P1: a link timer or socket event callback threw; caught and said by name.
  "AHP_LINK_REDIAL_FAILED",
  "AHP_LINK_KEEPALIVE_FAILED",
  "AHP_LINK_EVENT_FAILED",
  "AHP_HOST_NOT_JOINED",
  // #44360: another daemon holds this host's lock (host-lock.ts), or the lock could not be taken: no host here.
  "AHP_HOST_HELD",
  "AHP_HOST_LOCK_FAILED",
  // @cto 8782f679 row 10: at start, a host file's temp copy a write that did not finish left behind (ahp-host-secret.ts).
  "AHP_HOST_TEMP_REMOVED",
  "AHP_HOST_TEMP_KEPT",
  "AHP_HOST_TEMP_UNREMOVED",
  // pmr-1211-J MED 1: the periodic alert sync row (index.ts) could not be written; the next interval tries again.
  "AHP_ALERT_SYNC_FAILED",
  // #44360: the installation proof an initialize asked for could not be given (link.ts proveInstallation).
  "AHP_INSTALLATION_CHALLENGE_INVALID",
  "AHP_INSTALLATION_MISMATCH",
  "AHP_INSTALLATION_KEY_UNREADABLE",
  // #40107: an initialize's agentBindings this host could not read (link.ts), refused COMPUTER_AGENT_RECONCILIATION_INVALID.
  "AHP_BINDINGS_INVALID",
  // #40107: the members the proof aliased differ from the ones the seats serve now. pmr-1211-J MED 4: the link redials
  // once per changed set (AHP_LINK_REDIAL) so the next initialize proves it; one the redial does not cure is an alert.
  "AHP_ALIASES_STALE",
  "AHP_LINK_REDIAL",
  // #44572: the host's teams (index.ts): a one-team folder moved into teams/, its old root files retired once the team
  // linked, a team folder that is not complete, a team started or stopped by the rescan, the rescan itself failing.
  "AHP_HOST_MIGRATED",
  "AHP_HOST_MIGRATION_FAILED",
  "AHP_HOST_LEGACY_RETIRED",
  "AHP_TEAM_INCOMPLETE",
  "AHP_TEAM_STARTED",
  "AHP_TEAM_STOPPED",
  "AHP_TEAM_SCAN_FAILED",
] as const
/** Lane 2's codes (seats.ts, agents-list.ts). */
export const AHP_SEAT_CODES = [
  "SEAT_FILE_MISSING",
  "SEAT_FILE_INVALID",
  "AHP_SEATS_UNREADABLE",
  // #44360 P1: the seat poll (its read, presence, or a roster listener) threw; caught and said by name.
  "AHP_SEATS_POLL_FAILED",
  "INVALID_PARAMS",
  "UNKNOWN_READ",
  "METHOD_RETIRED",
  // #40107 (bindings.ts, seats.ts): the bindings store would not read or write; a seat file memberId a binding overrides.
  "AHP_BINDINGS_UNREADABLE",
  "AHP_BINDINGS_WRITE_FAILED",
  "SEAT_MEMBER_CONFLICT",
] as const
/** The host files and the join live in tribe-wire (the `tribe ahp join` verb); their codes are listed there. */
export { AHP_HOST_FILE_CODES, AHP_JOIN_CODES }
export const AHP_HOST_CODES = [
  ...AHP_WIRE_CODES,
  ...AHP_LINK_CODES,
  ...AHP_SESSION_CODES,
  ...AHP_SEAT_CODES,
  ...AHP_HOST_FILE_CODES,
  ...AHP_JOIN_CODES,
] as const
export type AhpHostCode = (typeof AHP_HOST_CODES)[number]
export type AhpLinkCode = (typeof AHP_LINK_CODES)[number]
export type AhpSessionCode = (typeof AHP_SESSION_CODES)[number]
export type { AhpHostFileCode, AhpJoinErrorCode }

/** The two tables. Each lane registers its rows at module start; a duplicate method or capability throws by name. */
export interface HostTables {
  capability(row: CapabilityRow): void
  method(name: string, handler: MethodHandler): void
  notification(name: string, handler: NotificationHandler): void
}

/**
 * Lane 2's seat list (seats.ts). The seat file is the list; presence only sets wake. #40107: a seat has a member once
 * Hightea bound one (or the seat file names one Hightea did not override); until then it is listed with none.
 */
export interface AhpSeat {
  readonly seat: string
  readonly memberId?: string
  readonly nativeAgentId: string
  /** The display label Hightea shows; absent, the seat name. A label only: nothing keys on it. */
  readonly name?: string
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

/** The ids a wake carries: never message text, never a token. `deliveryId` is what the seat names when it finishes. */
export interface WakeIds {
  readonly session: string
  readonly chat: string
  readonly turnId: string
  readonly deliveryId: string
  readonly threadRef: string
  /** Why the agent was woken (wake-context@1), one key of {@link WAKE_REASONS}; absent when the Gateway named none. */
  readonly reason?: WakeReason
  /**
   * #40107 (@cto/hightea 2bca537c, cac6bd02): the turn's thread as the host read it at wake under the turn's own token,
   * or the named failure. Rendered below the ball's own line inside a marked block of other people's words (room-read.ts).
   */
  readonly room?: RoomReadOutcome
}

/**
 * #44360 (@cto/hightea 570b2d09): the closed set of wake reasons Hightea names in `_meta.reason` toward a host that
 * declares wake-context@1 (hi-ahp-ext wake-context.ts WAKE_CONTEXT_REASONS). Words only: it never gates a wake.
 */
export const WAKE_REASONS = ["mention", "dm", "answer", "conversation", "issue", "reminder", "reply"] as const
export type WakeReason = (typeof WAKE_REASONS)[number]

/**
 * Lane 1 → the seat: an id-only wake row (topic hightea:delivery) that opens a request ball the seat owns, sent by the
 * host identity, never a seat (@cto 1cc8d6ae). The ball lives exactly as long as the turn: its due is the turn's
 * deadline, and every end of the turn settles it once, on the seat's behalf, with a named outcome.
 */
/** The wake ball the host moves or settles is no longer open: closed some other way than hightea.turn.end. */
export class WakeBallGone extends Error {
  constructor(readonly ballId: string) {
    super(`ball ${ballId} is no longer open`)
    this.name = "WakeBallGone"
  }
}

export interface SeatWaker {
  /** Store the wake and open its ball, due at `dueAtMs`; resolves with the ball's id once Tribe holds both. */
  wake(seat: AhpSeat, ids: WakeIds, dueAtMs: number): Promise<string>
  /** Only the seat's own receipt of the wake body counts. Missing evidence throws. */
  wasRead(seat: AhpSeat, ballId: string): boolean
  /** The turn's deadline moved (a renewal was answered): the ball's due moves with it. Throws WakeBallGone if not open. */
  redue(seat: AhpSeat, ballId: string, dueAtMs: number): void
  /** Settle the ball as the seat, naming how the turn ended. Throws WakeBallGone if not open, or when Tribe cannot write. */
  settle(seat: AhpSeat, ballId: string, outcome: string): void
  /** At host start: settle every wake ball a previous run left open, with `outcome`; returns how many. */
  settleLeftover(outcome: string): number
}

/**
 * The seat's reply, posted through Hightea's MCP door under the turn's delivery token (F4 route, @cto/hightea
 * 025a9cf1). Room, thread and delivery come from the host's own record of the turn, never from the seat; the token is
 * read from memory for this one call and goes only into the request's Authorization header.
 */
export interface ReplyPost {
  readonly authorMemberId: string
  readonly roomId: string
  readonly rootMessageId: string
  readonly deliveryId: string
  readonly text: string
  readonly token: string
}
/** A post that failed carries the door's own code when it gave one, or a named AHP_REPLY_POST_* code. */
export type ReplyPostOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly detail: string }
export interface ReplyPoster {
  post(reply: ReplyPost): Promise<ReplyPostOutcome>
}
