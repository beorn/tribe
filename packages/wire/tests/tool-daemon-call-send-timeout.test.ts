/**
 * @failure A tribe.send whose daemon answers after the client's 10 s deadline reports "timed out ...; check
 *   Tribe daemon health before retrying", with no message_id, though the daemon often wrote the row late. The
 *   sender reads it as "not sent" and resends a duplicate, or gives up on a send that did land (#43396: four
 *   such sends landed on 2026-12-09 23:24-23:26 PST while each reported a timeout).
 * @level l1 — fake DaemonClient at the callTribeTool boundary both MCP adapters share.
 * @consumer @i/21-wire/43396-tribe-send-false-timeout; stdio + http MCP adapters via callTribeTool.
 * @testonly none
 */
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server, Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { createReconnectingClient, isDaemonCallTimeoutError, type DaemonClient } from "../src/client.ts"
import { CHAT_READ_TIMEOUT_MS } from "../../daemon/src/lib/ahp-host/chat-read.ts"
import { OWN_TURN_REQUEST_TIMEOUT_MS } from "../../daemon/src/lib/ahp-host/own-turn.ts"
import { CHAT_POST_CALL_TIMEOUT_MS, callTribeTool } from "../src/lib/tool-daemon-call.ts"
import { createLineParser } from "../src/parser.ts"
import { isRequest, makeResponse } from "../src/rpc.ts"

const SEND_ARGS = { to: "@chief", message: "hello", type: "notify", summary: "hi" }

function fakeClient(call: DaemonClient["call"]): DaemonClient {
  const socket = new Socket()
  return {
    call,
    notify: () => undefined,
    onNotification: () => undefined,
    close: () => socket.destroy(),
    socket,
  }
}

/** The client's own deadline error, as client.ts builds it (name + code are what classifiers read). */
function callTimeout(): Error {
  return Object.assign(
    new Error(
      'Request tribe.send timed out after 10000ms; check Tribe daemon health before retrying; stallSample={"pid":1}',
    ),
    { name: "DaemonCallTimeoutError", code: "TRIBE_DAEMON_CALL_TIMEOUT", method: "tribe.send", timeoutMs: 10000 },
  )
}

describe("callTribeTool chat post whose deadline passes before the daemon answers", () => {
  it("waits longer than the post's two daemon steps, and on a timeout says to read the room before posting again", async () => {
    const call = vi.fn().mockRejectedValue(callTimeout())
    const failure = (await callTribeTool(fakeClient(call), "hightea.chat.post", { roomId: "r-1", text: "hi" }).catch(
      (err: unknown) => err,
    )) as Error

    expect(call).toHaveBeenCalledTimes(1)
    expect(call.mock.calls[0]![2]).toEqual({ timeoutMs: CHAT_POST_CALL_TIMEOUT_MS })
    expect(CHAT_POST_CALL_TIMEOUT_MS).toBeGreaterThan(OWN_TURN_REQUEST_TIMEOUT_MS + CHAT_READ_TIMEOUT_MS)
    expect(isDaemonCallTimeoutError(failure)).toBe(true)
    expect(failure.message).toContain("may still have been posted: read the room r-1")
    expect(failure.message).not.toContain("check Tribe daemon health before retrying")
  })
})

describe("callTribeTool send whose deadline passes before the daemon answers (#43396)", () => {
  it("says the send may have landed and names the message_id the daemon received, without retrying", async () => {
    const call = vi.fn().mockRejectedValue(callTimeout())
    const failure = (await callTribeTool(fakeClient(call), "send", { ...SEND_ARGS }).catch(
      (err: unknown) => err,
    )) as Error & { messageId?: unknown }

    expect(call).toHaveBeenCalledTimes(1)
    const sentId = (call.mock.calls[0]![1] as Record<string, unknown>).message_id
    expect(typeof sentId).toBe("string")
    // Still the typed timeout every classifier recognises.
    expect(isDaemonCallTimeoutError(failure)).toBe(true)
    expect(failure.messageId).toBe(sentId)
    expect(failure.message).toContain("may still have been written")
    expect(failure.message).toContain(`tribe fetch --ids ${String(sentId)}`)
    expect(failure.message).toContain(`same message_id ${String(sentId)}`)
    expect(failure.message).not.toContain("check Tribe daemon health before retrying")
    // The stall evidence the client sampled is kept.
    expect(failure.message).toContain('stallSample={"pid":1}')
  })

  it("names a caller-supplied message_id, the one a late daemon write stores", async () => {
    const call = vi.fn().mockRejectedValue(callTimeout())
    const failure = (await callTribeTool(fakeClient(call), "send", {
      ...SEND_ARGS,
      message_id: "client-uuid-43396",
    }).catch((err: unknown) => err)) as Error & { messageId?: unknown }

    expect((call.mock.calls[0]![1] as Record<string, unknown>).message_id).toBe("client-uuid-43396")
    expect(failure.messageId).toBe("client-uuid-43396")
    expect(failure.message).toContain("tribe fetch --ids client-uuid-43396")
  })

  it("names the minted message_id on a recipient-list timeout so a resend dedupes (#44370)", async () => {
    const call = vi.fn().mockRejectedValue(callTimeout())
    const failure = (await callTribeTool(fakeClient(call), "send", { ...SEND_ARGS, to: ["@a", "@b"] }).catch(
      (err: unknown) => err,
    )) as Error & { messageId?: unknown }

    expect(call).toHaveBeenCalledTimes(1)
    const sentId = (call.mock.calls[0]![1] as Record<string, unknown>).message_id
    expect(typeof sentId).toBe("string")
    expect(isDaemonCallTimeoutError(failure)).toBe(true)
    expect(failure.messageId).toBe(sentId)
    expect(failure.message).toContain("may still have been written")
    expect(failure.message).toContain("tribe fetch --from")
    expect(failure.message).toContain(`same message_id ${String(sentId)}`)
    expect(failure.message).not.toContain("check Tribe daemon health before retrying")
  })

  it("through the real client, a daemon that stores the send and answers after the deadline: the error names that row's id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-send-late-"))
    const sock = join(dir, "daemon.sock")
    const stored: string[] = []
    let answered: (() => void) | undefined
    const lateAnswer = new Promise<void>((resolve) => {
      answered = resolve
    })
    const server: Server = createServer((socket: Socket) => {
      socket.on(
        "data",
        createLineParser((msg) => {
          if (!isRequest(msg)) return
          if (msg.method !== "tribe.send") {
            socket.write(makeResponse(msg.id, null))
            return
          }
          // The daemon commits the row at once but answers only after the client's 100 ms deadline.
          const id = String((msg.params as Record<string, unknown>).message_id)
          stored.push(id)
          setTimeout(() => {
            if (!socket.destroyed) socket.write(makeResponse(msg.id, { content: [{ type: "text", text: "{}" }] }))
            answered?.()
          }, 300)
        }),
      )
      socket.on("error", () => {})
    })
    await new Promise<void>((resolve) => {
      server.listen(sock, () => resolve())
    })
    const client = await createReconnectingClient({ socketPath: sock, noSpawn: true, callTimeoutMs: 100 })
    try {
      const failure = (await callTribeTool(client, "send", { ...SEND_ARGS }).catch((err: unknown) => err)) as Error & {
        messageId?: unknown
      }
      await lateAnswer

      expect(isDaemonCallTimeoutError(failure)).toBe(true)
      expect(stored).toHaveLength(1)
      expect(failure.messageId).toBe(stored[0])
      expect(failure.message).toContain(`tribe fetch --ids ${stored[0]}`)
      expect(failure.message).not.toContain("check Tribe daemon health before retrying")
    } finally {
      client.close()
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("leaves a daemon refusal that is not a timeout untouched", async () => {
    const refusal = new Error("tribe.send: invalid delivery - must be 'push' or 'pull'")
    const call = vi.fn().mockRejectedValue(refusal)
    await expect(callTribeTool(fakeClient(call), "send", { ...SEND_ARGS })).rejects.toBe(refusal)
    expect(refusal.message).toBe("tribe.send: invalid delivery - must be 'push' or 'pull'")
  })
})
