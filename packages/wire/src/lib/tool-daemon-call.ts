import { randomUUID } from "node:crypto"

import {
  DAEMON_CALL_TIMEOUT_ADVICE,
  isClosedConnectionError,
  isDaemonCallTimeoutError,
  type DaemonClient,
} from "../client.ts"
import { oversizedMessageError } from "./send-validation.ts"
import {
  DEFAULT_INBOX_WAIT_READINESS_MS,
  DEFAULT_MCP_INBOX_WAIT_TIMEOUT_MS,
  deriveInboxWaitCallTimeoutMs,
  inboxWaitHostCutResult,
  MCP_INBOX_WAIT_HOST_CEILING_MS,
  parseInboxWaitResult,
  parseInboxWaitTimeoutMs,
  resolveInboxWaitControls,
} from "./inbox-wait-options.ts"

/** Bounded seam for the 28900 send retry; tests shrink both. */
export interface CallTribeToolOpts {
  readonly sendRetryDeadlineMs?: number
  readonly sendRetryDelayMs?: number
}

/**
 * #44350: the time a restart spends before the new daemon's readiness clock starts: the old daemon's stop, the
 * controller's respawn, and the client's own reconnect backoff (capped at 10 s, REGISTRATION_RETRY_CAP_MS).
 */
export const SEND_RETRY_RESTART_MARGIN_MS = 30_000
/**
 * #44350: a send keeps retrying a restarting daemon for wire's declared readiness window
 * (DEFAULT_INBOX_WAIT_READINESS_MS, the value wire's service declaration in hab.projects.ts gives Hab as
 * readyWithinMs) plus the restart margin: 25 s + 30 s = 55 s (@cto 2026-12-11). Derived, never restated, so the two
 * cannot drift. The former 8 s outlived a reconnect but not a restart: the 2026-12-11 19:17Z promotion restart left
 * the socket gone 57 s, and sends failed. A daemon still gone past this bound is not restarting, and the send fails
 * loud by name.
 */
export const SEND_RETRY_DEADLINE_MS = DEFAULT_INBOX_WAIT_READINESS_MS + SEND_RETRY_RESTART_MARGIN_MS
const SEND_RETRY_DELAY_MS = 250

/**
 * A chat post waits on two steps in the daemon, each up to 10 s: opening the seat's own turn, then Hightea's answer to
 * the post. The client's usual 10 s ends the call while the second step can still post, so the post gets the two steps
 * together plus room to answer.
 */
export const CHAT_POST_CALL_TIMEOUT_MS = 30_000

/**
 * A chat post whose deadline passes may still have been posted. The generic advice reads as "not posted" and a retry
 * posts twice where people read it, so the timeout says to read the room first. Code, name and class stay the
 * client's.
 */
function chatPostTimeoutMayHavePosted(err: unknown, roomId: unknown): unknown {
  if (!isDaemonCallTimeoutError(err)) return err
  const room = typeof roomId === "string" ? ` ${roomId}` : ""
  err.message =
    err.message.replace(DAEMON_CALL_TIMEOUT_ADVICE, "") +
    `; it may still have been posted: read the room${room} (hightea.chat.read op room) before posting again`
  return err
}

/**
 * #43396 & #44370: a send's deadline passing is not a refusal. The request was written, and a slow daemon can still
 * store it after the client stops waiting (four such sends landed on 2026-12-09 while each reported a timeout). The
 * generic "check Tribe daemon health before retrying" reads as "not sent" and invites a duplicate, so a send's
 * timeout says it may have landed and names the message_id the daemon received (a resend under it is deduped for both
 * single-recipient and recipient-list sends). Code, name and class stay the client's, so every timeout classifier still
 * recognises it.
 */
function sendTimeoutMayHaveLanded(err: unknown, messageId: string, isRecipientList: boolean): unknown {
  if (!isDaemonCallTimeoutError(err)) return err
  const base = err.message.replace(DAEMON_CALL_TIMEOUT_ADVICE, "")
  err.message = isRecipientList
    ? `${base}; it may still have been written: check your sent history (tribe fetch --from <your seat>) before ` +
      `resending, and resend only under the same message_id ${messageId} (the daemon dedupes it)`
    : `${base}; it may still have been written: check with tribe fetch --ids ${messageId} before resending, ` +
      `and resend only under the same message_id ${messageId} (the daemon dedupes it)`
  return Object.assign(err, { messageId })
}

/**
 * 28900 & #44370 (NO SILENT ERRORS): a tribe.send whose connection closes mid-send
 * must not vanish. Retry until the reconnect installs its successor, always
 * under ONE client message_id — minted here only when the caller omitted
 * one, so a caller-supplied blank or malformed id still reaches the daemon's
 * own invalid-id refusal — so a first write that did commit before the
 * socket died dedupes daemon-side (both single-recipient and recipient-list
 * sends) instead of duplicating, and the returned daemon result (id/deliveries,
 * deduplicated or fresh) is itself the read-back proof of durable acceptance.
 * The retry window is REAL elapsed time from the first closed rejection: each
 * retry carries the remaining time as its per-call timeout and the delay is
 * capped to what remains, so no attempt outlives the bound (timeouts themselves
 * stay non-retryable; one raised BY the bound ends the window). Past the bound
 * the truth is UNKNOWN acceptance — the first write may have committed — so the
 * thrown error says so and carries the message_id for the caller's own deduping
 * retry; both adapters surface it as isError. The closed-connection predicates
 * live in client.ts beside their throw sites (M2).
 */
async function callSendWithClosedConnectionRetry(
  client: DaemonClient,
  method: string,
  args: Record<string, unknown>,
  messageId: string,
  opts: CallTribeToolOpts,
  isRecipientList: boolean,
): Promise<unknown> {
  const deadlineMs = opts.sendRetryDeadlineMs ?? SEND_RETRY_DEADLINE_MS
  const delayMs = opts.sendRetryDelayMs ?? SEND_RETRY_DELAY_MS
  let firstClosedAt: number | undefined
  let lastError: unknown
  for (;;) {
    const remainingMs = firstClosedAt === undefined ? undefined : deadlineMs - (Date.now() - firstClosedAt)
    if (remainingMs !== undefined && remainingMs <= 0) break
    try {
      return await client.call(method, args, remainingMs === undefined ? undefined : { timeoutMs: remainingMs })
    } catch (err) {
      // The bound's own per-call timeout ends the window; a timeout on the
      // first attempt is not retried and says it may have landed (#43396);
      // every other non-closed refusal propagates untouched.
      if (firstClosedAt !== undefined && isDaemonCallTimeoutError(err)) {
        lastError = err
        break
      }
      if (!isClosedConnectionError(err)) throw sendTimeoutMayHaveLanded(err, messageId, isRecipientList)
      lastError = err
      firstClosedAt ??= Date.now()
      const leftMs = deadlineMs - (Date.now() - firstClosedAt)
      if (leftMs <= 0) break
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(delayMs, leftMs))
      })
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError)
  throw new Error(
    `tribe.send not durably accepted within ${deadlineMs}ms of the closed connection: stop_reason=${reason}; ` +
      `it may have been written; retry under message_id ${messageId}`,
  )
}

/** Forward one MCP tool, refusing inbox waits that the host cannot preserve. */
export async function callTribeTool(
  client: DaemonClient,
  name: string,
  args: Record<string, unknown>,
  opts: CallTribeToolOpts = {},
): Promise<unknown> {
  const method = `tribe.${name}`
  if (name === "send" && typeof args.message === "string") {
    const error = oversizedMessageError(args.message)
    if (error !== null) {
      const structuredContent = { error }
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        structuredContent,
      }
    }
  }
  if (name === "send") {
    // Mint only when omitted: a supplied blank/malformed id must reach the
    // daemon's own invalid-id refusal, never be silently normalized. Applies to
    // both single-recipient and recipient-list sends (#44370).
    const messageId = args.message_id === undefined ? randomUUID() : String(args.message_id)
    const withId = args.message_id === undefined ? { ...args, message_id: messageId } : args
    return callSendWithClosedConnectionRetry(client, method, withId, messageId, opts, Array.isArray(args.to))
  }
  if (name === "hightea.chat.post") {
    return client
      .call(method, args, { timeoutMs: CHAT_POST_CALL_TIMEOUT_MS })
      .catch((err: unknown) => {
        throw chatPostTimeoutMayHavePosted(err, args.roomId)
      })
  }
  if (name !== "inbox.wait") return client.call(method, args)

  const requestedMs = parseInboxWaitTimeoutMs(args.timeout_ms ?? args.timeoutMs, DEFAULT_MCP_INBOX_WAIT_TIMEOUT_MS)
  if (requestedMs >= MCP_INBOX_WAIT_HOST_CEILING_MS) {
    const structuredContent = inboxWaitHostCutResult(requestedMs)
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    }
  }

  const controls = resolveInboxWaitControls({ ...args, timeout_ms: requestedMs })
  const payload: Record<string, unknown> = {
    ...args,
    timeout_ms: controls.timeoutMs,
  }
  delete payload.timeoutMs
  delete payload.wake_on_correlated_reply
  delete payload.wakeOnCorrelatedReply
  if (controls.wakeOnCorrelatedReply) payload.wake_on_correlated_reply = true
  const result = await client.call(method, payload, { timeoutMs: deriveInboxWaitCallTimeoutMs(controls.timeoutMs) })
  const structuredContent = parseInboxWaitResult(result)
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  }
}
