/**
 * @failure 44112 — the connect retry window is proven on a virtual clock, not wall-clock sleeps:
 *          one connectToDaemon call must keep retrying an absent socket past the old 6s bail
 *          when the caller asked for a wider window, and must still give up at the window it was
 *          given. The e2e CLI scenario could only observe this through a real 7-12s outage whose
 *          connect attempts were starved under load until the child timed out first.
 * @level l1
 * @consumer connectToDaemon callers that pass a readiness window wider than the daemon restart gap.
 * @testonly none.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Server, type Socket, createServer } from "node:net"
import { afterEach, describe, expect, it } from "vitest"

import { connectToDaemon } from "../src/client.ts"

describe("44112 — connect retry window on a virtual clock", () => {
  let tempDir: string | undefined
  let server: Server | undefined
  const sockets = new Set<Socket>()

  afterEach(async () => {
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    const closing = server
    server = undefined
    if (closing !== undefined) await new Promise<void>((done) => closing.close(() => done()))
    if (tempDir !== undefined) rmSync(tempDir, { recursive: true, force: true })
    tempDir = undefined
  })

  function harness(socketPath: string, appearAtVirtualMs: number) {
    const startedAt = Date.now()
    let virtualNow = startedAt
    let sleeps = 0
    let appeared = false
    const now = () => virtualNow
    const sleep = async (ms: number): Promise<void> => {
      sleeps += 1
      virtualNow += ms
      if (!appeared && virtualNow - startedAt >= appearAtVirtualMs) {
        appeared = true
        server = createServer((socket) => {
          sockets.add(socket)
          socket.on("close", () => sockets.delete(socket))
        })
        await new Promise<void>((resolveListen) => server?.listen(socketPath, () => resolveListen()))
      }
    }
    return { now, sleep, elapsed: () => virtualNow - startedAt, sleeps: () => sleeps }
  }

  it("keeps retrying within one call past 6s when the window is 25s and the socket appears at 8s", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "tribe-44112-window-"))
    const socketPath = join(tempDir, "tribe.sock")
    const clock = harness(socketPath, 8_000)

    const client = await connectToDaemon(socketPath, {
      callTimeoutMs: 30_000,
      connectRetryIntervalMs: 250,
      connectRetryWindowMs: 25_000,
      connectNowMs: clock.now,
      connectSleepMs: clock.sleep,
    })

    expect(client).toBeDefined()
    expect(clock.elapsed()).toBeGreaterThanOrEqual(8_000)
    expect(clock.sleeps()).toBeGreaterThanOrEqual(20)
    client.close()
  })

  it("gives up at the 6s window when the socket only appears at 8s", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "tribe-44112-window-"))
    const socketPath = join(tempDir, "tribe.sock")
    const clock = harness(socketPath, 8_000)

    await expect(
      connectToDaemon(socketPath, {
        callTimeoutMs: 30_000,
        connectRetryIntervalMs: 250,
        connectRetryWindowMs: 6_000,
        connectNowMs: clock.now,
        connectSleepMs: clock.sleep,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" })
    expect(clock.elapsed()).toBeLessThan(8_000)
  })
})
