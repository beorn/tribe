/**
 * #44360 lane 1: the seat's reply, posted through Hightea's MCP door under the turn's delivery token (F4 route,
 * @cto/hightea 025a9cf1 and 17082f79).
 *
 * One `tools/call room_post` to `<origin>/w/<workspaceId>` with the headers ahpd-ext-hi's house call sends (house.ts
 * houseHeaders) and the arguments its MCP face sends for a turn reply (mcp-server.ts room_post: roomId, text,
 * deliveryId, replyId = deliveryId, sig, plus `idempotency-key: <deliveryId>`). Exactly one try: no retry, because a post
 * that reached the room and lost its answer must not be posted twice. The token goes only into the Authorization
 * header; no line here logs a header, a body or the answer's text.
 */
import type { ReplyPost, ReplyPostOutcome, ReplyPoster } from "./contract.ts"
import type { InstallationSigner } from "./frames.ts"

/** The room's own limit on a message body (hicloud-cf-chat wire.ts MAX_BODY_BYTES); the host refuses past it first. */
export const REPLY_MAX_BYTES = 40 * 1024
/** One post's bound (ahpd-ext-hi HOUSE_CALL_TIMEOUT_MS). */
export const REPLY_POST_TIMEOUT_MS = 60_000

export type ReplyFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{
  readonly ok: boolean
  readonly status: number
  text(): Promise<string>
}>

export interface McpReplyPosterOptions {
  /** The team's Hightea origin, as the join stored it. */
  readonly origin: string
  readonly workspaceId: string
  readonly installation: () => InstallationSigner
  readonly fetch?: ReplyFetch
  readonly timeoutMs?: number
}

/** The MCP door for one workspace (ahpd-ext-hi commands.ts mcpUrl). */
export function mcpDoorUrl(origin: string, workspaceId: string): string {
  return new URL(`/w/${encodeURIComponent(workspaceId)}`, origin).href
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The door answers JSON (enableJsonResponse); a streamable-HTTP answer is read from its last `data:` line. */
export function readAnswer(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    const data = text
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .at(-1)
    if (data === undefined) return undefined // silent-fallback-allow: each caller refuses no answer by name (AHP_REPLY_POST_UNREADABLE, AHP_ROOM_READ_UNREADABLE)
    try {
      return JSON.parse(data)
    } catch {
      return undefined // silent-fallback-allow: each caller refuses no answer by name (AHP_REPLY_POST_UNREADABLE, AHP_ROOM_READ_UNREADABLE)
    }
  }
}

/** A code the door named: a JSON-RPC error's code, a refused bearer's `{error, code}`, or a tool error's `CODE: …`. */
export function doorCode(answer: unknown): string | undefined {
  if (!isRecord(answer)) return undefined
  const error = answer.error
  if (isRecord(error) && (typeof error.code === "string" || typeof error.code === "number")) return String(error.code)
  if (typeof answer.code === "string" || typeof answer.code === "number") return String(answer.code)
  const result = answer.result
  if (isRecord(result) && result.isError === true && Array.isArray(result.content)) {
    const first: unknown = (result.content as unknown[])[0]
    const text = isRecord(first) && typeof first.text === "string" ? first.text : ""
    return /^([A-Z][A-Z0-9_]{1,63}):/u.exec(text)?.[1]
  }
  return undefined
}

/** Hightea's signedPostBytes v1. Field order is part of the signature, checked against @hi/ahp-ext. */
function signReply(options: McpReplyPosterOptions, reply: ReplyPost) {
  const signer = options.installation()
  const createdAt = new Date().toISOString()
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      workspaceId: options.workspaceId,
      roomId: reply.roomId,
      rootMessageId: reply.rootMessageId,
      authorMemberId: reply.authorMemberId,
      clientId: reply.deliveryId,
      body: reply.text,
      attachmentIds: [],
      createdAt,
    }),
  )
  return { keyId: signer.keyId, createdAt, signature: Buffer.from(signer.sign(bytes)).toString("base64url") }
}

export function createMcpReplyPoster(options: McpReplyPosterOptions): ReplyPoster {
  const url = mcpDoorUrl(options.origin, options.workspaceId)
  const send: ReplyFetch = options.fetch ?? ((target, init) => fetch(target, init))
  const timeoutMs = options.timeoutMs ?? REPLY_POST_TIMEOUT_MS
  return {
    async post(reply: ReplyPost): Promise<ReplyPostOutcome> {
      if (!reply.authorMemberId) {
        return { ok: false, code: "AHP_REPLY_MEMBER_MISSING", detail: "the turn has no bound author" }
      }
      let sig
      try {
        sig = signReply(options, reply)
      } catch {
        return { ok: false, code: "AHP_REPLY_SIGN_FAILED", detail: "the host could not sign its reply" }
      }
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "room_post",
          arguments: {
            roomId: reply.roomId,
            text: reply.text,
            deliveryId: reply.deliveryId,
            replyId: reply.deliveryId,
            sig,
          },
        },
      })
      const headers = {
        authorization: `Bearer ${reply.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "idempotency-key": reply.deliveryId,
      }
      let status: number
      let ok: boolean
      let text: string
      try {
        const response = await send(url, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) })
        status = response.status
        ok = response.ok
        text = await response.text()
      } catch (error) {
        const name = isRecord(error) && typeof error.name === "string" ? error.name : ""
        if (name === "TimeoutError" || name === "AbortError") {
          return {
            ok: false,
            code: "AHP_REPLY_POST_TIMEOUT",
            detail: `the door did not answer within ${String(timeoutMs)} ms`,
          }
        }
        // The exception can carry the URL; only its class is said.
        return {
          ok: false,
          code: "AHP_REPLY_POST_UNREACHABLE",
          detail: `the door could not be reached (${name || "error"})`,
        }
      }
      const answer = readAnswer(text)
      const code = doorCode(answer)
      if (!ok) {
        return {
          ok: false,
          code: code ?? `HTTP_${String(status)}`,
          detail: `the door refused the post with HTTP ${String(status)}`,
        }
      }
      if (answer === undefined) {
        return {
          ok: false,
          code: "AHP_REPLY_POST_UNREADABLE",
          detail: `the door answered HTTP ${String(status)} with no JSON`,
        }
      }
      if (code !== undefined) return { ok: false, code, detail: "the door refused the post" }
      if (!isRecord(answer) || !isRecord(answer.result)) {
        return { ok: false, code: "AHP_REPLY_POST_UNREADABLE", detail: "the door's answer carried no tool result" }
      }
      if (answer.result.isError === true) {
        return { ok: false, code: "AHP_REPLY_POST_FAILED", detail: "the door answered a tool error with no code" }
      }
      return { ok: true }
    },
  }
}
