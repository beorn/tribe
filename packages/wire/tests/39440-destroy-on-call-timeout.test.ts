/**
 * @failure 39440 — a one-shot CLI whose daemon call timed out kept a live connection, so the daemon believed its
 *          mailbox read was still awaited and retired rows the CLI never printed (TRIBE_DAEMON_CALL_TIMEOUT on
 *          `cli_self_inbox_v1`, then the next read unread=0). A timed-out one-shot call must leave the caller
 *          visibly gone, while long-lived adapters and explicit long-poll deadlines keep their socket.
 * @level l1
 * @consumer `withCliDaemonClient` (every one-shot CLI, including `tribe inbox --consume`).
 * @testonly none.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Socket, createServer, type Server } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { connectToDaemon, type DaemonClient } from "../src/client.ts"
import { createLineParser } from "../src/parser.ts"
import { isRequest } from "../src/rpc.ts"

/** A daemon that accepts requests and answers nothing, so each call's own deadline owns the outcome. */
function spawnSilentDaemon(socketPath: string): Promise<{ server: Server; clients: Socket[] }> {
  const clients: Socket[] = []
  return new Promise((resolveServer) => {
    const server = createServer((socket) => {
      clients.push(socket)
      socket.on(
        "data",
        createLineParser((msg) => (isRequest(msg) ? undefined : undefined)),
      )
    })
    server.listen(socketPath, () => resolveServer({ server, clients }))
  })
}

describe("39440 — a timed-out one-shot call destroys its connection", () => {
  let tempDir: string
  let socketPath: string
  let server: Server | undefined
  let client: DaemonClient | undefined

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "tribe-39440-client-"))
    socketPath = join(tempDir, "tribe.sock")
  })

  afterEach(async () => {
    client?.close()
    client = undefined
    const closing = server
    server = undefined
    if (closing !== undefined) await new Promise<void>((done) => closing.close(() => done()))
    rmSync(tempDir, { recursive: true, force: true })
  })

  it("destroys the socket after a generic deadline expires when the caller opted in", async () => {
    const spawned = await spawnSilentDaemon(socketPath)
    server = spawned.server
    client = await connectToDaemon(socketPath, { callTimeoutMs: 40, destroyOnCallTimeout: true })

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await expect(client.call("cli_self_inbox_v1", { peek: false })).rejects.toMatchObject({
        code: "TRIBE_DAEMON_CALL_TIMEOUT",
      })
      expect(client.socket.destroyed).toBe(true)
      expect(warn.mock.calls).toEqual([
        [
          expect.stringMatching(/WARN tribe-client:client$/u),
          "cli_self_inbox_v1 timed out after 40ms; destroying the connection so the daemon sees the caller left",
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it("keeps a long-lived adapter's connection across one generic timeout (default unchanged)", async () => {
    const spawned = await spawnSilentDaemon(socketPath)
    server = spawned.server
    client = await connectToDaemon(socketPath, { callTimeoutMs: 40 })

    await expect(client.call("cli_self_inbox_v1", { peek: false })).rejects.toMatchObject({
      code: "TRIBE_DAEMON_CALL_TIMEOUT",
    })
    expect(client.socket.destroyed).toBe(false)
  })

  it("never destroys on a caller-supplied long-poll deadline, even when opted in", async () => {
    const spawned = await spawnSilentDaemon(socketPath)
    server = spawned.server
    client = await connectToDaemon(socketPath, { callTimeoutMs: 5_000, destroyOnCallTimeout: true })

    await expect(client.call("cli_inbox_wait", {}, { timeoutMs: 40 })).rejects.toMatchObject({
      code: "TRIBE_DAEMON_CALL_TIMEOUT",
    })
    expect(client.socket.destroyed).toBe(false)
  })
})
