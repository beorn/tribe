import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createScope } from "tribe-wire"
import { probeAndCleanSocket, withSocketServer } from "./with-socket-server.ts"

/**
 * Regression guard for the tribe presence/offline root cause: a daemon
 * starting up must NEVER unlink a socket a LIVE daemon already owns. The old
 * single-probe check could transiently fail against a busy-but-live winner
 * (full accept backlog / hot-reload window) and delete its socket before
 * binding a competitor — the split-brain that left every pane
 * "active-pane-no-tribe". probeAndCleanSocket now retries before reclaiming.
 */
describe("probeAndCleanSocket (never unlinks a live socket)", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-probe-"))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("returns true and preserves the socket when a daemon is listening", async () => {
    const sock = join(tmpDir, "live.sock")
    const server: Server = await new Promise((resolveServer) => {
      const s = createServer()
      s.listen(sock, () => resolveServer(s))
    })
    try {
      const alive = await probeAndCleanSocket(sock)
      expect(alive).toBe(true)
      // The live socket must remain — reclaiming it would orphan the daemon.
      expect(existsSync(sock)).toBe(true)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it("returns false and reclaims a stale (dead) socket file", async () => {
    const sock = join(tmpDir, "stale.sock")
    // A leftover file with nothing listening — every probe refuses.
    writeFileSync(sock, "")
    const alive = await probeAndCleanSocket(sock)
    expect(alive).toBe(false)
    expect(existsSync(sock)).toBe(false)
  })

  it("returns false when the socket file is absent (nothing to clean)", async () => {
    const sock = join(tmpDir, "absent.sock")
    const alive = await probeAndCleanSocket(sock)
    expect(alive).toBe(false)
    expect(existsSync(sock)).toBe(false)
  })

  it("reports a non-election bind failure through the daemon health gate", async () => {
    const scope = createScope("socket-bind-health-test")
    const healthLog = vi.fn()
    const subject = withSocketServer({
      onBindFailure: (error) =>
        healthLog(`tribe:socket: bind failed (code=${error.code ?? error.name})`, "health:daemon:error"),
    })({
      scope,
      config: {
        inheritFd: null,
        socketPath: join(tmpDir, "missing", "tribe.sock"),
      },
    } as never)

    await expect(subject.socket.binding).rejects.toMatchObject({ code: "ENOENT" })
    expect(healthLog).toHaveBeenCalledWith("tribe:socket: bind failed (code=ENOENT)", "health:daemon:error")
    await scope[Symbol.asyncDispose]()
  })

  // #44841: the listener binds as the first pipe stage, before withDatabase, so the socket path is present for the
  // whole boot. The regression this pins is ordering, and ordering only shows under a blocked loop: a client in
  // ANOTHER process must complete its connect while this process is still spinning inside a synchronous stage.
  it("binds synchronously, so a client connects while the boot's loop is blocked", async () => {
    const scope = createScope("socket-early-bind-test")
    const socketPath = join(tmpDir, "early.sock")
    const marker = join(tmpDir, "connected.txt")
    const subject = withSocketServer()({
      scope,
      config: { inheritFd: null, socketPath },
    } as never)

    // listen() creates the file before it returns; only the callback waits for the loop.
    expect(existsSync(socketPath)).toBe(true)

    const child = Bun.spawn(
      [
        "bun",
        "-e",
        [
          `const net = require("node:net")`,
          `const fs = require("node:fs")`,
          `const c = net.createConnection(${JSON.stringify(socketPath)})`,
          `c.on("connect", () => { fs.writeFileSync(${JSON.stringify(marker)}, "connected"); c.end(); process.exit(0) })`,
          `c.on("error", (e) => { fs.writeFileSync(${JSON.stringify(marker)}, "error:" + e.code); process.exit(0) })`,
        ].join("\n"),
      ],
      { stdout: "ignore", stderr: "ignore" },
    )

    // Exactly what withDatabase does to this process during a cold boot: hold the loop, synchronously.
    const deadline = Date.now() + 15_000
    while (!existsSync(marker) && Date.now() < deadline) {
      /* spin */
    }
    await child.exited

    expect(readFileSync(marker, "utf8")).toBe("connected")
    await expect(subject.socket.binding).resolves.toBe("listening")
    await scope[Symbol.asyncDispose]()
  })
})
