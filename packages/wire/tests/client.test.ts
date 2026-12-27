import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Socket, createServer, type Server } from "node:net"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  connectExisting,
  connectOrStart,
  createReconnectingClient,
  connectToDaemon,
  type ConnectToDaemonOpts,
  type DaemonClient,
  spawnStandaloneDaemonSupervisor,
  waitForSocketAlive,
} from "../src/client.ts"
import { createLineParser } from "../src/parser.ts"
import { isRequest, makeError, makeNotification, makeResponse, type JsonRpcRequest } from "../src/rpc.ts"
import { callTribeTool } from "../src/lib/tool-daemon-call.ts"
import { withDaemonCall } from "../src/util.ts"

/** Extra connect latency for the late-connect timeout case; other tests keep 0. */
let connectDelayMs = 0
let delayedClient: DaemonClient | undefined

const originalSocketConnect = Socket.prototype.connect
Socket.prototype.connect = function (this: Socket, ...args: any[]) {
  if (connectDelayMs > 0) {
    delayedClient = { socket: this } as unknown as DaemonClient
    setTimeout(() => {
      originalSocketConnect.apply(this, args as any)
    }, connectDelayMs)
    return this
  }
  return originalSocketConnect.apply(this, args as any)
}

afterAll(() => {
  Socket.prototype.connect = originalSocketConnect
})

/** errno-tagged error, like the ones node:net throws on connect failures. */
function errno(code: string): Error {
  return Object.assign(new Error(code), { code })
}

/** Minimal stand-in for a connected client (the retry helpers only check truthiness). */
const FAKE_CLIENT = {
  call: async () => null,
  notify: () => {},
  onNotification: () => {},
  close: () => {},
  socket: {},
} as unknown as DaemonClient

/**
 * Spin up a tiny in-memory daemon that echoes calls and pushes notifications.
 * No file paths, no process spawn — just a Unix domain socket server.
 */
function spawnFakeDaemon(
  socketPath: string,
  handleRequest?: (request: JsonRpcRequest, socket: Socket) => void,
): Promise<{ server: Server; clients: Socket[] }> {
  const clients: Socket[] = []
  return new Promise((resolveServer) => {
    const server = createServer((socket) => {
      clients.push(socket)
      const parse = createLineParser((msg) => {
        if (isRequest(msg)) {
          if (handleRequest) {
            handleRequest(msg, socket)
          } else if (msg.method === "echo") {
            socket.write(makeResponse(msg.id, { echoed: msg.params }))
          } else if (msg.method === "fragmented") {
            const response = Buffer.from(makeResponse(msg.id, { echoed: msg.params }))
            // Deliberately split the final UTF-8 code point across writes.
            const split = response.lastIndexOf(Buffer.from("🌍")) + 1
            socket.write(response.subarray(0, split))
            setImmediate(() => socket.write(response.subarray(split)))
          } else if (msg.method === "slow") {
            setTimeout(() => socket.write(makeResponse(msg.id, { delayed: true })), 30)
          } else if (msg.method === "never") {
            // Intentionally leave the request pending so the client deadline
            // owns the outcome.
          } else if (msg.method === "ping") {
            socket.write(makeResponse(msg.id, { pong: true }))
            socket.write(makeNotification("pushed", { from: "ping" }))
          } else if (msg.method === "closeWithoutResponse") {
            socket.end()
          } else {
            socket.write(makeResponse(msg.id, null))
          }
        }
      })
      socket.on("data", parse)
      socket.on("error", () => {
        /* ignore */
      })
    })
    server.listen(socketPath, () => resolveServer({ server, clients }))
  })
}

describe("connectToDaemon", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-client-"))
  })

  afterEach(() => {
    connectDelayMs = 0
    rmSync(tmpDir, { recursive: true, force: true })
  })

  /**
   * @failure Temporary pre-business identity refusals either abandon a recoverable call or replay changed data.
   * @level l2
   * @consumer DaemonClient.call over its existing native socket
   * Ordinary echo/reconnect tests never return the exact typed refusal or mutate params between attempts.
   */
  // #38914/#30030: a loaded host's verdict landed after up to 10.6 s (p95 2.75 s); one re-ask covered ~2.25 s, so the
  // "verified after 2 refusals" row is the recurrence: a verdict the daemon has cached by the third ask must succeed.
  it.each([
    ["verified after 1 refusal", 1],
    ["verified after 2 refusals", 2],
    ["undecided until the deadline", Number.POSITIVE_INFINITY],
  ] as const)(
    "re-asks identity-undecided until the call deadline with frozen params and new RPC ids: %s",
    async (_label, refusals) => {
      const verdict = Number.isFinite(refusals) ? "verified" : "undecided"
      const sock = join(tmpDir, "d.sock")
      const requests: JsonRpcRequest[] = []
      const params = { message_id: "stable-message", nested: { content: "original" } }
      const { server, clients } = await spawnFakeDaemon(sock, (request, socket) => {
        requests.push(request)
        if (requests.length <= refusals) {
          socket.write(
            makeError(request.id, -32003, "temporary identity refusal", {
              kind: "unauthenticated",
              reason: "identity-undecided",
            }),
          )
          params.message_id = "changed-message"
          params.nested.content = "changed"
        } else socket.write(makeResponse(request.id, { sent: true }))
      })
      let client: DaemonClient | undefined
      try {
        client = await connectToDaemon(sock)
        const result = client.call("send", params, { timeoutMs: 2_000 })
        if (verdict === "verified") await expect(result).resolves.toEqual({ sent: true })
        else {
          await expect(result).rejects.toMatchObject({ code: -32003, data: { reason: "identity-undecided" } })
          // The final refusal names its asks and wait (@cto d27b3068).
          await expect(result).rejects.toThrow(/^identity undecided after \d+ asks over \d+\.\d s: /)
        }
        // Verified: exactly the refusals plus the answered ask. Undecided: re-asked every 250 ms inside the 2 s budget.
        if (verdict === "verified") expect(requests).toHaveLength(refusals + 1)
        else expect(requests.length).toBeGreaterThanOrEqual(3)
        expect(clients).toHaveLength(1)
        expect(new Set(requests.map(({ id }) => id)).size).toBe(requests.length)
        for (const sent of requests) {
          expect(sent.params).toEqual({ message_id: "stable-message", nested: { content: "original" } })
        }
      } finally {
        client?.close()
        for (const socket of clients) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  /**
   * @failure #38914: under load the verdict lands 2.75 s (p95) to 10.6 s (max) after the first ask; a client that stops
   * re-asking before its own deadline fails a call the daemon could have answered from its verdict cache.
   * @level l2
   * @consumer DaemonClient.call within a 10 s call (@cto d27b3068: verdicts at 2.75 s and 9 s are accepted)
   */
  it.each([2_750, 9_000])(
    "accepts a verdict that lands %i ms after the first ask within a 10 s call",
    async (landsAfterMs) => {
      const sock = join(tmpDir, "d.sock")
      let firstAt: number | undefined
      let asks = 0
      const { server, clients } = await spawnFakeDaemon(sock, (request, socket) => {
        asks++
        firstAt ??= Date.now()
        if (Date.now() - firstAt < landsAfterMs) {
          socket.write(
            makeError(request.id, -32003, "temporary identity refusal", {
              kind: "unauthenticated",
              reason: "identity-undecided",
            }),
          )
        } else socket.write(makeResponse(request.id, { registered: true }))
      })
      const client = await connectToDaemon(sock)
      try {
        await expect(client.call("register", {}, { timeoutMs: 10_000 })).resolves.toEqual({ registered: true })
        // Backoff 250, 500, then 1 s steps: bounded asks, never a tight loop.
        expect(asks).toBeLessThanOrEqual(Math.ceil(landsAfterMs / 1_000) + 3)
      } finally {
        client.close()
        for (const socket of clients) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
    15_000,
  )

  /** @failure Generic authentication/registration errors are retried as if definitely pre-business.
   * @level l2 @consumer DaemonClient.call; existing errors have no structured identity envelope. */
  it.each([
    { code: -32002, data: { kind: "unauthenticated", reason: "identity-undecided" } },
    // #30030: the register refusal's own shape is re-asked for `register` only; any other call carrying it stays terminal.
    { code: -32003, data: { kind: "identity-undecided" }, method: "tribe.members" },
    { code: -32003, data: { kind: "other", reason: "identity-undecided" } },
    { code: -32003, data: { kind: "unauthenticated", reason: "identity-contradicted" } },
    // Decided denies are never re-asked (@cto d27b3068).
    { code: -32003, data: { kind: "unauthenticated", reason: "identity-sid-mismatch" } },
    { code: -32003, data: { kind: "unauthenticated", reason: "identity-verifier-fault" } },
  ] as Array<{ code: number; data: Record<string, unknown>; method?: string }>)(
    "keeps nonmatching identity errors terminal: $code $data $method",
    async ({ code, data, method }) => {
      const sock = join(tmpDir, "d.sock")
      let attempts = 0
      const { server, clients } = await spawnFakeDaemon(sock, (request, socket) => {
        attempts++
        socket.write(makeError(request.id, code, "identity-undecided", data))
      })
      const client = await connectToDaemon(sock)
      try {
        await expect(client.call(method ?? "register", {}, { timeoutMs: 1_000 })).rejects.toMatchObject({ code, data })
        expect(attempts).toBe(1)
      } finally {
        client.close()
        for (const socket of clients) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  /** @failure An undecided REGISTER is refused outright while a one-shot caller waits for the same verdict (#30030:
   * 26 register refusals in a day, all of this shape, after #38914 re-asked only the one-shot shape).
   * @level l2 @consumer DaemonClient.call("register"); with-dispatcher.ts refuses an undecided register with
   * {kind: "identity-undecided"} before registering anything. */
  it("re-asks a register refused as identity-undecided and registers once the verdict lands", async () => {
    const sock = join(tmpDir, "d.sock")
    const ids: Array<number | string> = []
    const { server, clients } = await spawnFakeDaemon(sock, (request, socket) => {
      ids.push(request.id)
      if (ids.length < 3) {
        socket.write(
          makeError(request.id, -32003, "register refused: the identity verdict is undecided; retry", {
            kind: "identity-undecided",
          }),
        )
        return
      }
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { registered: true } })}\n`)
    })
    const client = await connectToDaemon(sock)
    try {
      await expect(client.call("register", { name: "x" }, { timeoutMs: 5_000 })).resolves.toEqual({ registered: true })
      expect(ids).toHaveLength(3)
      expect(new Set(ids).size).toBe(3)
    } finally {
      client.close()
      for (const socket of clients) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  /**
   * @failure Retrying loses close ownership, extends a deadline, or misreports an active unknown outcome as a refusal.
   * @level l2
   * @consumer DaemonClient.call
   * Generic timeout tests never cross the refusal→delay→active-retry boundary.
   */
  it.each(["close", "short deadline", "late wake", "unanswered retry"])(
    "preserves logical-call settlement during %s",
    async (ending) => {
      const sock = join(tmpDir, "d.sock")
      let attempts = 0
      let client: DaemonClient | undefined
      let clock: ReturnType<typeof vi.spyOn> | undefined
      let lateResponse: ReturnType<typeof setTimeout> | undefined
      const { server, clients } = await spawnFakeDaemon(sock, (request, socket) => {
        attempts++
        if (attempts === 1) {
          socket.write(
            makeError(request.id, -32003, "temporary identity refusal", {
              kind: "unauthenticated",
              reason: "identity-undecided",
            }),
          )
          socket.write(makeNotification("refused"))
        } else if (ending === "unanswered retry") {
          // This success falls after the original700ms deadline but before a
          // wrongly reset retry deadline (~950ms). Such a reset would resolve
          // success instead of the required unknown-outcome timeout.
          lateResponse = setTimeout(() => socket.write(makeResponse(request.id, { sent: true })), 550)
        }
        // At its original deadline the retry is unanswered and may have taken effect.
      })
      try {
        client = await connectToDaemon(sock)
        const timeoutMs = ending === "short deadline" ? 100 : ending === "unanswered retry" ? 700 : 2_000
        let settled = false
        client.onNotification(() => {
          if (ending === "close") client!.close()
          if (ending === "late wake") clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000)
        })
        const started = performance.now()
        const outcome = await client.call("send", { message_id: "deadline-test" }, { timeoutMs }).then(
          () => ({ error: null }),
          (error: Error & { code?: unknown }) => {
            settled = true
            return { error }
          },
        )
        expect(settled).toBe(true)
        if (ending === "close") expect(outcome.error?.message).toBe("Connection closed")
        else if (ending === "unanswered retry") {
          expect(outcome.error).toMatchObject({
            name: "DaemonCallTimeoutError",
            code: "TRIBE_DAEMON_CALL_TIMEOUT",
            timeoutMs,
          })
          expect(attempts).toBe(2)
        } else {
          expect(outcome.error).toMatchObject({ code: -32003, data: { reason: "identity-undecided" } })
          if (ending === "short deadline") expect(performance.now() - started).toBeGreaterThanOrEqual(80)
        }
        if (ending !== "unanswered retry") expect(attempts).toBe(1)
      } finally {
        if (lateResponse !== undefined) clearTimeout(lateResponse)
        clock?.mockRestore()
        client?.close()
        for (const socket of clients) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  it("refuses a non-positive explicit request budget before any daemon write (30593)", async () => {
    const sock = join(tmpDir, "d.sock")
    let requests = 0
    const { server } = await spawnFakeDaemon(sock, () => {
      requests += 1
    })
    try {
      const client = await connectToDaemon(sock)
      const error = await client.call("cli_inbox_wait", { timeout_ms: 0 }, { timeoutMs: 0 }).then(
        () => undefined,
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe("refusing non-positive explicit request budget (0ms) for cli_inbox_wait")
      expect((error as Error).message).not.toMatch(/timed out/)
      expect((error as { name?: string }).name).not.toBe("DaemonCallTimeoutError")
      expect(requests).toBe(0)
      client.close()
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it("connects, sends a request, and resolves with the response result", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    try {
      const client = await connectToDaemon(sock)
      const result = await client.call("echo", { hello: "world" })
      expect(result).toEqual({ echoed: { hello: "world" } })
      client.close()
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  /**
   * @failure Socket fragmentation corrupts full response values before call resolution.
   * @level l2
   * @consumer DaemonClient.call
   * @testonly none
   * Unlike the parser cost test, this exercises real socket delivery and the
   * pending-call mapping. Existing echo values fit in a single small chunk.
   */
  it("resolves a large fragmented socket response with every value intact", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server, clients } = await spawnFakeDaemon(sock)
    const values = { content: "x".repeat(2 * 1024 * 1024) + "🌍", tail: "complete" }
    let client: DaemonClient | undefined
    try {
      client = await connectToDaemon(sock)
      expect(await client.call("fragmented", values)).toEqual({ echoed: values })
    } finally {
      client?.close()
      for (const socket of clients) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("delivers server-pushed notifications to the registered handler", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    try {
      const client = await connectToDaemon(sock)
      const seen: Array<{ method: string; params?: Record<string, unknown> }> = []
      client.onNotification((method, params) => {
        seen.push({ method, params })
      })
      await client.call("ping")
      // Give the server a tick to flush the notification.
      await new Promise<void>((r) => setTimeout(r, 50))
      expect(seen).toHaveLength(1)
      expect(seen[0]!.method).toBe("pushed")
      expect(seen[0]!.params).toEqual({ from: "ping" })
      client.close()
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  /**
   * @failure Calls made after disconnect lose their deadline and leave incident paging hung.
   * @level l2
   * @consumer connectToDaemon public call/close over a native socket
   * @testonly none
   * Existing pending-call coverage missed calls issued after closure had already aborted the timers (28504).
   */
  it.each(["peer disconnect", "explicit close", "socket error"])(
    "rejects in-flight and later calls after %s",
    async (ending) => {
      const sock = join(tmpDir, "d.sock")
      const { server, clients } = await spawnFakeDaemon(sock)
      const errorLog = ending === "socket error" ? vi.spyOn(console, "error").mockImplementation(() => {}) : undefined
      let client: DaemonClient | undefined
      try {
        client = await connectToDaemon(sock)
        const pending = client.call("never", {}, { timeoutMs: 60_000 }).catch((error: Error) => error.message)
        expect(await client.call("echo", { before: "disconnect" })).toEqual({ echoed: { before: "disconnect" } })
        if (ending === "peer disconnect") {
          await expect(client.call("closeWithoutResponse")).rejects.toThrow("Connection closed")
        } else if (ending === "explicit close") client.close()
        else client.socket.emit("error", new Error("fixture transport failed"))
        expect(await pending).toBe(ending === "socket error" ? "fixture transport failed" : "Connection closed")
        const results: string[] = []
        for (let attempt = 0; attempt < 2; attempt += 1) {
          let deadline: ReturnType<typeof setTimeout> | undefined
          const result = await Promise.race([
            client.call("echo", { after: "disconnect" }, { timeoutMs: 200 }).then(
              () => "unexpected success",
              (error: Error) => error.message,
            ),
            new Promise<string>((resolve) => {
              deadline = setTimeout(() => resolve("still pending after 600ms"), 600)
            }),
          ])
          if (deadline !== undefined) clearTimeout(deadline)
          results.push(result)
        }
        expect(results).toEqual(["Connection closed", "Connection closed"])
        if (errorLog !== undefined) {
          expect(errorLog).toHaveBeenCalledTimes(1)
          expect(errorLog.mock.calls.flat().join(" ")).toContain("Connection error: fixture transport failed")
        }
      } finally {
        errorLog?.mockRestore()
        client?.close()
        for (const socket of clients) socket.destroy()
        await new Promise<void>((r) => server.close(() => r()))
      }
    },
  )

  it("treats a peer half-close ('end' with no following 'close') as connection death", async () => {
    // task/wire-postreg-close-cto — reproduced under CPU contention
    // (4-core taskset + oversubscribed load): a server-side socket.destroy()
    // reliably fires the SERVER's own 'close' in under 10ms every time, but
    // the CLIENT's raw socket was observed firing 'connect' then 'end' and
    // NOTHING else for a full 40s window — no 'close', no 'error'. Node's
    // documented allowHalfOpen:false contract is to auto-finish the
    // writable side on peer EOF and tear the handle down, which should end
    // in 'close'; Bun does not reliably complete that sequence under load.
    // 'close' was the ONLY event this module reacted to, so a socket stuck
    // half-open here was a socket that never got noticed as dead — every
    // pending call, and transitively createReconnectingClient's
    // close-driven reconnect trigger, waited on an event that might never
    // come. Synthesizes exactly that gap (emit 'end', never 'close')
    // instead of depending on the runtime's flaky timing to reproduce it.
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    try {
      const client = await connectToDaemon(sock)
      client.socket.emit("end")
      const deadline = Date.now() + 1_000
      while (!client.socket.destroyed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(client.socket.destroyed).toBe(true)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  }, 3_000)

  it("lets an explicit long-poll deadline outlive the generic call timeout", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    let client: DaemonClient | undefined
    try {
      client = await connectToDaemon(sock, { callTimeoutMs: 5 })
      await expect(client.call("slow", {}, { timeoutMs: 100 })).resolves.toEqual({ delayed: true })
    } finally {
      client?.close()
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it("releases an explicit long-poll deadline as soon as the response arrives", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")
    let client: DaemonClient | undefined
    try {
      client = await connectToDaemon(sock)
      clearTimeoutSpy.mockClear()
      await expect(client.call("echo", { early: true }, { timeoutMs: 30 * 60_000 })).resolves.toEqual({
        echoed: { early: true },
      })
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1)
    } finally {
      client?.close()
      await new Promise<void>((r) => server.close(() => r()))
      clearTimeoutSpy.mockRestore()
    }
  })

  it("does not classify explicit long-poll expiry as three daemon failures", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    let client: DaemonClient | undefined
    try {
      client = await connectToDaemon(sock, { callTimeoutMs: 100 })
      for (let i = 0; i < 3; i++) {
        await expect(client.call("never", {}, { timeoutMs: 5 })).rejects.toThrow("timed out")
      }
      await expect(client.call("echo", { still: "connected" })).resolves.toEqual({
        echoed: { still: "connected" },
      })
    } finally {
      client?.close()
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it("rejects a silent daemon call with typed deadline context", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    let client: DaemonClient | undefined
    try {
      client = await connectToDaemon(sock)
      await expect(client.call("never", {}, { timeoutMs: 5 })).rejects.toMatchObject({
        name: "DaemonCallTimeoutError",
        code: "TRIBE_DAEMON_CALL_TIMEOUT",
        method: "never",
        timeoutMs: 5,
      })
    } finally {
      client?.close()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it("attaches one stall sample to a timeout that outlives the sample delay", async () => {
    // #27089: @cto 666b47e8 — capture the next pressure event, no scheduling.
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    const stallSample = {
      sampledAtMs: 1,
      pid: 2677788,
      wchan: "futex_wait_queue",
      state: "D",
      vmRssKb: 241000,
      vmSwapKb: 4096,
      ioReadBytes: 5000,
      ioReadBytesDelta: 1000,
      walBytes: 38,
    }
    let client: DaemonClient | undefined
    try {
      client = await connectToDaemon(sock, {
        callTimeoutMs: 80,
        stallSampleAfterMs: 15,
        stallSample: () => stallSample,
      })
      await expect(client.call("never")).rejects.toMatchObject({
        name: "DaemonCallTimeoutError",
        code: "TRIBE_DAEMON_CALL_TIMEOUT",
        stallSample,
        message: expect.stringContaining("futex_wait_queue"),
      })
    } finally {
      client?.close()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it("rejects with ENOENT when the socket file does not exist", async () => {
    const missing = join(tmpDir, "nope.sock")
    // The socket stays absent for the whole window, so the LAST connect error surfaces (28674). An explicit short
    // window keeps the assertion fast; the default window is CONNECT_RETRY_WINDOW_MS.
    await expect(
      connectToDaemon(missing, { connectRetryWindowMs: 200, connectRetryIntervalMs: 25 }),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("retries an absent socket and connects once the daemon appears (#28674)", async () => {
    const sock = join(tmpDir, "restarting.sock")
    const started = Date.now()
    let appeared: { server: Server } | undefined
    const timer = setTimeout(() => {
      void spawnFakeDaemon(sock).then((daemon) => {
        appeared = daemon
      })
    }, 300)
    const client = await connectToDaemon(sock, { connectRetryIntervalMs: 25, connectRetryWindowMs: 3_000 })
    clearTimeout(timer)
    try {
      // The daemon was NOT there on the first attempt: the connect only succeeded by retrying.
      expect(Date.now() - started).toBeGreaterThanOrEqual(250)
      expect(await client.call("echo", { retried: true })).toEqual({ echoed: { retried: true } })
    } finally {
      client.close()
      if (appeared) await new Promise<void>((r) => appeared?.server.close(() => r()))
    }
  })

  it("surfaces the LAST connect error only after the retry window, never earlier (#28674)", async () => {
    const sock = join(tmpDir, "never.sock")
    const started = Date.now()
    const error = await connectToDaemon(sock, { connectRetryWindowMs: 300, connectRetryIntervalMs: 25 }).then(
      () => undefined,
      (e: unknown) => e,
    )
    const elapsed = Date.now() - started
    // ENOENT, unchanged — the code util.ts withDaemonCall maps to `no-daemon` exactly as it did before.
    expect((error as NodeJS.ErrnoException).code).toBe("ENOENT")
    // It actually retried (did not give up on the first refusal) and did not run past the window.
    expect(elapsed).toBeGreaterThanOrEqual(250)
    expect(elapsed).toBeLessThan(2_000)
  })

  it("caps the retry window at callTimeoutMs, so a caller never waits longer than it asked (#28674)", async () => {
    const sock = join(tmpDir, "capped.sock")
    const started = Date.now()
    const error = await connectToDaemon(sock, { callTimeoutMs: 150, connectRetryIntervalMs: 25 }).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect((error as NodeJS.ErrnoException).code).toBe("ENOENT")
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it("retries a REFUSED connect on a stale socket path, then connects (#28674)", async () => {
    // A regular FILE where the socket belongs answers ECONNREFUSED deterministically (measured on this host, where
    // server.close() unlinks the path instead). Present but answering nothing is the restart shape, and it must be
    // retried rather than reported at once.
    const sock = join(tmpDir, "stale.sock")
    writeFileSync(sock, "")
    const started = Date.now()
    let appeared: { server: Server } | undefined
    const timer = setTimeout(() => {
      rmSync(sock, { force: true })
      void spawnFakeDaemon(sock).then((daemon) => {
        appeared = daemon
      })
    }, 300)
    const client = await connectToDaemon(sock, { connectRetryIntervalMs: 25, connectRetryWindowMs: 3_000 })
    clearTimeout(timer)
    try {
      expect(Date.now() - started).toBeGreaterThanOrEqual(250)
      expect(await client.call("echo", { refused: true })).toEqual({ echoed: { refused: true } })
    } finally {
      client.close()
      if (appeared) await new Promise<void>((r) => appeared?.server.close(() => r()))
    }
  })

  it("does not retry EACCES: a permission refusal fails at once (#28674)", async () => {
    const sock = join(tmpDir, "denied.sock")
    const { server } = await spawnFakeDaemon(sock)
    chmodSync(sock, 0o000)
    const started = Date.now()
    try {
      const error = await connectToDaemon(sock, { connectRetryIntervalMs: 25, connectRetryWindowMs: 3_000 }).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect((error as NodeJS.ErrnoException).code).toBe("EACCES")
      // One attempt only: no retry budget was spent.
      expect(Date.now() - started).toBeLessThan(1_000)
    } finally {
      chmodSync(sock, 0o600)
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it("clears its retry timer: no connect attempt starts after the promise settles (#28674)", async () => {
    const sock = join(tmpDir, "settled.sock")
    let attempts = 0
    const patched = Socket.prototype.connect
    Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
      attempts++
      return patched.apply(this, args as never)
    } as typeof Socket.prototype.connect
    try {
      await connectToDaemon(sock, { connectRetryWindowMs: 150, connectRetryIntervalMs: 25 }).catch(() => undefined)
      const atSettle = attempts
      await new Promise((r) => setTimeout(r, 200))
      expect(attempts).toBe(atSettle)
    } finally {
      Socket.prototype.connect = patched
    }
  })

  it("a delayed retry wake fails with the absent error, never attempts past the deadline (#28674 peer review)", async () => {
    // @dev/1's finding. The loop checked its ceiling BEFORE the sleep and never after it, so a wake that overran
    // the caller's deadline started a fresh connect anyway: with callTimeoutMs 150 and the 17 ms retry sleep
    // delayed to 500 ms, an attempt began at 504 ms and SUCCEEDED at 512 ms — 362 ms past the budget asked for.
    // Reproduced with the peer review's own instrumentation: only the retry sleep is slowed, the socket is real.
    const sock = join(tmpDir, "late-wake.sock")
    let attempts = 0
    let daemon: { server: Server } | undefined
    const patchedConnect = Socket.prototype.connect
    const realSetTimeout = globalThis.setTimeout
    Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
      attempts++
      return patchedConnect.apply(this, args as never)
    } as typeof Socket.prototype.connect
    globalThis.setTimeout = ((callback: () => void, ms?: number) =>
      realSetTimeout(callback, ms === 17 ? 500 : ms)) as typeof setTimeout
    // The daemon appears at 200 ms, INSIDE the delayed wake: with the old loop the late attempt finds it and
    // connects, which is the violation. With the fix the call has already failed with its absent error.
    const appeared = new Promise<void>((resolveListen) => {
      realSetTimeout(
        () =>
          void spawnFakeDaemon(sock).then((spawned) => {
            daemon = spawned
            resolveListen()
          }),
        200,
      )
    })
    try {
      const error = await connectToDaemon(sock, { callTimeoutMs: 150, connectRetryIntervalMs: 17 }).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error, "the call must fail, never connect past its deadline").toMatchObject({ code: "ENOENT" })
      expect(attempts, "no connect attempt may start after the caller's deadline").toBe(1)
    } finally {
      globalThis.setTimeout = realSetTimeout
      Socket.prototype.connect = patchedConnect
      await appeared
      if (daemon) await new Promise<void>((r) => daemon?.server.close(() => r()))
    }
  })

  it("rejects when unix connect has not completed before callTimeoutMs", async () => {
    // #27100: WATCH pid 2307485 sat State S on ep_poll for 5h with one socket.
    // callTimeoutMs armed only after 'connect'; a peer that never accepts
    // never started that timer. connectDelayMs holds Socket.connect itself.
    const sock = join(tmpDir, "hang.sock")
    connectDelayMs = 10_000
    const started = Date.now()
    const outcome = await Promise.race([
      connectToDaemon(sock, { callTimeoutMs: 80 }).then(
        () => "resolved" as const,
        (error: unknown) => error,
      ),
      new Promise<"hung">((resolve) => {
        setTimeout(() => resolve("hung"), 1_000)
      }),
    ])
    expect(outcome, "connectToDaemon must settle before the unix connect completes").not.toBe("hung")
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toMatch(/connect .* timed out after 80ms/)
    expect(Date.now() - started).toBeLessThan(1_000)
    connectDelayMs = 0
  }, 2_000)
})

describe("withDaemonCall", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-daemon-call-"))
  })

  afterEach(() => {
    connectDelayMs = 0
    rmSync(tmpDir, { recursive: true, force: true })
  })

  /**
   * @failure A client deadline becomes a generic error when it wins before the wrapper deadline.
   * @level l1
   * @consumer shared-main updater's bounded unavailable-roster reporting (24292)
   */
  it("reports timeout when the client's request deadline wins", async () => {
    const sock = join(tmpDir, "inner-timeout.sock")
    const { server } = await spawnFakeDaemon(sock)
    let clientFailure: unknown
    try {
      const outcome = await withDaemonCall(
        { socketPath: sock, deadlineMs: 5_000, callTimeoutMs: 20, reading: "slow.call" },
        async (client) => {
          try {
            return await client.call("never")
          } catch (error) {
            clientFailure = error
            throw error
          }
        },
      )
      expect(clientFailure).toMatchObject({ code: "TRIBE_DAEMON_CALL_TIMEOUT", method: "never", timeoutMs: 20 })
      expect(outcome).toEqual({ kind: "timeout", afterMs: 20, reading: "slow.call" })
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }, 10_000)

  /**
   * @failure Normalizing deadlines must not hide a real RPC failure as a timeout.
   * @level l1
   * @consumer withDaemonCall preserves non-timeout failures
   */
  it("preserves a real RPC error as an error", async () => {
    const sock = join(tmpDir, "rpc-error.sock")
    const { server } = await spawnFakeDaemon(sock, (request, socket) => {
      socket.write(makeError(request.id, -32000, "fixture service failure"))
    })
    try {
      const outcome = await withDaemonCall({ socketPath: sock, deadlineMs: 5_000, reading: "fixture.call" }, (client) =>
        client.call("fixture_failure"),
      )
      expect(outcome).toEqual({ kind: "error", message: expect.stringContaining("fixture service failure") })
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }, 10_000)

  it("closes the daemon socket when the outer deadline wins before fn returns", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server, clients } = await spawnFakeDaemon(sock)
    try {
      let closed = 0
      let lateSend = false
      const outcome = await withDaemonCall(
        { socketPath: sock, deadlineMs: 80, callTimeoutMs: 5_000, reading: "slow.call" },
        async (client) => {
          const originalClose = client.close.bind(client)
          client.close = () => {
            closed += 1
            originalClose()
          }
          await client.call("never")
          lateSend = true
          return await client.call("echo", { late: true })
        },
      )
      expect(outcome).toEqual({ kind: "timeout", afterMs: 80, reading: "slow.call" })
      const deadline = Date.now() + 400
      while (closed === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(closed, "timeout must close the in-flight client, not leave certification running").toBeGreaterThan(0)
      expect(lateSend, "fn must not complete a send after timeout returned").toBe(false)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  }, 10_000)

  it("closes a connection that completes after timeout and never invokes fn", async () => {
    const sock = join(tmpDir, "late-connect.sock")
    const { server } = await spawnFakeDaemon(sock)
    connectDelayMs = 300
    delayedClient = undefined
    try {
      let invoked = 0
      const started = Date.now()
      const outcome = await withDaemonCall(
        { socketPath: sock, deadlineMs: 80, callTimeoutMs: 5_000, reading: "slow.call" },
        async () => {
          invoked += 1
          return "fn-ran"
        },
      )
      expect(
        Date.now() - started,
        "deadline must elapse; a 21ms ok means the delay never wrapped connect",
      ).toBeGreaterThanOrEqual(80)
      expect(outcome).toEqual({ kind: "timeout", afterMs: 80, reading: "slow.call" })
      expect(invoked).toBe(0)
      const deadline = Date.now() + 500
      while (invoked === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(invoked, "late connect must close immediately and never invoke fn").toBe(0)
      expect(delayedClient, "delayed connectToDaemon must have completed after timeout").toBeDefined()
      const late = delayedClient
      if (late === undefined) throw new Error("delayed connectToDaemon must have completed after timeout")
      const lateSocket = (late as { socket?: { destroyed?: boolean } }).socket
      expect(lateSocket?.destroyed, "late connection must be closed").toBe(true)
    } finally {
      connectDelayMs = 0
      delayedClient = undefined
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }, 10_000)
})

describe("callTribeTool", () => {
  const canonicalInboxWaitResult = {
    status: "timeout",
    session: "@agent/test",
    unread_count: 0,
    oldest_unread_age_min: 0,
    oldest_unread_ts: 0,
    waited_ms: 5_000,
    effective_timeout_ms: 5_000,
    timed_out: true,
    aborted: false,
    attention: {
      actionable_unread: [],
      pending_balls: [],
      pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
    },
  }

  it.each([10_000, 10_001, 600_000])(
    "refuses a wait at or beyond the measured MCP host ceiling before calling the daemon: %dms",
    async (requestedMs) => {
      const call = vi.fn(async () => canonicalInboxWaitResult)
      const client = { call } as unknown as DaemonClient

      const result = await callTribeTool(client, "inbox.wait", { timeout_ms: requestedMs })
      const hostCut = {
        status: "host_cut",
        requested_ms: requestedMs,
        ceiling_ms: 10_000,
        ceiling_source: "measured",
        advice: "cli_wait",
      }

      expect(call).not.toHaveBeenCalled()
      expect(result).toEqual({
        content: [{ type: "text", text: JSON.stringify(hostCut) }],
        structuredContent: hostCut,
      })
    },
  )

  it("allows 9,999ms and gives it the full requested window plus transport margin", async () => {
    const call = vi.fn(async () => canonicalInboxWaitResult)
    const client = { call } as unknown as DaemonClient

    const result = await callTribeTool(client, "inbox.wait", {
      timeout_ms: 9_999,
      wake_on_correlated_reply: true,
    })

    expect(call).toHaveBeenCalledWith(
      "tribe.inbox.wait",
      {
        timeout_ms: 9_999,
        wake_on_correlated_reply: true,
      },
      { timeoutMs: 14_999 },
    )
    expect(result).toMatchObject({ structuredContent: canonicalInboxWaitResult })
  })

  it("preserves truncated pending-ball metadata in the validated inbox-wait result", async () => {
    const truncatedResult = {
      ...canonicalInboxWaitResult,
      status: "woken",
      unread_count: 11,
      timed_out: false,
      attention: {
        ...canonicalInboxWaitResult.attention,
        // @failure The validating adapter drops sender offline custody or confuses it with owed counts (#22798).
        // @level contract
        // @consumer MCP inbox.wait callers
        // @testonly none
        sent_offline_balls: [
          {
            request_id: "sent-request",
            recipient: "@offline",
            owner_transport_offline_since: "2026-10-07T15:00:00.000Z",
          },
        ],
        sent_offline_balls_summary: { total: 1, oldest_age_ms: 60_000, truncated: false },
        pending_balls_summary: {
          total: 11,
          oldest_age_ms: 18 * 60_000,
          truncated: true,
          withheld: { total: 1, by_kind: { request: 0, incident: 1 } },
        },
      },
    }
    const client = { call: vi.fn(async () => truncatedResult) } as unknown as DaemonClient

    const result = await callTribeTool(client, "inbox.wait", { timeout_ms: 1_000 })

    expect(result).toMatchObject({
      structuredContent: {
        attention: {
          sent_offline_balls: [{ request_id: "sent-request", recipient: "@offline" }],
          sent_offline_balls_summary: { total: 1 },
          pending_balls_summary: {
            truncated: true,
            withheld: { total: 1, by_kind: { request: 0, incident: 1 } },
          },
        },
      },
    })
    for (const summary of [
      undefined,
      { total: 0, oldest_age_ms: 60_000, truncated: false },
      { total: 2, oldest_age_ms: 60_000, truncated: false },
    ]) {
      const malformed = {
        ...truncatedResult,
        attention: { ...truncatedResult.attention, sent_offline_balls_summary: summary },
      }
      await expect(
        callTribeTool({ call: vi.fn(async () => malformed) } as unknown as DaemonClient, "inbox.wait", {
          timeout_ms: 1_000,
        }),
      ).rejects.toThrow(/invalid canonical InboxWaitResult/)
    }
  })

  it("carries woken_by through the validated inbox-wait result, and refuses a malformed one (25662 row 17)", async () => {
    const wokenBy = {
      kind: "message",
      seq: 42,
      message_id: "m-42",
      type: "health:bridge-lost",
      sender: "daemon",
      summary: "@dev/13's tribe bridge is lost",
      request_id: "tribe-health\u001f@dev/13\u001fbridge-lost",
      settles_request_id: null,
      sent_at: "2026-10-04T00:00:00.000Z",
      replay: false,
    }
    const woken = { ...canonicalInboxWaitResult, status: "woken", timed_out: false, woken_by: wokenBy }
    const passes = await callTribeTool({ call: vi.fn(async () => woken) } as unknown as DaemonClient, "inbox.wait", {
      timeout_ms: 1_000,
    })
    expect(passes).toMatchObject({ structuredContent: { woken_by: wokenBy } })

    const malformed = { ...woken, woken_by: { kind: "message", seq: 42 } }
    await expect(
      callTribeTool({ call: vi.fn(async () => malformed) } as unknown as DaemonClient, "inbox.wait", {
        timeout_ms: 1_000,
      }),
    ).rejects.toThrow(/inbox/i)
  })

  it("rejects an oversized send before it reaches the daemon and gives a file+SHA remedy", async () => {
    const call = vi.fn(async () => ({ sent: true }))
    const client = { call } as unknown as DaemonClient

    const result = await callTribeTool(client, "send", {
      to: "@agent/test",
      message: "x".repeat(4_097),
    })

    expect(call).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: expect.stringContaining("4097") },
    })
    expect(JSON.stringify(result)).toMatch(/file.*sha256/i)
  })

  it("uses a host-safe diagnostic window when MCP omits timeout_ms", async () => {
    const call = vi.fn(async () => canonicalInboxWaitResult)
    const client = { call } as unknown as DaemonClient

    const result = await callTribeTool(client, "inbox.wait", {})

    expect(call).toHaveBeenCalledWith("tribe.inbox.wait", { timeout_ms: 5_000 }, { timeoutMs: 10_000 })
    expect(result).toMatchObject({ structuredContent: canonicalInboxWaitResult })
  })

  it("keeps the daemon terminal reason authoritative when old attention remains visible", async () => {
    const legacyResult = {
      ...canonicalInboxWaitResult,
      attention: {
        ...canonicalInboxWaitResult.attention,
        actionable_unread: [{ id: "response-at-deadline", type: "response" }],
      },
    }
    const client = { call: vi.fn(async () => legacyResult) } as unknown as DaemonClient

    const result = await callTribeTool(client, "inbox.wait", { timeout_ms: 1_000 })

    expect(result).toMatchObject({
      structuredContent: {
        status: "timeout",
        timed_out: true,
        aborted: false,
        attention: legacyResult.attention,
      },
    })
  })

  it.each([
    { label: "incomplete raw object", value: { ok: true } },
    { label: "legacy wrapped content", value: { content: [{ type: "text", text: "{}" }] } },
    { label: "inconsistent terminal discriminant", value: { ...canonicalInboxWaitResult, status: "woken" } },
  ])("rejects a noncanonical inbox-wait result: $label", async ({ value }) => {
    const client = { call: vi.fn(async () => value) } as unknown as DaemonClient

    await expect(callTribeTool(client, "inbox.wait", { timeout_ms: 1_000 })).rejects.toThrow(
      "invalid canonical InboxWaitResult",
    )
  })
})

describe("connectExisting (retry before declaring a daemon dead)", () => {
  it("retries a transient ECONNREFUSED, then resolves with the client", async () => {
    let calls = 0
    const delays: number[] = []
    const client = await connectExisting("/ignored.sock", {
      connectFn: async () => {
        calls++
        if (calls < 3) throw errno("ECONNREFUSED")
        return FAKE_CLIENT
      },
      delayFn: async (ms) => {
        delays.push(ms)
      },
    })
    expect(client).toBe(FAKE_CLIENT)
    expect(calls).toBe(3)
    // Backed off twice (50ms, 100ms) before the successful third attempt.
    expect(delays).toEqual([50, 100])
  })

  it("default retry budget survives a startup-herd refusal streak", async () => {
    let calls = 0
    const delays: number[] = []
    const client = await connectExisting("/ignored.sock", {
      connectFn: async () => {
        calls++
        if (calls < 7) throw errno("ECONNREFUSED")
        return FAKE_CLIENT
      },
      delayFn: async (ms) => {
        delays.push(ms)
      },
    })
    expect(client).toBe(FAKE_CLIENT)
    expect(calls).toBe(7)
    expect(delays).toEqual([50, 100, 200, 400, 800, 1000])
  })

  it("short-circuits to null on ENOENT without retrying (no socket file)", async () => {
    let calls = 0
    const client = await connectExisting("/ignored.sock", {
      connectFn: async () => {
        calls++
        throw errno("ENOENT")
      },
      delayFn: async () => {},
    })
    expect(client).toBeNull()
    expect(calls).toBe(1)
  })

  it("returns null after exhausting attempts on persistent ECONNREFUSED", async () => {
    let calls = 0
    const client = await connectExisting("/ignored.sock", {
      attempts: 4,
      connectFn: async () => {
        calls++
        throw errno("ECONNREFUSED")
      },
      delayFn: async () => {},
    })
    expect(client).toBeNull()
    expect(calls).toBe(4)
  })

  it("propagates a non-refusal error (e.g. EACCES) immediately", async () => {
    let calls = 0
    await expect(
      connectExisting("/ignored.sock", {
        connectFn: async () => {
          calls++
          throw errno("EACCES")
        },
        delayFn: async () => {},
      }),
    ).rejects.toMatchObject({ code: "EACCES" })
    expect(calls).toBe(1)
  })
})

describe("waitForSocketAlive (retry-biased liveness)", () => {
  it("returns true on the first successful probe", async () => {
    let calls = 0
    const alive = await waitForSocketAlive("/ignored.sock", {
      aliveFn: async () => {
        calls++
        return true
      },
    })
    expect(alive).toBe(true)
    expect(calls).toBe(1)
  })

  it("retries transient false probes, then returns true", async () => {
    let calls = 0
    const alive = await waitForSocketAlive("/ignored.sock", {
      delayMs: 0,
      aliveFn: async () => {
        calls++
        return calls >= 3
      },
    })
    expect(alive).toBe(true)
    expect(calls).toBe(3)
  })

  it("returns false only after every attempt refuses", async () => {
    let calls = 0
    const alive = await waitForSocketAlive("/ignored.sock", {
      attempts: 4,
      delayMs: 0,
      aliveFn: async () => {
        calls++
        return false
      },
    })
    expect(alive).toBe(false)
    expect(calls).toBe(4)
  })
})

describe("connectOrStart (never destroys a live daemon's socket)", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-cos-"))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("sets Bun options on the standalone supervisor and each daemon start", async () => {
    const script = join(tmpDir, "daemon.ts")
    const starts = join(tmpDir, "starts")
    writeFileSync(
      script,
      `import { appendFileSync, existsSync } from "node:fs"
       const log = ${JSON.stringify(starts)}
       const first = !existsSync(log)
       appendFileSync(log, JSON.stringify(process.execArgv) + "\\n")
       if (first) process.exit(Number(process.env.TRIBE_DAEMON_RELOAD_EXIT_CODE))`,
    )
    const owner = spawnStandaloneDaemonSupervisor({ socketPath: join(tmpDir, "d.sock"), daemonScript: script })
    const code = await new Promise((resolve, reject) => owner.once("error", reject).once("exit", resolve))
    expect(code).toBe(0)
    const flags = ["--no-env-file", "--config=/dev/null"]
    expect(owner.spawnargs.slice(1, 3)).toEqual(flags)
    expect(readFileSync(starts, "utf8").trim().split("\n")).toEqual([JSON.stringify(flags), JSON.stringify(flags)])
  })

  it("retries a transiently-refused LIVE daemon and leaves its socket intact", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server } = await spawnFakeDaemon(sock)
    const inodeBefore = statSync(sock).ino
    let calls = 0
    // First connect attempt is refused (simulating a full accept backlog /
    // hot-reload window against the LIVE daemon); subsequent attempts succeed.
    const flaky = (p: string, o?: ConnectToDaemonOpts): Promise<DaemonClient> => {
      calls++
      if (calls === 1) return Promise.reject(errno("ECONNREFUSED"))
      return connectToDaemon(p, o)
    }
    try {
      // daemonScript points at a nonexistent file: if the fix regressed and
      // unlinked the live socket, the spawn path would run and never produce a
      // working client — so reaching `echo` proves we connected to the original.
      const client = await connectOrStart(sock, {
        connectFn: flaky,
        daemonScript: join(tmpDir, "nonexistent-daemon.ts"),
      })
      const result = await client.call("echo", { ok: 1 })
      expect(result).toEqual({ echoed: { ok: 1 } })
      expect(calls).toBeGreaterThanOrEqual(2) // retried past the transient refusal
      // The live socket file must be untouched — same inode, never unlinked.
      expect(statSync(sock).ino).toBe(inodeBefore)
      client.close()
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it("noSpawn rejects instead of spawning when no daemon is reachable", async () => {
    const sock = join(tmpDir, "absent.sock")
    await expect(connectOrStart(sock, { noSpawn: true, connectAttempts: 1 })).rejects.toBeTruthy()
  })
})

describe("createReconnectingClient transport recovery", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-reconnect-"))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("refuses daemon autostart when a reconnecting host is connect-only", async () => {
    const sock = join(tmpDir, "connect-only-absent.sock")
    await expect(
      createReconnectingClient({
        socketPath: sock,
        daemonScript: join(tmpDir, "must-not-start.ts"),
        noSpawn: true,
        maxStartupAttempts: 1,
      }),
    ).rejects.toThrow("(noSpawn)")
    expect(existsSync(sock)).toBe(false)
  })

  it("closes an initial candidate when registration rejects", async () => {
    const sock = join(tmpDir, "initial-registration-reject.sock")
    const { server, clients } = await spawnFakeDaemon(sock)
    try {
      await expect(
        createReconnectingClient({
          socketPath: sock,
          maxStartupAttempts: 1,
          // 21089 — the initial connect now retries a registration failure
          // on an established transport (same resilience a reconnect
          // already had); this onConnect always rejects, so pin maxAttempts
          // to keep the test fast and deterministic, exactly like "closes
          // each reconnect candidate whose registration rejects" below.
          maxAttempts: 1,
          onConnect: async () => {
            throw new Error("registration refused")
          },
        }),
      ).rejects.toThrow("registration refused")
      await vi.waitFor(() => expect(clients[0]?.destroyed).toBe(true))
    } finally {
      for (const socket of clients) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("self-heals when the transport dies mid-handshake on the initial connect, instead of orphaning the client forever", async () => {
    // 21089 / task/wire-reconnect-close-cto — onConnect commonly performs
    // MULTIPLE sequential round trips before it resolves (e.g.
    // stdio-adapter.ts's register, then tribe.members). Before this fix,
    // if the transport died while a LATER round trip was still in flight —
    // proven deterministically here, and reproduced as a ~14%-of-runs CI
    // flake under 4-core contention on task/ci-deflake-version-skew-cto —
    // the whole createReconnectingClient() call rejected outright and
    // setupReconnect() never ran even once: no retry, no reconnect, ever
    // again, even though the socket's own 'close' event fired correctly.
    // Only the FIRST connection attempt loses the race here; the daemon is
    // otherwise healthy, so a resilient client must retry into a live one.
    const sock = join(tmpDir, "mid-handshake-race.sock")
    let connectionCount = 0
    const server = createServer((socket) => {
      const myConnection = ++connectionCount
      const parse = createLineParser((msg) => {
        if (!isRequest(msg)) return
        if (msg.method === "register") {
          socket.write(makeResponse(msg.id, { ok: true }))
          return
        }
        if (msg.method === "second-roundtrip") {
          if (myConnection === 1) {
            // Transport dies mid-handshake — NO response is ever sent for
            // this call, on the first connection only.
            socket.destroy()
          } else {
            socket.write(makeResponse(msg.id, { ok: true }))
          }
          return
        }
        socket.write(makeResponse(msg.id, { echoed: msg.params }))
      })
      socket.on("data", parse)
      socket.on("error", () => {})
    })
    await new Promise<void>((resolve) => server.listen(sock, resolve))

    try {
      const client = await createReconnectingClient({
        socketPath: sock,
        noSpawn: true,
        maxAttempts: 3,
        async onConnect(c) {
          await c.call("register", {})
          await c.call("second-roundtrip", {})
        },
      })
      // The bound this asserts: reconnect must fire (here, the initial
      // connect's own retry) rather than hang for the caller's full
      // maxAttempts/backoff budget or forever.
      expect(connectionCount).toBe(2)
      const result = await client.call("echo", { hi: true })
      expect(result).toEqual({ echoed: { hi: true } })
      client.close()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 10_000)

  it("reconnects when the transport dies while onConnect is still doing later work after registration", async () => {
    // task/wire-postreg-close-cto — a RESIDUAL variant of 21089, one
    // step later in the same handshake. setupReconnect() only attaches its
    // 'close' listener AFTER onConnect() fully resolves. A real onConnect
    // commonly keeps working past registration itself — stdio-adapter.ts's
    // post-register tribe.members round trip is the production example —
    // and if the transport dies DURING that later work, the socket's
    // 'close' event fires and finishes dispatching to whatever IS
    // listening (connectToDaemon's own rejectPending) before setupReconnect
    // ever runs. EventEmitters do not replay history: a listener attached
    // after an event already fired never sees it, so the reconnect loop
    // silently never started even though the transport had been fully dead
    // the whole time. Evidence captured on tribe run 31784264058: adapter
    // registered, "Startup banner failed" (a swallowed post-register
    // tribe.members timeout) fired exactly 10s later, and no reconnect
    // followed for the rest of the run.
    const sock = join(tmpDir, "post-register-death.sock")
    let registrations = 0
    const clients: Socket[] = []
    const server = createServer((socket) => {
      clients.push(socket)
      const parse = createLineParser((msg) => {
        if (!isRequest(msg)) return
        if (msg.method === "register") {
          registrations += 1
          socket.write(makeResponse(msg.id, { ok: true }))
          return
        }
        socket.write(makeResponse(msg.id, { ok: true }))
      })
      socket.on("data", parse)
      socket.on("error", () => {})
    })
    await new Promise<void>((resolve) => server.listen(sock, resolve))

    try {
      const client = await createReconnectingClient({
        socketPath: sock,
        noSpawn: true,
        maxAttempts: 5,
        async onConnect(c) {
          await c.call("register", {})
          if (clients.length === 1) {
            // Kill the transport WHILE onConnect is still running — BEFORE
            // createReconnectingClient's outer promise (and therefore
            // setupReconnect()) can possibly resolve/run. createReconnectingClient
            // does not resolve until the first onConnect call returns, so
            // destroying AFTER that await (as opposed to from inside
            // onConnect, here) would attach setupReconnect's listener
            // before the kill and never exercise the race at all — only on
            // the first connection, so the reconnect's own onConnect
            // completes normally instead of looping.
            clients[0]!.destroy()
          }
          // Mirrors stdio-adapter.ts doing further async work after
          // registration succeeds (its post-register tribe.members round
          // trip). The delay gives the close event time to fully fire and
          // finish dispatching before this resolves and hands control back
          // to createReconnectingClient — which is exactly what starves
          // setupReconnect() of a listener to attach in time.
          await new Promise((resolve) => setTimeout(resolve, 150))
        },
      })
      await vi.waitFor(() => expect(registrations).toBe(2), { timeout: 5_000 })
      client.close()
    } finally {
      for (const socket of clients) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 10_000)

  it("closes each reconnect candidate whose registration rejects", async () => {
    const sock = join(tmpDir, "reconnect-registration-reject.sock")
    const { server, clients } = await spawnFakeDaemon(sock)
    let registrations = 0
    let exhausted = false
    const client = await createReconnectingClient({
      socketPath: sock,
      maxAttempts: 1,
      maxStartupAttempts: 1,
      onConnect: async () => {
        registrations += 1
        if (registrations > 1) throw new Error("reconnect registration refused")
      },
      onReconnectExhausted: () => {
        exhausted = true
      },
    })
    try {
      clients[0]?.destroy()
      await vi.waitFor(() => expect(exhausted).toBe(true))
      await vi.waitFor(() => expect(clients[1]?.destroyed).toBe(true))
    } finally {
      client.close()
      for (const socket of clients) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  /**
   * @failure A closed owner adopts its pending handshake and sends RPCs afterward.
   * @level l2
   * @consumer createReconnectingClient public close/call over a native socket
   * @testonly none
   */
  it("retires a reconnect handshake when its client closes", async () => {
    const { server, clients } = await spawnFakeDaemon(join(tmpDir, "close-handshake.sock"))
    let release = () => {}
    const handshake = new Promise<void>((resolve) => {
      release = resolve
    })
    let candidate: DaemonClient | undefined
    let connections = 0
    let reconnects = 0
    let exhausted = 0
    const received: string[] = []
    const client = await createReconnectingClient({
      socketPath: join(tmpDir, "close-handshake.sock"),
      noSpawn: true,
      maxAttempts: 1,
      async onConnect(next) {
        if (++connections === 2) {
          candidate = next
          await handshake
        }
      },
      onReconnect: () => {
        reconnects++
      },
      onReconnectExhausted: () => {
        exhausted++
      },
    })
    try {
      clients[0]?.destroy()
      await vi.waitFor(() => expect(candidate).toBeDefined())
      clients[1]?.on(
        "data",
        createLineParser((message) => {
          if (isRequest(message)) received.push(message.method)
        }),
      )
      client.close()
      expect(candidate?.socket.destroyed).toBe(true)
      await expect(client.call("echo", { after: "close" })).rejects.toThrow(/closed/i)
      release()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(reconnects).toBe(0)
      expect(exhausted).toBe(0)
      await expect(client.call("echo", { after: "handshake" })).rejects.toThrow(/closed/i)
      expect(received).toEqual([])
    } finally {
      release()
      client.close()
      candidate?.close()
      for (const socket of clients) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("re-arms callbacks and notifications after one client transport closes while the daemon stays healthy", async () => {
    const sock = join(tmpDir, "d.sock")
    const { server, clients } = await spawnFakeDaemon(sock)
    const lifecycle: string[] = []
    const pushed: string[] = []
    const client = await createReconnectingClient({
      socketPath: sock,
      maxAttempts: 3,
      maxStartupAttempts: 1,
      onDisconnect: () => lifecycle.push("closed"),
      onReconnect: () => lifecycle.push("reconnected"),
    })
    client.onNotification((method) => pushed.push(method))
    try {
      const socketInode = statSync(sock).ino
      clients[0]?.destroy()
      await vi.waitFor(() => {
        expect(clients).toHaveLength(2)
        expect(lifecycle).toEqual(["closed", "reconnected"])
      })

      await client.call("ping")
      await vi.waitFor(() => expect(pushed).toContain("pushed"))
      expect(statSync(sock).ino).toBe(socketInode)
    } finally {
      client.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("fails a call loudly while the current transport is dead instead of timing out on the retired socket (22994)", async () => {
    const sock = join(tmpDir, "dead-current-call.sock")
    const { server, clients } = await spawnFakeDaemon(sock)
    const client = await createReconnectingClient({
      socketPath: sock,
      noSpawn: true,
      maxAttempts: 3,
      maxStartupAttempts: 1,
    })

    try {
      clients[0]?.destroy()
      await vi.waitFor(() => expect(client.socket.destroyed).toBe(true))

      const callOutcome = client.call("echo", { after: "disconnect" }).then(
        () => ({ message: "unexpected response", code: undefined as unknown }),
        (error: unknown) => ({
          message: error instanceof Error ? error.message : String(error),
          code: (error as { code?: unknown } | null)?.code,
        }),
      )
      const observed = await Promise.race([
        callOutcome,
        new Promise<{ message: string; code: unknown }>((resolve) =>
          setTimeout(() => resolve({ message: "hung on retired socket", code: undefined }), 100),
        ),
      ])

      expect(observed).toEqual({ message: "daemon connection closed; reconnecting", code: "TRIBE_RECONNECTING" })
    } finally {
      client.close()
      for (const socket of clients) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("reports bounded reconnect exhaustion with the final error", async () => {
    const sock = join(tmpDir, "exhausted.sock")
    const { server, clients } = await spawnFakeDaemon(sock)
    let exhausted: { error: unknown; attempts: number } | undefined
    const client = await createReconnectingClient({
      socketPath: sock,
      daemonScript: join(tmpDir, "must-not-restart.ts"),
      noSpawn: true,
      maxAttempts: 1,
      maxStartupAttempts: 1,
      onReconnectExhausted: (error, attempts) => {
        exhausted = { error, attempts }
      },
    })

    for (const socket of clients) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    try {
      await vi.waitFor(() => {
        const result = exhausted
        expect(result).toBeDefined()
        if (!result) throw new Error("reconnect exhaustion callback has not fired")
        expect(result.attempts).toBe(1)
        expect(result.error).toBeInstanceOf(Error)
        expect((result.error as Error).message).toContain("(noSpawn)")
      })
    } finally {
      client.close()
    }
  })

  it("elects one daemon across four simultaneous adapter starters and reconnects them to one successor", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const sock = join(tmpDir, "startup-election.sock")
    const db = join(tmpDir, "startup-election.db")
    const starts = join(tmpDir, "starter-pids.txt")
    const gate = join(tmpDir, "starter-gate.txt")
    const statuses = join(tmpDir, "starter-status.txt")
    const wrapper = join(tmpDir, "daemon-start-barrier.ts")
    const daemon = resolve(import.meta.dirname, "../../daemon/src/daemon.ts")
    writeFileSync(gate, "0")
    writeFileSync(
      wrapper,
      `import { appendFileSync, readFileSync } from "node:fs"
const starts = ${JSON.stringify(starts)}
const gate = ${JSON.stringify(gate)}
const statuses = ${JSON.stringify(statuses)}
appendFileSync(starts, \`${"${process.pid}"}\\n\`)
process.on("exit", code => appendFileSync(statuses, \`${"${process.pid}"} exit ${"${code}"}\\n\`))
process.on("uncaughtException", error => {
  appendFileSync(statuses, \`${"${process.pid}"} uncaught ${"${error instanceof Error ? error.stack : String(error)}"}\\n\`)
  process.exit(1)
})
process.on("unhandledRejection", error => {
  appendFileSync(statuses, \`${"${process.pid}"} rejection ${"${error instanceof Error ? error.stack : String(error)}"}\\n\`)
  process.exit(1)
})
const count = () => readFileSync(starts, "utf8").trim().split(/\\n/u).filter(Boolean).length
const wave = Math.ceil(count() / 4)
const deadline = Date.now() + 15_000
while (Number(readFileSync(gate, "utf8")) < wave && Date.now() < deadline) await Bun.sleep(10)
if (Number(readFileSync(gate, "utf8")) < wave) throw new Error(\`starter gate timed out for wave ${"${wave}"}\`)
process.exitCode = await (await import(${JSON.stringify(new URL(`file://${daemon}`).href)})).main(process.argv)
`,
    )

    const previousNoPlugins = process.env.TRIBE_NO_PLUGINS
    process.env.TRIBE_NO_PLUGINS = "1"
    const clients: DaemonClient[] = []
    const reconnected = new Set<number>()
    const starterPids = () =>
      existsSync(starts) ? readFileSync(starts, "utf8").trim().split(/\n/u).filter(Boolean).map(Number) : []
    const pidAlive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const stop = (pid: number) => {
      try {
        process.kill(pid, "SIGTERM")
      } catch {
        /* already exited */
      }
    }

    try {
      const connecting = Array.from({ length: 4 }, (_, index) =>
        createReconnectingClient({
          socketPath: sock,
          daemonScript: wrapper,
          daemonArgs: ["--db", db, "--foreground", "--no-lore"],
          maxAttempts: 10,
          maxStartupAttempts: 20,
          onReconnect: () => reconnected.add(index),
        }),
      )
      await vi.waitFor(() => expect(starterPids()).toHaveLength(4), { timeout: 10_000, interval: 25 })
      writeFileSync(gate, "1")
      try {
        clients.push(...(await Promise.all(connecting)))
      } catch (error) {
        const evidence = existsSync(statuses) ? readFileSync(statuses, "utf8") : "(no child exit status)"
        throw new Error(
          `initial four-starter election failed; pids=${starterPids().join(",")} alive=${starterPids().filter(pidAlive).join(",")} socket=${existsSync(sock)}\n${evidence}`,
          { cause: error },
        )
      }

      const firstDaemonPids = await Promise.all(
        clients.map(async (client) => (await client.call("cli_daemon")) as { pid: number }),
      )
      expect(new Set(firstDaemonPids.map(({ pid }) => pid)).size).toBe(1)
      const firstWinner = firstDaemonPids[0]!.pid
      const firstSocketInode = statSync(sock).ino
      await vi.waitFor(() => expect(starterPids().slice(0, 4).filter(pidAlive)).toEqual([firstWinner]), {
        timeout: 10_000,
        interval: 25,
      })
      expect(statSync(sock).ino).toBe(firstSocketInode)

      stop(firstWinner)
      await vi.waitFor(() => expect(starterPids()).toHaveLength(8), { timeout: 15_000, interval: 25 })
      writeFileSync(gate, "2")
      await vi.waitFor(() => expect(reconnected.size).toBe(4), { timeout: 15_000, interval: 25 })

      const secondDaemonPids = await Promise.all(
        clients.map(async (client) => (await client.call("cli_daemon")) as { pid: number }),
      )
      expect(new Set(secondDaemonPids.map(({ pid }) => pid)).size).toBe(1)
      const secondWinner = secondDaemonPids[0]!.pid
      expect(secondWinner).not.toBe(firstWinner)
      const secondSocketInode = statSync(sock).ino
      await vi.waitFor(() => expect(starterPids().slice(4, 8).filter(pidAlive)).toEqual([secondWinner]), {
        timeout: 10_000,
        interval: 25,
      })
      expect(statSync(sock).ino).toBe(secondSocketInode)
    } finally {
      for (const client of clients) client.close()
      for (const pid of starterPids()) stop(pid)
      warn.mockRestore()
      if (previousNoPlugins === undefined) delete process.env.TRIBE_NO_PLUGINS
      else process.env.TRIBE_NO_PLUGINS = previousNoPlugins
    }
  }, 40_000)
})

/**
 * #42100 (@cto GO 18d07792): a register refused because a live holder already holds this generation under another
 * launch parent (`identity-generation-duplicate`) clears when that holder leaves. On 12-08 09:08Z an adapter so refused
 * stayed alive and unregistered until a hab down/up, because the initial connect treated every numeric refusal as
 * permanent. A stale generation (`identity-generation-stale`) is permanent: a successor already holds a newer one.
 */
describe("a register refused as a live duplicate of this generation (#42100)", () => {
  let tmpDir: string
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-dup-"))
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const refusal = (reason: string) => ({
    kind: "foreign-identity-transport",
    reason,
    transport: { name: "@dev/11", gen: 89 },
    holder: { name: "@dev/11", gen: 89 },
  })

  /** A daemon that refuses `register` with `reason` while `holderPresent()` says so, then accepts it. */
  async function daemonRefusingWhile(sock: string, reason: string, holderPresent: () => boolean) {
    let registers = 0
    const server = createServer((socket) => {
      const parse = createLineParser((msg) => {
        if (!isRequest(msg)) return
        if (msg.method === "register") {
          registers += 1
          socket.write(
            holderPresent()
              ? makeError(
                  msg.id,
                  -32003,
                  "register refused: @dev/11 generation 89 is already held by a live instance (pid 972150) under another launch parent",
                  refusal(reason),
                )
              : makeResponse(msg.id, { ok: true }),
          )
          return
        }
        socket.write(makeResponse(msg.id, { echoed: msg.params }))
      })
      socket.on("data", parse)
      socket.on("error", () => {})
    })
    await new Promise<void>((resolve) => server.listen(sock, resolve))
    return { server, registers: () => registers }
  }

  it("registers without a restart once the holder leaves", async () => {
    const sock = join(tmpDir, "duplicate.sock")
    let holderPresent = true
    const daemon = await daemonRefusingWhile(sock, "identity-generation-duplicate", () => holderPresent)
    // The retry warns once per refused register: that warn is the behavior, so it is read here, not leaked.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const connecting = createReconnectingClient({
        socketPath: sock,
        noSpawn: true,
        maxAttempts: Number.POSITIVE_INFINITY,
        async onConnect(c) {
          await c.call("register", {})
        },
      })
      await vi.waitFor(() => expect(daemon.registers()).toBeGreaterThanOrEqual(2), { timeout: 5_000 })
      holderPresent = false
      const client = await connecting
      expect(await client.call("echo", { hi: true })).toEqual({ echoed: { hi: true } })
      expect(warn.mock.calls.flat().join(" ")).toContain("already held by a live instance")
      client.close()
    } finally {
      warn.mockRestore()
      await new Promise<void>((resolve) => daemon.server.close(() => resolve()))
    }
  }, 15_000)

  it("keeps a stale generation's refusal terminal: one register, then the refusal", async () => {
    const sock = join(tmpDir, "stale.sock")
    const daemon = await daemonRefusingWhile(sock, "identity-generation-stale", () => true)
    try {
      await expect(
        createReconnectingClient({
          socketPath: sock,
          noSpawn: true,
          maxAttempts: Number.POSITIVE_INFINITY,
          async onConnect(c) {
            await c.call("register", {})
          },
        }),
      ).rejects.toMatchObject({ code: -32003 })
      expect(daemon.registers()).toBe(1)
    } finally {
      await new Promise<void>((resolve) => daemon.server.close(() => resolve()))
    }
  })
})
