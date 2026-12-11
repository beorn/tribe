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
 */
import { randomUUID } from "node:crypto"
import type {
  AhpSeat,
  AhpSessionCode,
  HostContext,
  HostTables,
  ReplyPoster,
  SeatRoster,
  SeatWaker,
  WakeIds,
} from "./contract.ts"
import { HostRefusal } from "./contract.ts"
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

/** Token life is 15 min (AGENT_TOKEN_TTL_MS); ask for a fresh one well before it lapses and before the 17 min deadline. */
export const TOKEN_RENEW_EVERY_MS = 10 * 60_000
/** Finished deliveries remembered, so a repeat finishTurn answers "already posted" instead of "unknown". */
const FINISHED_REMEMBERED = 512
/** The customization id this host names for its one Hightea server; the Gateway echoes it on `authenticate`. */
export const TRIBE_TOOLS_CUSTOMIZATION_ID = "tribe-ahp-host:/mcp/hightea"

export type TurnOutcome = "done" | "failed"
export interface FinishTurnRequest {
  /** The Tribe session name calling: it must be the seat the delivery's wake named. */
  readonly caller: string
  readonly deliveryId: string
  /** The seat's answer, posted in the thread under the turn's token. Absent: the turn ends with no reply. */
  readonly replyText?: string
}
export type FinishTurnResult =
  | { readonly ended: "complete" | "error"; readonly posted: boolean }
  | { readonly ended: "error"; readonly posted: false; readonly code: string }

export interface SessionHostOptions {
  readonly roster: SeatRoster
  readonly waker: SeatWaker
  /** Absent: a finishTurn with reply text is refused AHP_REPLY_POST_UNWIRED. */
  readonly poster?: ReplyPoster
  /** Where the Gateway aims each session's token: the MCP door the reply is posted to. */
  readonly toolsResource: string
  readonly log: LinkLog
  readonly timers?: LinkTimers
  readonly now?: () => number
}

export interface SessionHost {
  readonly register: (tables: HostTables) => void
  finishTurn(request: FinishTurnRequest, outcome: TurnOutcome): Promise<FinishTurnResult>
  /** The link's up/down observer: down forgets every session, turn and token. */
  linkChanged(up: boolean): void
  /** For tests and the status surface: counts only, never a token. */
  stats(): { sessions: number; turns: number; tokens: number }
}

interface SessionRecord {
  readonly session: string
  readonly chat: string
  readonly memberId: string
}

interface OpenTurn {
  readonly session: string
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
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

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
    return { roomId: decodeURIComponent(match[1]!), rootMessageId: decodeURIComponent(match[2]!) }
  } catch {
    return undefined
  }
}

/** The one line a seat is woken with: ids only (plan condition 3), never message text or a token. */
export function wakeLine(ids: WakeIds): string {
  return `hightea turn: thread ${ids.threadRef} delivery ${ids.deliveryId} turn ${ids.turnId} session ${ids.session}`
}

export function createSessionHost(options: SessionHostOptions): SessionHost {
  const { roster, waker, log } = options
  const timers = options.timers ?? realTimers
  const now = options.now ?? Date.now
  const server: HostToolsServer = { resource: options.toolsResource, customizationId: TRIBE_TOOLS_CUSTOMIZATION_ID }
  const sessions = new Map<string, SessionRecord>()
  const chats = new Map<string, string>()
  const turns = new Map<string, OpenTurn>()
  /** session → delivery token. Memory only (plan condition 5). */
  const tokens = new Map<string, string>()
  const finished = new Set<string>()

  const say = (level: "info" | "error", code: AhpSessionCode, text: string) => log[level](`ahp-host: ${code}: ${text}`)

  const turnOfTurnId = (turnId: string): OpenTurn | undefined => {
    for (const turn of turns.values()) if (turn.turnId === turnId) return turn
    return undefined
  }

  /** A turn's tracking and its token go together; the delivery is remembered as finished. */
  const endTracking = (turn: OpenTurn) => {
    if (turn.renew !== undefined) timers.clear(turn.renew)
    turn.renew = undefined
    if (turns.get(turn.deliveryId) === turn) turns.delete(turn.deliveryId)
    tokens.delete(turn.session)
    finished.add(turn.deliveryId)
    if (finished.size > FINISHED_REMEMBERED) finished.delete(finished.values().next().value!)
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
      say("error", "AHP_SEAT_UNKNOWN", `createSession for member ${memberId}, which no seat in the seat file names`)
      throw new HostRefusal("AGENT_NOT_MAPPED", `member ${memberId} is not a seat of this Tribe host`)
    }
    const known = sessions.get(session)
    if (known !== undefined && known.memberId !== memberId) {
      throw new HostRefusal("FOREIGN_SESSION", `session ${session} belongs to another member on this host`)
    }
    if (known === undefined) {
      const chat = `ahp-chat:/${randomUUID()}`
      sessions.set(session, { session, chat, memberId })
      chats.set(chat, session)
    }
    // A repeat create (a lost answer replayed) hears `session/ready` again for the same session.
    ctx.notify("action", sessionReadyAction(session, turnId))
    return null
  }

  const subscribe = (params: unknown) => {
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
    if (token === "") {
      tokens.delete(session)
      return null
    }
    if (!sessions.has(session))
      throw new HostRefusal("FOREIGN_SESSION", `session ${session} is not one this host holds now`)
    tokens.set(session, token)
    return null
  }

  const listSessions = () => ({
    items: [...sessions.values()].map((record) => sessionRow(record.session, record.memberId, server)),
  })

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
      say("error", "AHP_SEAT_UNKNOWN", `delivery ${deliveryId}: member ${memberId} is no seat in the seat file`)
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
    try {
      await waker.wake(seat, { session, chat, turnId, deliveryId, threadRef })
    } catch (error) {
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
    // Removed or forgotten (link loss) while the wake was being stored: nothing is acknowledged for it.
    if (turns.get(deliveryId) !== turn) return
    turn.state = "running"
    const renew = () => {
      if (turns.get(deliveryId) !== turn) return
      say("info", "AHP_TOKEN_RENEW_ASKED", `delivery ${deliveryId}: asked a fresh token for session ${session}`)
      turn.notify("auth/required", authRequired(session, server.resource))
      turn.renew = timers.set(renew, TOKEN_RENEW_EVERY_MS)
    }
    turn.renew = timers.set(renew, TOKEN_RENEW_EVERY_MS)
    say("info", "AHP_TURN_STARTED", `delivery ${deliveryId} turn ${turnId}: woke ${seat.seat}`)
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
      endTracking(turn)
      say(
        "info",
        "AHP_TURN_REMOVED",
        `delivery ${turn.deliveryId}: the Gateway removed the turn (${type}); its token is gone`,
      )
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
      if (finished.has(request.deliveryId)) {
        throw new HostRefusal("AHP_REPLY_ALREADY_POSTED", `delivery ${request.deliveryId} already ended on this host`)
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
      if (request.replyText.trim() === "")
        throw new HostRefusal("AHP_REPLY_EMPTY", "the reply is empty; omit replyText to post none")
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
          : await options.poster.post({ ...thread, deliveryId: turn.deliveryId, text: request.replyText, token })
      if (!result.ok) {
        // One try, no retry loop: the turn ends with the door's code.
        endTracking(turn)
        say("error", "AHP_REPLY_POST_FAILED", `delivery ${turn.deliveryId}: ${result.code}: ${result.detail}`)
        turn.notify(
          "action",
          turnErrorAction(ids, Math.max(0, now() - turn.startedAtMs), result.code, "AHP_REPLY_POST_FAILED"),
        )
        return { ended: "error", posted: false, code: result.code }
      }
      posted = true
      say("info", "AHP_REPLY_POSTED", `delivery ${turn.deliveryId}: the reply is in the thread`)
    }
    turn.state = "finishing"
    endTracking(turn)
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
    for (const turn of turns.values()) if (turn.renew !== undefined) timers.clear(turn.renew)
    turns.clear()
    tokens.clear()
    sessions.clear()
    chats.clear()
  }

  return {
    register(tables) {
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
  }
}

/** The default waker: one id-only Tribe row to the seat, stored synchronously by the daemon before this resolves. */
export interface TribeSend {
  send(
    recipient: string,
    content: string,
    type: string,
    beadId?: string,
    classification?: { delivery?: "push" | "pull"; topic?: string; summary?: string },
  ): void
}
export const WAKE_TOPIC = "hightea:delivery"
/**
 * A `request`, because it is the type that wakes a pull seat's `tribe inbox-wait` and a push seat's channel alike
 * (`notify` wakes neither by default); the plan's condition 3 said notify for the retired relay rail.
 */
export const WAKE_TYPE = "request"
export function tribeSeatWaker(api: TribeSend, type: string = WAKE_TYPE): SeatWaker {
  return {
    async wake(seat, ids) {
      api.send(seat.seat, wakeLine(ids), type, undefined, {
        delivery: "push",
        topic: WAKE_TOPIC,
        summary: `Hightea turn ${ids.turnId} (delivery ${ids.deliveryId})`,
      })
    },
  }
}
