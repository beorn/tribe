/**
 * #44360 (@cto 1cc8d6ae, @cto/hightea f2cba55b): a plugin's own tracked requests, opened under a named host identity
 * and settled by the daemon on the owner's behalf.
 *
 * The ahp-host plugin wakes a seat with a `request` (topic hightea:delivery) whose ball lives exactly as long as the
 * Hightea turn: its due is the turn's own deadline, and every end of the turn settles it with a named outcome. The seat
 * never settles it with an ordinary reply (handlers.ts refuses that by name); the daemon writes the settling `response`
 * as the seat, naming the request, so the ball closes through the one settlement path every answer uses
 * (sendMessage → settleDirectReply), the journal records `answered` by the seat, and the wake row counts as read
 * (#43321 rule a).
 */
import type { TribeContext } from "./context.ts"
import { sendMessage } from "./messaging.ts"

export interface HostRequestOpen {
  /** The host identity the request is from, e.g. "@tribe-ahp-host". Never a seat's name. */
  readonly sender: string
  /** The seat that owns the ball. */
  readonly owner: string
  readonly requestId: string
  readonly content: string
  readonly topic: string
  readonly summary: string
  /** The ball's due, epoch ms. */
  readonly dueAtMs: number
}

export interface HostRequests {
  /** Store the request row and open its ball, in one commit, before returning. */
  open(request: HostRequestOpen): void
  /** Did the owner receive this request's body? Throws if the open request or its source is missing. */
  wasRead(requestId: string, owner: string): boolean
  /** Move an open ball's due. False when the ball is no longer open. */
  redue(requestId: string, owner: string, dueAtMs: number): boolean
  /**
   * Settle the ball as its owner: a `response` from `owner` naming `requestId`, addressed to the request's sender.
   * True when it closed the ball; false when the ball was already settled (nothing is written then).
   */
  settleAs(requestId: string, owner: string, content: string): boolean
  /** The balls still open from `sender` on `topic` (e.g. the ones a daemon restart left behind). */
  openOf(sender: string, topic: string): Array<{ requestId: string; owner: string }>
}

export function createHostRequests(ctx: TribeContext, now: () => number = Date.now): HostRequests {
  const openBall = ctx.db.prepare(
    "SELECT sender, message_id FROM pending_request WHERE request_id = ? AND recipient = ? AND request_kind = 'request'",
  )
  const topicOf = ctx.db.prepare("SELECT topic FROM messages WHERE id = ?")
  const readReceipt = ctx.db.prepare(`
    SELECT r.read_at IS NOT NULL AS seen FROM pending_request p
    JOIN messages m ON m.id = p.message_id AND m.recipient = p.recipient
    LEFT JOIN message_reads r ON r.recipient = p.recipient AND r.message_id = m.id
    WHERE p.request_id = ? AND p.recipient = ? AND p.request_kind = 'request'
  `)
  const moveDue = ctx.db.prepare("UPDATE pending_request SET expires_at = ? WHERE request_id = ? AND recipient = ?")
  const openFrom = ctx.db.prepare(
    `SELECT p.request_id AS request_id, p.recipient AS recipient FROM pending_request p
     JOIN messages m ON m.id = p.message_id
     WHERE p.sender = ? AND p.request_kind = 'request' AND m.topic = ?
     ORDER BY p.opened_at ASC`,
  )
  return {
    open(request) {
      const ttl = Math.max(1, request.dueAtMs - now())
      sendMessage(
        ctx,
        request.owner,
        request.content,
        "request",
        undefined,
        undefined,
        "direct",
        { delivery: "push", topic: request.topic, summary: request.summary, messageId: request.requestId },
        { expiresInMs: ttl },
        { sender: request.sender, senderRole: "daemon" },
      )
    },
    wasRead(requestId, owner) {
      const row = readReceipt.get(requestId, owner) as { seen: number } | null
      if (row === null) throw new Error(`no open request and source message for ${requestId} owned by ${owner}`)
      return row.seen === 1
    },
    redue(requestId, owner, dueAtMs) {
      return moveDue.run(dueAtMs, requestId, owner).changes === 1
    },
    settleAs(requestId, owner, content) {
      const ball = openBall.get(requestId, owner) as { sender: string; message_id: string } | null
      if (ball === null) return false
      const topic = (topicOf.get(ball.message_id) as { topic: string | null } | null)?.topic ?? undefined
      const sent = sendMessage(
        ctx,
        ball.sender,
        content,
        "response",
        undefined,
        undefined,
        "direct",
        { delivery: "pull", summary: content, ...(topic === undefined ? {} : { topic }) },
        { reply: requestId },
        { sender: owner, senderRole: "member" },
      )
      return (sent.tracker?.closed ?? 0) > 0
    },
    openOf(sender, topic) {
      return (openFrom.all(sender, topic) as Array<{ request_id: string; recipient: string }>).map((row) => ({
        requestId: row.request_id,
        owner: row.recipient,
      }))
    },
  }
}
