/**
 * #44360 lane 1 step 2: sessions and turns on the AHP session path (plan GO 12:10 amendment, f978a33e).
 *
 * The Gateway drives one turn as: createSession (a channel it names) → this host's `session/ready` → subscribe the
 * session (its `defaultChat`) → listSessions (which names the server its token is aimed at) → authenticate (the turn's
 * delivery token) → the id-less dispatchAction `chat/turnStarted` on the chat (wake-notification@1). This host wakes the
 * seat with an id-only Tribe row, acknowledges with AHP's own `chat/turnStarted`, and ends the turn when the seat calls
 * {@link SessionHost.finishTurn}: the reply (if any) is posted through Hightea's door under the token, then
 * `chat/turnComplete` or `chat/error`.
 *
 * The delivery token (plan condition 5) lives only in this module's memory, keyed by session. It is never logged, never
 * put in a Tribe row, never written; an empty `authenticate` token, a turn's end, a member removal and a lost link each
 * drop it. Sessions and turns are this connection's: on link loss they are all forgotten, and the Gateway's own replay
 * re-creates what it still wants (a wake on a forgotten chat is refused FOREIGN_SESSION, which makes it create again).
 *
 * The running-turn deadline: the Gateway closes a running turn quiet for TURN_RUNNING_IDLE_MS (token life 15 min + 2 min
 * grace, hicloud-cf-team agent-token.ts), counted from the later of its start and its last token renewal. A pane turn
 * can run longer, so while a turn is open this host sends AHP's `auth/required` every {@link TOKEN_RENEW_EVERY_MS}: the
 * Gateway renews the token (which the reply post needs anyway) and counts it as the turn's heartbeat (gateway.ts
 * #onAuthRequired). `x-hh/turnProgress` is the Gateway's report to the workspace, not a host frame, so it is not sent.
 * It asks only while the seat shows life (in Tribe, or a hightea.turn.end call since the last ask); a seat still gone
 * {@link SEAT_GONE_RECHECK_MS} after a missed read ends the turn AHP_SEAT_GONE (@cto pmr-1211-D HIGH, 8782f679 row 8).
 * No clock caps a turn the seat is still on: one that runs {@link TURN_LONG_MS} pages @chief once and runs on (@cto
 * 8782f679 row 5).
 */
import { createHash, randomUUID } from "node:crypto"
import type {
  AhpHostCode,
  AhpSeat,
  HostContext,
  HostTables,
  ReplyPoster,
  SeatRoster,
  SeatWaker,
  WakeIds,
  WakeReason,
} from "./contract.ts"
import { HostRefusal, WAKE_REASONS, WakeBallGone } from "./contract.ts"
import {
  authRequired,
  chatSnapshot,
  type HostToolsServer,
  sessionReadyAction,
  sessionRow,
  sessionSnapshot,
  turnCancelledRefusal,
  turnCompleteAction,
  turnErrorAction,
  turnRefusedAction,
  turnStartedAction,
} from "./frames.ts"
import type { LinkLog, LinkTimers } from "./link.ts"
import { REPLY_MAX_BYTES } from "./reply-poster.ts"
import { ROOM_READ_TIMEOUT_MS, roomBlock, type RoomReader, type RoomReadOutcome } from "./room-read.ts"
import { checkSignedMessage, MEMBER_SIGNED_ASKS_CAPABILITY, type TrustedKey } from "./signed-asks.ts"
import type { HostRequests } from "../host-requests.ts"

/** Token life is 15 min (AGENT_TOKEN_TTL_MS); ask for a fresh one well before it lapses and before the 17 min deadline. */
export const TOKEN_RENEW_EVERY_MS = 10 * 60_000
/**
 * The running turn's deadline: token life 15 min + 2 min grace (hicloud-cf-team agent-token.ts), counted from the later
 * of the turn's start and its last answered renewal, the same clock the Gateway's idle deadline uses. The wake ball is
 * due then, and a turn still open then (its renewal unanswered) ends TOKEN_RENEWAL_REFUSED.
 */
export const TURN_QUIET_DEADLINE_MS = 17 * 60_000
/**
 * @cto 8782f679 row 5: a turn that has run this long, counted from its start and never moved by a renewal, pages @chief
 * once (AHP_TURN_LONG, naming the seat, the turn and its age) and runs on: the operator's direction is no per-feature
 * caps, so nothing here ends a turn the seat is still on. The page clears when the turn ends. A seat that leaves Tribe
 * still ends its turn AHP_SEAT_GONE, the liveness backstop.
 */
export const TURN_LONG_MS = 2 * 60 * 60_000
/**
 * @cto 8782f679 row 8: a seat out of Tribe at a renewal ask is read again this much later before its turn ends
 * AHP_SEAT_GONE, so a seat reconnecting at that instant (an MCP restart, a compaction, a resume) keeps its turn. Well
 * inside the turn deadline: the ask still lands before TURN_QUIET_DEADLINE_MS.
 */
export const SEAT_GONE_RECHECK_MS = 60_000
/** Finished deliveries remembered, so a repeat finishTurn answers "already posted" instead of "unknown". */
const FINISHED_REMEMBERED = 512
/** The customization id this host names for its one Hightea server; the Gateway echoes it on `authenticate`. */
export const TRIBE_TOOLS_CUSTOMIZATION_ID = "tribe-ahp-host:/mcp/hightea"

export type TurnOutcome = "done" | "failed"
/** A turn that reached TURN_LONG_MS, as its page names it. */
export interface LongTurn {
  readonly seat: string
  readonly turnId: string
  readonly deliveryId: string
  /** How long the turn had run when the page was raised, or when it ended (resolved). */
  readonly ageMs: number
}
export interface FinishTurnRequest {
  /** The Tribe session name calling: it must be the seat the delivery's wake named. */
  readonly caller: string
  readonly deliveryId: string
  /** The seat's answer, posted in the thread under the turn's token. Absent: the turn ends with no reply. */
  readonly replyText?: string
}
export type FinishTurnResult =
  | { readonly ended: "complete" | "error"; readonly posted: boolean }
  | { readonly ended: "error"; readonly posted: boolean; readonly code: string }

export interface SessionHostOptions {
  readonly roster: SeatRoster
  readonly waker: SeatWaker
  /** #45361: the team this host serves; signed-post bytes name it. */
  readonly workspaceId?: string
  /** #45361: the owner-approved keys this host verifies signed wakes against; absent enrols none. */
  readonly trustedKeys?: () => readonly TrustedKey[]
  /**
   * #48023: the member who owns this host in its team. An unsigned message wakes a seat only from them, from one of
   * their agents or from the seat itself. Absent, or unreadable: every other unsigned message is refused.
   */
  readonly ownerMember?: () => Promise<string | undefined>
  /** Told when a wake is refused because its signer isn't trusted here, so a waiting browser gets this host's answer. */
  readonly untrusted?: () => void
  /** Absent: a finishTurn with reply text is refused AHP_REPLY_POST_UNWIRED. */
  readonly poster?: ReplyPoster
  /**
   * #40107: reads the turn's thread at wake under the turn's own token (room-read.ts). Absent: the ball says
   * AHP_ROOM_READ_UNWIRED and the wake goes on.
   */
  readonly reader?: RoomReader
  /** Where the Gateway aims each session's token: the MCP door the reply is posted to. */
  readonly toolsResource: string
  readonly log: LinkLog
  readonly timers?: LinkTimers
  readonly now?: () => number
  /**
   * Raise (firing) or clear (resolved) the one page for a turn that reached TURN_LONG_MS. Absent: the AHP_TURN_LONG log
   * line alone. A throw is said AHP_TURN_LONG_FAILED and never ends the turn.
   */
  readonly longTurn?: (turn: LongTurn, state: "firing" | "resolved") => void
}

export interface SessionHost {
  readonly register: (tables: HostTables) => void
  finishTurn(request: FinishTurnRequest, outcome: TurnOutcome): Promise<FinishTurnResult>
  /** The link's up/down observer: down forgets every session, turn and token. */
  linkChanged(up: boolean): void
  /** For tests and the status surface: counts only, never a token. */
  stats(): { sessions: number; turns: number; tokens: number }
  /** Whether a turn this host runs now holds wake ball `ballId`: only then is a manual close of it refused. */
  ownsBall(ballId: string): boolean
  /**
   * #44572: whether this host knows delivery `deliveryId`: "open" while its turn runs here, "ended" once it ended here
   * (remembered), undefined when it never ran here. The turn-end registry routes a seat's call by this alone.
   */
  holds(deliveryId: string): "open" | "ended" | undefined
}

interface SessionRecord {
  readonly session: string
  readonly chat: string
  readonly memberId: string
}

type HostOwner = { readonly memberId: string } | { readonly why: string }

interface OpenTurn {
  readonly session: string
  readonly memberId: string
  readonly chat: string
  readonly turnId: string
  readonly deliveryId: string
  readonly threadRef: string
  readonly seat: AhpSeat
  readonly clientSeq: number
  readonly startedAtMs: number
  /** Bound to the connection the wake arrived on: a turn's frames never go out on another one. */
  readonly notify: HostContext["notify"]
  state: "waking" | "running" | "finishing"
  renew?: unknown
  /** The turn deadline's timer (TURN_QUIET_DEADLINE_MS from the start or the last answered renewal). */
  deadline?: unknown
  /** The long-turn page's timer (TURN_LONG_MS from its start; never re-armed). */
  long?: unknown
  /** The long-turn page was raised: the turn's end clears it. */
  longPaged?: boolean
  /** The seat called hightea.turn.end for this delivery since the last renewal ask: a sign of life beside presence. */
  touched?: boolean
  /** Check only on the first renewal. A read error is logged once and leaves this turn on the normal idle rules. */
  readChecked?: boolean
  /** This host asked a fresh token (auth/required) and no fresh token has come since. */
  renewalAsked?: boolean
  /** The wake ball's id, once Tribe has stored it. */
  ballId?: string
  /** Set when the turn ended while its wake was still being stored: the ball settles with it once it exists. */
  endedAs?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

const realTimers: LinkTimers = {
  set(fn, ms) {
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** `hightea://thread/<roomId>/<rootMessageId>` (ahpd-ext-hi mcp-server.ts threadOfRef). */
export function threadOfRef(ref: string): { roomId: string; rootMessageId: string } | undefined {
  const match = /^hightea:\/\/thread\/([^/]+)\/([^/]+)$/u.exec(ref)
  if (match === null) return undefined
  try {
    const [, roomId, rootMessageId] = match
    if (roomId === undefined || rootMessageId === undefined) return undefined
    return { roomId: decodeURIComponent(roomId), rootMessageId: decodeURIComponent(rootMessageId) }
  } catch {
    return undefined // silent-fallback-allow: the caller refuses an unreadable thread ref as AHP_THREAD_REF_INVALID
  }
}

/** Hightea sends `_meta.reason` only toward a host that declares this (hi-ahp-ext WAKE_CONTEXT_CAPABILITY). */
export const WAKE_CONTEXT = "wake-context@1"

/**
 * hh #44360 (hi-ahp-ext MEMBER_REMOVAL_CAPABILITY): this host takes scoped member removal (a removed member's turn ends
 * here and its wake ball settles) and answers the Gateway's removal reads with chat snapshots. A host that is not
 * Hightea's plugin is refused at connect (4004) unless it declares this.
 */
export const MEMBER_REMOVAL = "member-removal@1"
/** The id prefix of every frame the Gateway sends because of a member removal (gateway.ts MEMBER_REMOVAL_REQUEST_PREFIX). */
export const MEMBER_REMOVAL_REQUEST_PREFIX = "member-removal:"

/** A chat name this host gives: `ahp-chat:/` and a UUID-shaped id. */
const CHAT_NAME = /^ahp-chat:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/**
 * A session's one chat, named from the session alone (@cto/hightea 13b036d2, option B). The name holds no state: after
 * a lost link or a restart this host can still name the chat of a session it forgot, so a member-removal read of it is
 * answered (with nothing running or waiting) instead of refused, which would hold the reconnect unready.
 */
export function chatOfSession(session: string): string {
  const hex = createHash("sha256").update(`tribe-ahp-chat\0${session}`).digest("hex")
  return `ahp-chat:/${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Why the seat was woken, in Hightea's words (ahpd-ext-hi pipe.ts WAKE_REASON_WORDS, @cpo/hightea; "reply" is #44138
 * row 6, 018aa23a): what woke it and which message in the thread is for it. A reason this host does not know is left
 * out, never guessed, and the line reads as it did before wake-context@1.
 */
export const WAKE_REASON_WORDS: Readonly<Record<WakeReason, string>> = {
  mention: "Woken by a mention of you: read the latest message that mentions you.",
  dm: "Woken by a direct message to you: read the latest message to you.",
  answer: "Woken by an answer to your ask: read the answer to your ask.",
  conversation: "Woken by a message in your conversation: read the latest message in your conversation.",
  issue: "Woken by an issue assigned to you: read the issue's message.",
  reminder: "Woken by your ask's reminder: read the reminder.",
  reply:
    "Woken by a reply to you. Read the thread. Its latest message is a reply to you: it's for you even though it doesn't name you.",
}

const wakeReasonOf = (value: unknown): WakeReason | undefined =>
  typeof value === "string" && (WAKE_REASONS as readonly string[]).includes(value) ? (value as WakeReason) : undefined

/** The seat's one call that ends its Hightea turn (turn-end.ts): the Tribe MCP tool's name. */
export const HIGHTEA_TURN_END_TOOL = "hightea.turn.end"

/**
 * The ball a seat is woken with. Its own line is ids only (plan condition 3), never a token, and names the one call that
 * ends the turn. Below it, when the host read the room (#40107, @cto/hightea 2bca537c), the thread's messages sit in a
 * marked block of other people's words, or one line naming why they were not read (room-read.ts roomBlock). A Tribe
 * reply to this row posts nothing to Hightea and is refused.
 */
export function wakeLine(ids: WakeIds): string {
  return (
    `hightea turn: thread ${ids.threadRef} delivery ${ids.deliveryId} turn ${ids.turnId} session ${ids.session}. ` +
    (ids.reason === undefined ? "" : `${WAKE_REASON_WORDS[ids.reason]} `) +
    `Answer through the Tribe tool ${HIGHTEA_TURN_END_TOOL} with deliveryId ${ids.deliveryId}, outcome done and ` +
    `text your reply (outcome failed and no text if you cannot). A Tribe reply posts nothing to Hightea. ` +
    `If that tool is missing, use tribe ahp turn-end DELIVERY_ID --text-file - ` +
    `with the delivery ID above and your reply on stdin.` +
    (ids.room === undefined ? "" : `\n\n${roomBlock(ids.room)}`)
  )
}

export function createSessionHost(options: SessionHostOptions): SessionHost {
  const { roster, waker, log } = options
  const timers = options.timers ?? realTimers
  const now = options.now ?? Date.now
  const server: HostToolsServer = { resource: options.toolsResource, customizationId: TRIBE_TOOLS_CUSTOMIZATION_ID }
  const sessions = new Map<string, SessionRecord>()
  const chats = new Map<string, string>()
  const turns = new Map<string, OpenTurn>()
  /** Signed wake storage outlives the connection and the bounded finish-reply cache. */
  const acceptedSignedClients = new Map<string, { deliveryId: string; retryable: boolean }>()
  /** session → delivery token. Memory only (plan condition 5). */
  const tokens = new Map<string, string>()
  /**
   * delivery → how its turn ended and whether it posted a reply, so a late finishTurn is refused with the end it met
   * (oldest forgotten first).
   */
  const finished = new Map<string, { outcome: string; posted: boolean; late?: { seat: string; threadRef: string } }>()

  const say = (level: "info" | "error", code: AhpHostCode, text: string) => log[level](`ahp-host: ${code}: ${text}`)

  const turnOfTurnId = (turnId: string): OpenTurn | undefined => {
    for (const turn of turns.values()) if (turn.turnId === turnId) return turn
    return undefined
  }

  /**
   * Settle the wake ball as the seat. A ball already gone, or a Tribe write failure, is said by name and never thrown
   * into the link.
   */
  const settleBall = (turn: OpenTurn, ballId: string, outcome: string) => {
    try {
      waker.settle(turn.seat, ballId, outcome)
    } catch (error) {
      if (error instanceof WakeBallGone) {
        say(
          "error",
          "AHP_TURN_BALL_GONE",
          `delivery ${turn.deliveryId}: ball ${ballId} was not settled (${outcome}): it was closed some other way than hightea.turn.end`,
        )
        return
      }
      const why = error instanceof Error ? error.message : String(error)
      say("error", "AHP_TURN_BALL_UNSETTLED", `delivery ${turn.deliveryId}: ball ${ballId} (${outcome}): ${why}`)
    }
  }

  /** The two clocks a renewal re-arms: the renewal ask and the deadline. */
  const clearClocks = (turn: OpenTurn) => {
    if (turn.renew !== undefined) timers.clear(turn.renew)
    if (turn.deadline !== undefined) timers.clear(turn.deadline)
    turn.renew = undefined
    turn.deadline = undefined
  }

  /** Every clock a turn has, its long-turn page too: only an end clears this one. */
  const clearTimers = (turn: OpenTurn) => {
    clearClocks(turn)
    if (turn.long !== undefined) timers.clear(turn.long)
    turn.long = undefined
  }

  /** Raise or clear a turn's long-turn page; a throw is said by name and never reaches the turn or a timer. */
  const pageLong = (turn: OpenTurn, state: "firing" | "resolved") => {
    try {
      options.longTurn?.(
        {
          seat: turn.seat.seat,
          turnId: turn.turnId,
          deliveryId: turn.deliveryId,
          ageMs: Math.max(0, now() - turn.startedAtMs),
        },
        state,
      )
    } catch (error) {
      say(
        "error",
        "AHP_TURN_LONG_FAILED",
        `delivery ${turn.deliveryId}: the long-turn page (${state}) threw: ${describe(error)}`,
      )
    }
  }

  /**
   * Every end of a turn comes through here: its tracking, timers and token go together, the delivery is remembered as
   * finished, and the wake ball is settled with `outcome` (or, while the wake is still being stored, once it exists).
   */
  const endTracking = (turn: OpenTurn, outcome: string, remember = true, posted = false) => {
    clearTimers(turn)
    if (turns.get(turn.deliveryId) === turn) turns.delete(turn.deliveryId)
    tokens.delete(turn.session)
    if (remember) {
      finished.set(turn.deliveryId, {
        outcome,
        posted,
        ...(outcome === "SEAT_DID_NOT_ANSWER" ? { late: { seat: turn.seat.seat, threadRef: turn.threadRef } } : {}),
      })
    }
    const oldest = finished.size > FINISHED_REMEMBERED ? finished.keys().next().value : undefined
    if (oldest !== undefined) finished.delete(oldest)
    turn.endedAs = outcome
    if (turn.ballId !== undefined) settleBall(turn, turn.ballId, outcome)
    if (turn.longPaged === true) {
      turn.longPaged = false
      pageLong(turn, "resolved")
    }
  }

  /** A running turn whose renewal the Gateway never answered by its deadline: an error by name, one alarm line. */
  const renewalRefused = (turn: OpenTurn, why: string) => {
    endTracking(turn, "TOKEN_RENEWAL_REFUSED")
    say("error", "TOKEN_RENEWAL_REFUSED", `delivery ${turn.deliveryId}: ${why}; the turn ends and its token is gone`)
    turn.notify(
      "action",
      turnErrorAction(
        { chat: turn.chat, turnId: turn.turnId },
        Math.max(0, now() - turn.startedAtMs),
        "TOKEN_RENEWAL_REFUSED",
        "TOKEN_RENEWAL_REFUSED",
      ),
    )
  }

  /**
   * A running turn the host ends itself, with an alarm line and AHP's chat/error back: `code` names the end for the
   * seat's ball and the log, `errorType` is the bounded class the Gateway keeps (hi-ahp-ext BOUNDED_ERROR_CODES).
   */
  const endWithError = (turn: OpenTurn, code: AhpHostCode, errorType: string, why: string) => {
    endTracking(turn, code)
    say("error", code, `delivery ${turn.deliveryId}: ${why}; the turn ends and its token is gone`)
    turn.notify(
      "action",
      turnErrorAction({ chat: turn.chat, turnId: turn.turnId }, Math.max(0, now() - turn.startedAtMs), errorType, code),
    )
  }

  /**
   * The long-turn page, armed once when the turn starts running; a renewal never moves it. It ends nothing: the line is
   * said at error and @chief is paged once (pageLong); the turn's end clears the page.
   */
  const armLong = (turn: OpenTurn) => {
    turn.long = timers.set(() => {
      turn.long = undefined
      if (turns.get(turn.deliveryId) !== turn) return
      turn.longPaged = true
      // #44360 P1: a timer callback never throws into the daemon. say() goes to the logger; pageLong catches its own.
      say(
        "error",
        "AHP_TURN_LONG",
        `delivery ${turn.deliveryId} turn ${turn.turnId}: ${turn.seat.seat} has run it for ${String(Math.floor(Math.max(0, now() - turn.startedAtMs) / 60_000))} min; @chief is paged once and the turn runs on`,
      )
      pageLong(turn, "firing")
    }, TURN_LONG_MS)
  }

  /**
   * The Gateway revoked the turn's token (an empty authenticate). It sends one only once the attempt is already over on
   * its side (gateway.ts #revokeHostToken): a turn it ended, a member removal (before its chat/turnCancelled), or a
   * renewal it refused. So the turn ends here by that name, with no chat/error back (the attempt is over).
   * pmr-1211-J LOW 3: one that lands while this host's renewal ask is pending may be a refused renewal or a member
   * removal (whose turnCancelled follows), and nothing here tells them apart, so it is said by the same code the ball
   * settles with, at info: a removal is no fault. A renewal the Gateway leaves unanswered still ends
   * TOKEN_RENEWAL_REFUSED at error at the turn deadline (renewalRefused).
   */
  const tokenRevoked = (turn: OpenTurn) => {
    const renewalPending = turn.renewalAsked === true
    endTracking(turn, "AHP_TOKEN_REVOKED")
    if (renewalPending) {
      say(
        "info",
        "AHP_TOKEN_REVOKED",
        `delivery ${turn.deliveryId}: the Gateway answered this host's pending renewal ask with an empty authenticate (a refused renewal, or a member removal whose turnCancelled follows); the turn ends and nothing more is posted`,
      )
      return
    }
    say(
      "info",
      "AHP_TOKEN_REVOKED",
      `delivery ${turn.deliveryId}: the Gateway revoked the turn's token (an empty authenticate); the turn ends and nothing more is posted`,
    )
  }

  /**
   * (Re)arm a running turn's two clocks from now: the renewal ask at TOKEN_RENEW_EVERY_MS and the deadline at
   * TURN_QUIET_DEADLINE_MS. Only an open turn has them; every end clears both.
   *
   * Why `auth/required` and not `x-hh/turnProgress`: the Gateway counts a successful renewal as the running turn's
   * heartbeat (hicloud-cf-gw gateway.ts #onAuthRequired, Hightea 7b43d8ec: "a successful renewal is the running turn's
   * heartbeat. The idle deadline counts from the later of turn start and the last renewal"), and the reply post needs a
   * live token anyway. `x-hh/turnProgress` is the Gateway's own report to the workspace, not a host frame.
   */
  const armClocks = (turn: OpenTurn) => {
    clearClocks(turn)
    // #44360 P1: both clocks fire from timers, outside any caught chain, and the daemon has no uncaughtException
    // handler, so a throw in either would end the message bus for every seat. Each is said by name instead.
    const renew = (recheck: boolean) => {
      if (turns.get(turn.deliveryId) !== turn) return
      try {
        if (!turn.readChecked) {
          turn.readChecked = true
          if (!turn.touched && turn.state === "running") {
            let read: boolean | undefined
            try {
              if (!turn.ballId) throw new Error("missing wake request id")
              read = waker.wasRead(turn.seat, turn.ballId)
            } catch (error) {
              say(
                "error",
                "AHP_TURN_DEADLINE_FAILED",
                `delivery ${turn.deliveryId}: cannot check wake receipt, keeping the turn active: ${describe(error)}`,
              )
            }
            if (read === false) {
              endWithError(
                turn,
                "SEAT_DID_NOT_ANSWER",
                "SEAT_DID_NOT_ANSWER",
                `${turn.seat.seat} did not read wake ${turn.ballId} within ten minutes`,
              )
              return
            }
          }
        }
        // @cto pmr-1211-D (HIGH): a token is asked only for a seat that shows life, or the Gateway would keep a dead
        // seat's turn running for ever. Life is presence in Tribe, or a hightea.turn.end call for this delivery since
        // the last ask. @cto 8782f679 row 8: two missed reads SEAT_GONE_RECHECK_MS apart end the turn, never one.
        if (!turn.touched && roster.wakeOf(turn.seat, true) === "unwakable") {
          if (recheck) {
            endWithError(
              turn,
              "AHP_SEAT_GONE",
              "SEAT_UNREACHABLE",
              `${turn.seat.seat} left Tribe and has not ended the turn`,
            )
            return
          }
          turn.renew = timers.set(() => renew(true), SEAT_GONE_RECHECK_MS)
          say(
            "info",
            "AHP_SEAT_ABSENT",
            `delivery ${turn.deliveryId}: ${turn.seat.seat} is not in Tribe at the renewal ask; read again in ${String(SEAT_GONE_RECHECK_MS / 1_000)} s before the turn ends AHP_SEAT_GONE`,
          )
          return
        }
        turn.touched = false
        say(
          "info",
          "AHP_TOKEN_RENEW_ASKED",
          `delivery ${turn.deliveryId}: asked a fresh token for session ${turn.session}`,
        )
        turn.notify("auth/required", authRequired(turn.session, server.resource))
        turn.renewalAsked = true
      } catch (error) {
        say("error", "AHP_TOKEN_RENEW_FAILED", `delivery ${turn.deliveryId}: the renewal ask threw: ${describe(error)}`)
      }
      // The next ask is armed either way; the turn deadline still ends a turn whose renewals never land.
      turn.renew = timers.set(() => renew(false), TOKEN_RENEW_EVERY_MS)
    }
    turn.renew = timers.set(() => renew(false), TOKEN_RENEW_EVERY_MS)
    turn.deadline = timers.set(() => {
      if (turns.get(turn.deliveryId) !== turn) return
      try {
        renewalRefused(
          turn,
          `no fresh token came by the turn deadline (${String(TURN_QUIET_DEADLINE_MS / 60_000)} min)`,
        )
      } catch (error) {
        say(
          "error",
          "AHP_TURN_DEADLINE_FAILED",
          `delivery ${turn.deliveryId}: the turn deadline threw: ${describe(error)}`,
        )
      }
    }, TURN_QUIET_DEADLINE_MS)
  }

  const createSession = (params: unknown, ctx: HostContext) => {
    const session = isRecord(params) ? str(params.channel) : undefined
    const meta = isRecord(params) && isRecord(params._meta) ? params._meta : (ctx.meta ?? {})
    const memberId = str(meta.agentMemberId)
    const turnId = str(meta.turnId)
    if (session === undefined || memberId === undefined || turnId === undefined) {
      throw new HostRefusal(
        "OPERATION_SHAPE_INVALID",
        "createSession needs a channel, and _meta.agentMemberId and turnId",
      )
    }
    if (roster.byMember(memberId) === undefined) {
      say(
        "error",
        "AHP_SEAT_UNKNOWN",
        `createSession for member ${memberId}, which no seat holds (no Hightea binding, no seat-file memberId); refused, never routed to another seat`,
      )
      throw new HostRefusal("AGENT_NOT_MAPPED", `member ${memberId} is not a seat of this Tribe host`)
    }
    const known = sessions.get(session)
    if (known !== undefined && known.memberId !== memberId) {
      throw new HostRefusal("FOREIGN_SESSION", `session ${session} belongs to another member on this host`)
    }
    if (known === undefined) {
      const chat = chatOfSession(session)
      sessions.set(session, { session, chat, memberId })
      chats.set(chat, session)
    }
    // A repeat create (a lost answer replayed) hears `session/ready` again for the same session.
    ctx.notify("action", sessionReadyAction(session, turnId))
    return null
  }

  const subscribe = (params: unknown, ctx: HostContext) => {
    const channel = isRecord(params) ? str(params.channel) : undefined
    if (channel === undefined) throw new HostRefusal("OPERATION_SHAPE_INVALID", "subscribe needs a channel")
    const record = sessions.get(channel)
    if (record !== undefined) return sessionSnapshot(record.session, record.chat)
    const session = chats.get(channel)
    if (session !== undefined) {
      let running: string | undefined
      for (const turn of turns.values()) if (turn.chat === channel && turn.state !== "waking") running = turn.turnId
      return chatSnapshot(channel, running)
    }
    // The Gateway's member-removal read on reconnect (gateway.ts #reconcileMemberRemovals) of a session this host forgot.
    // Every turn is this connection's: a lost link or a restart ends each one and forgets its session, so nothing runs
    // or waits on a forgotten one, and the true answer is its chat (named from the session alone) holding nothing. The
    // answer records nothing. Any other read of an unknown channel is still FOREIGN_SESSION.
    if (typeof ctx.requestId === "string" && ctx.requestId.startsWith(MEMBER_REMOVAL_REQUEST_PREFIX)) {
      say(
        "info",
        "AHP_SESSION_FORGOTTEN",
        `a member-removal read of ${channel}, which this host no longer holds: nothing runs or waits on it`,
      )
      return CHAT_NAME.test(channel)
        ? chatSnapshot(channel, undefined)
        : sessionSnapshot(channel, chatOfSession(channel))
    }
    throw new HostRefusal("FOREIGN_SESSION", `${channel} is no session or chat this host holds now`)
  }

  const authenticate = (params: unknown) => {
    const target = isRecord(params) && isRecord(params.target) ? params.target : undefined
    const session = str(target?.session)
    const token = isRecord(params) ? params.token : undefined
    if (target?.kind !== "mcpServer" || session === undefined || typeof token !== "string") {
      throw new HostRefusal(
        "OPERATION_SHAPE_INVALID",
        "authenticate needs an mcpServer target with a session, and a token",
      )
    }
    if (
      target.customizationId !== server.customizationId ||
      (params as { resource?: unknown }).resource !== server.resource
    ) {
      throw new HostRefusal("OPERATION_SHAPE_INVALID", "authenticate aims at a server this host does not run")
    }
    const open = [...turns.values()].find((turn) => turn.session === session)
    if (token === "") {
      tokens.delete(session)
      if (open !== undefined) tokenRevoked(open)
      return null
    }
    if (!sessions.has(session)) {
      throw new HostRefusal("FOREIGN_SESSION", `session ${session} is not one this host holds now`)
    }
    tokens.set(session, token)
    if (open !== undefined) open.renewalAsked = false
    // A fresh token for a running turn is its renewal answered: the turn's deadline, and its ball's due, move with it.
    if (open !== undefined && open.state === "running") {
      armClocks(open)
      if (open.ballId !== undefined) {
        try {
          waker.redue(open.seat, open.ballId, now() + TURN_QUIET_DEADLINE_MS)
        } catch (error) {
          if (error instanceof WakeBallGone) {
            say(
              "error",
              "AHP_TURN_BALL_GONE",
              `delivery ${open.deliveryId}: ball ${open.ballId} kept no due: it was closed some other way than hightea.turn.end`,
            )
          } else {
            const why = error instanceof Error ? error.message : String(error)
            say(
              "error",
              "AHP_TURN_BALL_UNSETTLED",
              `delivery ${open.deliveryId}: ball ${open.ballId} kept its due: ${why}`,
            )
          }
        }
      }
    }
    return null
  }

  /**
   * #40107: the turn's thread, read once under the turn's own token (room-read.ts). Never throws and never waits past
   * ROOM_READ_TIMEOUT_MS: every failure is an outcome naming its code, which the ball carries while the wake goes on.
   */
  const readRoom = async (turn: OpenTurn): Promise<RoomReadOutcome> => {
    const reader = options.reader
    if (reader === undefined) {
      return { ok: false, code: "AHP_ROOM_READ_UNWIRED", detail: "this host has no room reader" }
    }
    const token = tokens.get(turn.session)
    if (token === undefined) {
      return { ok: false, code: "AHP_ROOM_READ_TOKEN_MISSING", detail: "no token came for the turn before its wake" }
    }
    let timer: unknown
    const late = new Promise<RoomReadOutcome>((resolve) => {
      timer = timers.set(
        () =>
          resolve({
            ok: false,
            code: "AHP_ROOM_READ_TIMEOUT",
            detail: `the read did not answer within ${String(ROOM_READ_TIMEOUT_MS)} ms`,
          }),
        ROOM_READ_TIMEOUT_MS,
      )
    })
    const read = reader.read(token).catch((error: unknown): RoomReadOutcome => ({
      ok: false,
      code: "AHP_ROOM_READ_FAILED",
      // Only the class: an exception can carry the URL.
      detail: `the read threw (${error instanceof Error ? error.name : "error"})`,
    }))
    try {
      return await Promise.race([read, late])
    } finally {
      timers.clear(timer)
    }
  }

  const listSessions = () => ({
    items: [...sessions.values()].map((record) => sessionRow(record.session, record.memberId, server)),
  })

  /** Who owns this host, or why that can't be told. Read only when an unsigned message of somebody else woke the seat. */
  const readOwner = async (
    { seat }: OpenTurn,
    { triggeringMessageIds: ids }: Record<string, unknown>,
    room: RoomReadOutcome,
  ): Promise<HostOwner> => {
    const asking = room.ok && Array.isArray(ids) ? room.messages.filter((message) => ids.includes(message.id)) : []
    if (!asking.some((message) => message.signed === undefined && message.authorMemberId !== seat.memberId)) {
      return { why: "not read" }
    }
    try {
      const memberId = await options.ownerMember?.()
      return memberId === undefined ? { why: "Hightea names no active member" } : { memberId }
    } catch (error) {
      return { why: error instanceof Error ? error.message : String(error) }
    }
  }

  // The Gateway freezes the triggers for this delivery. Later messages in the same room are unrelated.
  const checkTriggers = (
    { threadRef, seat, deliveryId }: OpenTurn,
    { triggeringMessageIds, triggering }: Record<string, unknown>,
    room: RoomReadOutcome,
    trustedKeys: readonly TrustedKey[],
    owner: HostOwner,
  ) => {
    const unsigned = (why: string) => ({ ok: false, code: "ASK_UNSIGNED", why }) as const
    const thread = threadOfRef(threadRef)
    if (thread === undefined || !options.workspaceId) {
      return unsigned("the team or thread needed to verify the trigger is missing")
    }
    if (
      !Array.isArray(triggeringMessageIds) ||
      triggeringMessageIds.length === 0 ||
      !triggeringMessageIds.every((id): id is string => str(id) !== undefined) ||
      new Set(triggeringMessageIds).size !== triggeringMessageIds.length
    ) {
      return unsigned("the wake has missing or invalid triggering message ids")
    }
    // #45796 (@fixer/hightea fb9e2cf5): the sender reads this line under their message, so it says plainly what failed.
    if (!room.ok) {
      return unsigned(
        `${seat.seat} couldn't read this chat to check your message, because the read failed (${room.code}), not because the chat is empty; please send it again`,
      )
    }
    const admitted: string[] = []
    if (triggering !== undefined && (!Array.isArray(triggering) || triggering.length !== triggeringMessageIds.length)) {
      return unsigned("the wake's envelopes do not match its triggers")
    }
    for (const [index, triggerId] of triggeringMessageIds.entries()) {
      const trigger = room.messages.find((message) => message.id === triggerId)
      if (trigger === undefined || trigger.authorMemberId === undefined) {
        return unsigned(`triggering message ${triggerId} is absent from the room read`)
      }
      if (triggering !== undefined) {
        const envelope: unknown = triggering[index]
        if (!isRecord(envelope) || envelope.id !== triggerId) return unsigned("the wake named a different message")
        if (
          trigger.signed === undefined &&
          (envelope.signed !== undefined ||
            envelope.verifiedMemberAskKeyId !== undefined ||
            envelope.verifiedComputerKeyId !== undefined)
        ) {
          return unsigned(`the room omitted the signature for message ${triggerId}`)
        }
      }
      if (trigger.signed === undefined) {
        if (trigger.authorMemberId === seat.memberId) continue
        if (!("memberId" in owner)) {
          return unsigned(`message ${triggerId} has no signature, and this host's owner is unknown: ${owner.why}`)
        }
        if (trigger.authorMemberId !== owner.memberId && trigger.authorOwnerId !== owner.memberId) {
          return unsigned(
            `message ${triggerId} has no signature, and its author ${trigger.authorMemberId} is neither this host's owner nor one of the owner's agents`,
          )
        }
        continue
      }
      if (trigger.signed === null) return unsigned(`message ${trigger.id} has an invalid signature envelope`)
      const check = checkSignedMessage(
        {
          id: triggerId,
          text: trigger.signedText ?? trigger.text,
          authorMemberId: trigger.authorMemberId,
          replyTo: trigger.replyTo ?? null,
          signed: trigger.signed,
        },
        {
          workspaceId: options.workspaceId,
          roomId: thread.roomId,
          keys: trustedKeys,
          nowMs: now(),
          seenDeliveries: acceptedSignedClients,
          deliveryId,
        },
      )
      if (!check.ok) return check
      admitted.push(trigger.signed.clientId)
    }
    return { ok: true, admitted } as const
  }

  /** The id-less wake (wake-notification@1). Every path answers the Gateway: an ack, a refusal, or a turn error. */
  const turnStarted = async (params: Record<string, unknown>, action: Record<string, unknown>, ctx: HostContext) => {
    const chat = str(params.channel)
    const clientSeq =
      typeof params.clientSeq === "number" && Number.isInteger(params.clientSeq) ? params.clientSeq : undefined
    const turnId = str(action.turnId)
    if (chat === undefined || clientSeq === undefined || turnId === undefined) {
      // Nothing to echo a refusal on: said here by name, and the Gateway's own deadline ends the attempt.
      say("error", "AHP_TURN_SHAPE_INVALID", "a chat/turnStarted came without its channel, clientSeq or turn id")
      return
    }
    const ids = { chat, turnId }
    const meta = isRecord(action._meta) ? action._meta : isRecord(params._meta) ? params._meta : {}
    const deliveryId = str(meta.deliveryId)
    const memberId = str(meta.agentMemberId)
    const threadRef = str(meta.threadRef)
    const reason = wakeReasonOf(meta.reason)
    if (deliveryId === undefined || memberId === undefined || threadRef === undefined) {
      say("error", "AHP_TURN_SHAPE_INVALID", `turn ${turnId} came without deliveryId, agentMemberId or threadRef`)
      ctx.notify("action", turnRefusedAction(ids, clientSeq, "OPERATION_SHAPE_INVALID"))
      return
    }
    const session = chats.get(chat)
    const record = session === undefined ? undefined : sessions.get(session)
    if (session === undefined || record === undefined || record.memberId !== memberId) {
      say(
        "info",
        "AHP_SESSION_UNKNOWN",
        `delivery ${deliveryId}: chat ${chat} is not one this host holds; refused FOREIGN_SESSION`,
      )
      ctx.notify("action", turnRefusedAction(ids, clientSeq, "FOREIGN_SESSION"))
      return
    }
    if (finished.has(deliveryId)) {
      say("info", "AHP_TURN_ENDED", `delivery ${deliveryId} already ended; refused a repeated wake`)
      ctx.notify("action", turnRefusedAction(ids, clientSeq, "WAKE_NOT_SENT"))
      return
    }
    const open = turns.get(deliveryId)
    if (open !== undefined && open.turnId === turnId) {
      // A re-sent wake after a lost acknowledgement: acknowledge again once it runs, never wake the seat twice.
      if (open.state !== "waking") ctx.notify("action", turnStartedAction(ids, clientSeq, open.startedAtMs))
      return
    }
    for (const other of turns.values()) {
      if (other.session === session) {
        say(
          "error",
          "AHP_TURN_BUSY",
          `delivery ${deliveryId}: session ${session} already runs delivery ${other.deliveryId}`,
        )
        ctx.notify("action", turnRefusedAction(ids, clientSeq, "WAKE_NOT_SENT"))
        return
      }
    }
    const startedAtMs = now()
    const seat = roster.byMember(memberId)
    if (seat === undefined) {
      say(
        "error",
        "AHP_SEAT_UNKNOWN",
        `delivery ${deliveryId}: member ${memberId} is no seat (no Hightea binding, no seat-file memberId)`,
      )
      ctx.notify("action", turnErrorAction(ids, 0, "AGENT_NOT_MAPPED", "AHP_SEAT_UNKNOWN"))
      return
    }
    if (roster.wakeOf(seat, ctx.linkUp()) === "unwakable") {
      say("error", "AHP_SEAT_UNREACHABLE", `delivery ${deliveryId}: seat ${seat.seat} is not connected to Tribe`)
      ctx.notify("action", turnErrorAction(ids, 0, "SEAT_UNREACHABLE", "AHP_SEAT_UNREACHABLE"))
      return
    }
    const turn: OpenTurn = {
      session,
      memberId,
      chat,
      turnId,
      deliveryId,
      threadRef,
      seat,
      clientSeq,
      startedAtMs,
      notify: ctx.notify,
      state: "waking",
    }
    turns.set(deliveryId, turn)
    const room = await readRoom(turn)
    const owner = await readOwner(turn, meta, room)
    if (turns.get(deliveryId) !== turn) {
      // Removed, revoked or forgotten while its room was read: no wake is stored, and nothing is acknowledged.
      say("info", "AHP_ROOM_READ_ABANDONED", `delivery ${deliveryId}: the turn ended while its room was read; no wake`)
      return
    }
    const dispatch = { deliveryId, retryable: false }
    if (options.trustedKeys !== undefined) {
      const check = checkTriggers(turn, meta, room, options.trustedKeys(), owner)
      if (!check.ok) {
        if (check.code === "ROOM_ASKS_UNTRUSTED") options.untrusted?.()
        endTracking(turn, check.code, false)
        say("error", check.code, `delivery ${deliveryId}: ${check.why}; wake refused`)
        ctx.notify("action", turnErrorAction(ids, Math.max(0, now() - startedAtMs), check.code, check.why))
        return
      }
      // Reserve the whole batch before awaiting storage. Success keeps it closed even if the link drops.
      for (const clientId of check.admitted) acceptedSignedClients.set(clientId, dispatch)
    } else if (!room.ok) {
      say(
        "error",
        "AHP_ROOM_READ_FAILED",
        `delivery ${deliveryId}: the room was not read (${room.code}: ${room.detail}); the wake goes on without it`,
      )
    }
    let ballId: string
    try {
      // The wake's one recipient is the seat the delivery names: the same addressing as before the room read.
      ballId = await waker.wake(
        seat,
        { session, chat, turnId, deliveryId, threadRef, ...(reason === undefined ? {} : { reason }), room },
        startedAtMs + TURN_QUIET_DEADLINE_MS,
      )
    } catch (error) {
      dispatch.retryable = true
      const why = error instanceof Error ? error.message : String(error)
      if (turns.get(deliveryId) === turn) turns.delete(deliveryId)
      say(
        "error",
        "AHP_SEAT_WAKE_FAILED",
        `delivery ${deliveryId}: Tribe did not store the wake for ${seat.seat}: ${why}`,
      )
      ctx.notify(
        "action",
        turnErrorAction(ids, Math.max(0, now() - startedAtMs), "SEAT_UNREACHABLE", "AHP_SEAT_WAKE_FAILED"),
      )
      return
    }
    turn.ballId = ballId
    // Removed or forgotten (link loss) while the wake was being stored: nothing is acknowledged for it, and its ball,
    // which exists only now, settles with the way it ended.
    if (turns.get(deliveryId) !== turn) {
      if (turn.endedAs !== undefined) settleBall(turn, ballId, turn.endedAs)
      return
    }
    turn.state = "running"
    armClocks(turn)
    armLong(turn)
    say(
      "info",
      "AHP_TURN_STARTED",
      `delivery ${deliveryId} turn ${turnId}: woke ${seat.seat} (${room.ok ? `room read, ${String(room.messages.length)} messages` : `room not read: ${room.code}`})`,
    )
    turn.notify("action", turnStartedAction(ids, clientSeq, startedAtMs))
  }

  /**
   * A removal the Gateway asks as a request (dispatchAction with an id).
   *
   * A seat's turn runs in its own pane and this host cannot interrupt it, so an owner Stop (`chat/turnCancelled` with
   * `cancelIfRunning`) is refused by name. A member removal carries no marker: the member's access is gone whatever
   * the pane does, so the host ends its own tracking of that turn, drops the token (any later reply post would be
   * refused anyway), and answers null, as an older host does. A queued removal (`chat/pendingMessageRemoved`, with or
   * without `cancelIfQueued`) is the same: this host never queues a wake, so null ("sent") is the whole answer.
   */
  const removal = (params: unknown, ctx: HostContext) => {
    const action = isRecord(params) && isRecord(params.action) ? params.action : undefined
    const type = action?.type
    if (type !== "chat/turnCancelled" && type !== "chat/pendingMessageRemoved") {
      throw new HostRefusal(
        "OPERATION_NOT_ALLOWLISTED",
        `dispatchAction ${String(type)} is not one this host takes as a request`,
      )
    }
    const turnId = type === "chat/turnCancelled" ? str(action?.turnId) : str(action?.id)
    if (turnId === undefined) throw new HostRefusal("OPERATION_SHAPE_INVALID", `${type} names no turn`)
    const meta =
      isRecord(params) && isRecord((params as { _meta?: unknown })._meta)
        ? (params as { _meta: Record<string, unknown> })._meta
        : (ctx.meta ?? {})
    if (type === "chat/turnCancelled" && meta.cancelIfRunning === true) throw turnCancelledRefusal(turnId)
    const turn = turnOfTurnId(turnId)
    if (turn !== undefined) {
      endTracking(turn, "AHP_TURN_REMOVED")
      say(
        "info",
        "AHP_TURN_REMOVED",
        `delivery ${turn.deliveryId}: the Gateway removed the turn (${type}); its token is gone`,
      )
      return null
    }
    // A running turn's removal comes after the Gateway revoked its token (gateway.ts revokeAgent), which already ended
    // it here, once. The removal only names why, so the seat's late finish hears it; nothing is settled a second time.
    const deliveryId = str(meta.deliveryId)
    if (deliveryId !== undefined && finished.get(deliveryId)?.outcome === "AHP_TOKEN_REVOKED") {
      finished.set(deliveryId, { outcome: "AHP_TURN_REMOVED", posted: false })
      say("info", "AHP_TURN_REMOVED", `delivery ${deliveryId}: the Gateway removed the turn (${type}) it had ended`)
    }
    return null
  }

  const dispatchRequest = (params: unknown, ctx: HostContext) => {
    const action = isRecord(params) && isRecord(params.action) ? params.action : undefined
    if (action?.type === "chat/turnStarted") {
      throw new HostRefusal(
        "OPERATION_NOT_ALLOWLISTED",
        "this host declares wake-notification@1: a wake comes with no id",
      )
    }
    return removal(params, ctx)
  }

  const dispatchNotification = async (params: unknown, ctx: HostContext) => {
    const action = isRecord(params) && isRecord(params.action) ? params.action : undefined
    if (!isRecord(params) || action?.type !== "chat/turnStarted") {
      throw new Error(`dispatchAction notification ${String(action?.type)} is not one this host reads`)
    }
    await turnStarted(params, action, ctx)
  }

  const finishTurn = async (request: FinishTurnRequest, outcome: TurnOutcome): Promise<FinishTurnResult> => {
    const turn = turns.get(request.deliveryId)
    if (turn === undefined || turn.state === "waking") {
      const prior = finished.get(request.deliveryId)
      const ended = prior?.outcome
      if (ended === "AHP_TURN_REMOVED") {
        throw new HostRefusal(
          "AHP_TURN_REMOVED",
          `delivery ${request.deliveryId} was removed by Hightea (its member was removed); nothing is posted`,
        )
      }
      if (ended === "AHP_TOKEN_REVOKED") {
        throw new HostRefusal(
          "AHP_TOKEN_REVOKED",
          `Hightea revoked delivery ${request.deliveryId}'s token, which ended its turn; nothing is posted`,
        )
      }
      // @cto pmr-1211-D MED 2: "already posted" only for a turn that did post; every other end is named as it was.
      if (prior?.posted === true) {
        throw new HostRefusal("AHP_REPLY_ALREADY_POSTED", `delivery ${request.deliveryId} already posted its reply`)
      }
      if (ended !== undefined) {
        const late = prior?.late
        const guidance =
          late && late.seat === request.caller
            ? `use your own room_post to reply in ${late.threadRef} if you still have access`
            : "nothing was posted for it, and its turn is over on this host"
        throw new HostRefusal("AHP_TURN_ENDED_UNPOSTED", `delivery ${request.deliveryId} ended ${ended}, ${guidance}`)
      }
      throw new HostRefusal(
        "AHP_TURN_UNKNOWN",
        `no open turn for delivery ${request.deliveryId} on this host (never started, or forgotten when the Gateway link dropped)`,
      )
    }
    if (request.caller !== turn.seat.seat) {
      throw new HostRefusal(
        "AHP_TURN_NOT_YOURS",
        `delivery ${request.deliveryId} was given to ${turn.seat.seat}, not ${request.caller}`,
      )
    }
    // The seat is alive and at work on this delivery, whatever its presence reads at the next renewal ask.
    turn.touched = true
    if (turn.state === "finishing") {
      throw new HostRefusal("AHP_REPLY_ALREADY_POSTED", `delivery ${request.deliveryId} is already ending`)
    }
    const ids = { chat: turn.chat, turnId: turn.turnId }
    let posted = false
    if (request.replyText !== undefined) {
      if (options.poster === undefined) {
        throw new HostRefusal(
          "AHP_REPLY_POST_UNWIRED",
          "this host has no route to post a reply; finish without replyText",
        )
      }
      if (request.replyText.trim() === "") {
        throw new HostRefusal("AHP_REPLY_EMPTY", "the reply is empty; omit replyText to post none")
      }
      const bytes = new TextEncoder().encode(request.replyText).byteLength
      if (bytes > REPLY_MAX_BYTES) {
        throw new HostRefusal(
          "AHP_REPLY_TOO_LARGE",
          `the reply is ${String(bytes)} bytes; a message is at most ${String(REPLY_MAX_BYTES)}`,
        )
      }
      const thread = threadOfRef(turn.threadRef)
      const token = tokens.get(turn.session)
      if (token === undefined) {
        throw new HostRefusal(
          "AHP_REPLY_TOKEN_MISSING",
          `the Gateway has not given delivery ${request.deliveryId} its token yet; try again shortly`,
        )
      }
      turn.state = "finishing"
      const result =
        thread === undefined
          ? { ok: false as const, code: "AHP_THREAD_REF_INVALID", detail: `${turn.threadRef} names no room thread` }
          : await options.poster.post({
              ...thread,
              authorMemberId: turn.memberId,
              deliveryId: turn.deliveryId,
              text: request.replyText,
              token,
            })
      if (!result.ok) {
        // One try, no retry loop: the turn ends with the door's code.
        endTracking(turn, `AHP_REPLY_POST_FAILED ${result.code}`)
        say("error", "AHP_REPLY_POST_FAILED", `delivery ${turn.deliveryId}: ${result.code}: ${result.detail}`)
        turn.notify(
          "action",
          turnErrorAction(ids, Math.max(0, now() - turn.startedAtMs), result.code, "AHP_REPLY_POST_FAILED"),
        )
        return { ended: "error", posted: false, code: result.code }
      }
      posted = true
      say("info", "AHP_REPLY_POSTED", `delivery ${turn.deliveryId}: the reply is in the thread`)
      // Ended another way while the post was in flight (link lost, token revoked): that end already answered the
      // Gateway and settled the ball.
      if (turns.get(turn.deliveryId) !== turn) {
        return { ended: "error", posted, code: turn.endedAs ?? "AHP_TURN_UNKNOWN" }
      }
    }
    turn.state = "finishing"
    endTracking(turn, posted ? `${outcome}, posted` : outcome, true, posted)
    const duration = Math.max(0, now() - turn.startedAtMs)
    if (outcome === "done") turn.notify("action", turnCompleteAction(ids, duration))
    else turn.notify("action", turnErrorAction(ids, duration, "AHP_TURN_FAILED", "AHP_TURN_FAILED"))
    say(
      "info",
      "AHP_TURN_ENDED",
      `delivery ${turn.deliveryId}: ${turn.seat.seat} finished (${outcome}${posted ? ", replied" : ""})`,
    )
    return { ended: outcome === "done" ? "complete" : "error", posted }
  }

  const linkChanged = (up: boolean) => {
    if (up) return
    if (sessions.size === 0 && turns.size === 0 && tokens.size === 0) return
    say(
      "info",
      "AHP_SESSIONS_DROPPED",
      `the Gateway link dropped: forgot ${String(sessions.size)} sessions, ${String(turns.size)} turns and their tokens`,
    )
    // Each open turn ends by name: its timers stop and its wake ball settles AHP_SESSIONS_DROPPED.
    for (const turn of turns.values()) endTracking(turn, "AHP_SESSIONS_DROPPED", false)
    turns.clear()
    tokens.clear()
    sessions.clear()
    chats.clear()
  }

  return {
    register(tables) {
      tables.capability({ capability: WAKE_CONTEXT, enabled: () => true })
      tables.capability({ capability: MEMBER_REMOVAL, enabled: () => true })
      tables.capability({
        capability: MEMBER_SIGNED_ASKS_CAPABILITY,
        enabled: () => !!options.workspaceId && options.trustedKeys !== undefined,
      })
      tables.method("createSession", createSession)
      tables.method("subscribe", subscribe)
      tables.method("authenticate", authenticate)
      tables.method("listSessions", listSessions)
      tables.method("dispatchAction", dispatchRequest)
      tables.notification("dispatchAction", dispatchNotification)
    },
    finishTurn,
    linkChanged,
    stats: () => ({ sessions: sessions.size, turns: turns.size, tokens: tokens.size }),
    ownsBall: (ballId) => [...turns.values()].some((turn) => turn.ballId === ballId),
    holds: (deliveryId) => (turns.has(deliveryId) ? "open" : finished.has(deliveryId) ? "ended" : undefined),
  }
}

/** What the default waker needs of the daemon's plugin api: its host requests (host-requests.ts). */
export interface TribeSend {
  readonly hostRequests?: HostRequests
}
export const WAKE_TOPIC = "hightea:delivery"
/**
 * The wake's sender: a named host identity, never a seat's name (@cto 1cc8d6ae), so the ball's requester is the host and
 * a seat's answer to it is recognisable as an answer to Hightea, which only {@link HIGHTEA_TURN_END_TOOL} gives.
 */
export const WAKE_SENDER = "@tribe-ahp-host"
/**
 * A `request`, because it is the type that wakes a pull seat's `tribe inbox-wait` and a push seat's channel alike
 * (`notify` wakes neither by default); the plan's condition 3 said notify for the retired relay rail.
 */
export const WAKE_TYPE = "request"
/** The settling answer's body, written as the seat: how the turn ended. */
export const ballSettleText = (outcome: string) => `hightea turn ended: ${outcome}`

/** The default waker: the wake row and its ball, stored in one commit by the daemon before this resolves. */
export function tribeSeatWaker(api: TribeSend): SeatWaker {
  const requests = (): HostRequests => {
    if (api.hostRequests === undefined) {
      throw new Error("this Tribe daemon offers plugins no host requests (TribeClientApi.hostRequests is absent)")
    }
    return api.hostRequests
  }
  return {
    wake(seat, ids, dueAtMs) {
      const requestId = randomUUID()
      requests().open({
        sender: WAKE_SENDER,
        owner: seat.seat,
        requestId,
        content: wakeLine(ids),
        topic: WAKE_TOPIC,
        summary: `Hightea turn ${ids.turnId} (delivery ${ids.deliveryId})`,
        dueAtMs,
      })
      return Promise.resolve(requestId)
    },
    wasRead(seat, ballId) {
      return requests().wasRead(ballId, seat.seat)
    },
    redue(seat, ballId, dueAtMs) {
      if (!requests().redue(ballId, seat.seat, dueAtMs)) throw new WakeBallGone(ballId)
    },
    settle(seat, ballId, outcome) {
      if (!requests().settleAs(ballId, seat.seat, ballSettleText(outcome))) throw new WakeBallGone(ballId)
    },
    settleLeftover(outcome) {
      const left = requests().openOf(WAKE_SENDER, WAKE_TOPIC)
      for (const ball of left) requests().settleAs(ball.requestId, ball.owner, ballSettleText(outcome))
      return left.length
    },
  }
}
