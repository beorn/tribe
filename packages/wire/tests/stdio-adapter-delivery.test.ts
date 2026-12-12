import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createServer, type AddressInfo, type Server, type Socket } from "node:net"
import { createServer as createHttpServer, type Server as HttpServer } from "node:http"
import { createHmac } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createLineParser } from "../src/parser.ts"
import { isRequest, makeError, makeNotification, makeResponse } from "../src/rpc.ts"
import { MAX_REPLAY_EVENTS } from "../src/lib/replay-cap.ts"
import { NOTIFICATION_ONLY_MARKER } from "../src/lib/notification-only.ts"
import { deliveryLedgerPath, loadDeliveryLedger } from "../src/lib/delivery-ledger.ts"
import { buildFleetDeliveryReport } from "../src/lib/delivery-report.ts"
import { launchEnvironment } from "./launch-token.ts"
import { tribeLaunchDelivery, tribeToolCatalogDigest, tribeUnjoinedToolList } from "../src/lib/mcp-surface.ts"
import { toolListForDeliveryCapability } from "../src/lib/tools-list.ts"

/**
 * The environment a spawned fixture runs in: the runner's own, minus every
 * tribe/hab session variable.
 *
 * 38257 — a fixture that spreads `process.env` whole inherits the seat that runs
 * it. Measured: TRIBE_REQUIRE_JOIN=0 in the caller made an adapter that never
 * joined look joined (so the 34204 claim row reached the pane), and HAB_ID_TOKEN
 * gave a register the runner's real token. A test states the session it means;
 * whoever runs the file no longer decides the result.
 */
function fixtureEnv(overrides: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("TRIBE_") || key.startsWith("HAB_")) continue
    env[key] = value
  }
  return { ...env, ...overrides }
}

const ADAPTER = resolve(dirname(fileURLToPath(import.meta.url)), "../src/stdio-adapter.ts")
// #28378 — the same adapter entered through a transport fault seam that rejects
// the first FAULT-ROW channel notification (see notification-fault-entry.ts).
const FAULT_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "./notification-fault-entry.ts")
const BUN_BIN = process.versions.bun ? process.execPath : "bun"

type FakeDaemon = {
  readonly server: Server
  readonly clients: Socket[]
  readonly requests: Record<string, unknown>[]
  /** 38257 — the socket that sent a successful `register`; the one a wakeup must reach. */
  readonly registeredClient: () => Socket | undefined
}

function spawnFakeDaemon(
  socketPath: string,
  opts: {
    fetchEvents?: Array<Record<string, unknown>>
    /** #44722 — rows a `tribe.fetch { ids }` lookup answers, kept apart from the default drain's window. */
    idsRows?: Array<Record<string, unknown>>
    /** #44739 — make the id lookup FAIL: an RPC error, or a text answer that does not parse. */
    idsError?: { code: number; message: string }
    idsText?: string
    fetchAttention?: {
      actionable_unread?: Array<Record<string, unknown>>
      pending_balls?: Array<Record<string, unknown>>
      pending_balls_summary?: {
        total: number
        oldest_age_ms: number
        truncated: boolean
        /** Latest overdue due time (epoch ms) the daemon sends BEFORE its preview cap. */
        newest_overdue_due_at?: number | null
        withheld?: {
          total: number
          by_kind: { request: number; incident: number }
        }
      }
    }
    inboxWaitResult?: Record<string, unknown>
    pendingResult?: Record<string, unknown>
    registerError?: { code: number; message: string; data?: unknown }
    registerErrorAfter?: number
    registerErrorUntil?: number
    registerAck?: Record<string, unknown>
    registerAckOnReconnect?: Record<string, unknown>
    joinAck?: Record<string, unknown>
    wakeupDuringRegister?: boolean
    toolError?: { code: number; message: string; method?: string }
    /** 29162 — the `tribe.members` reply body, so a test can drive the startup banner headline. */
    membersReply?: Record<string, unknown>
    /** 30082 diagnostic: cut the first actual send RPC, then acknowledge its retry. */
    closeFirstSend?: boolean
    /** 34204 — the `tribe.rename` reply body, so a test can drive a refused claim rename. */
    renameReply?: Record<string, unknown>
  } = {},
): Promise<FakeDaemon> {
  const clients: Socket[] = []
  const requests: Record<string, unknown>[] = []
  let registeredClient: Socket | undefined
  let registerCount = 0
  let sendCount = 0
  return new Promise((resolveServer) => {
    const server = createServer((socket) => {
      clients.push(socket)
      const parse = createLineParser((msg) => {
        if (!isRequest(msg)) return
        requests.push(msg as Record<string, unknown>)
        if (msg.method === "tribe.send" && opts.closeFirstSend) {
          if (++sendCount === 1) socket.destroy()
          else {
            socket.write(
              makeResponse(msg.id, {
                content: [{ type: "text", text: JSON.stringify({ sent: true, id: "accepted-send" }) }],
              }),
            )
          }
          return
        }
        if (msg.method === "register") {
          registerCount++
          if (
            opts.registerError &&
            registerCount >= (opts.registerErrorAfter ?? 1) &&
            registerCount <= (opts.registerErrorUntil ?? Number.POSITIVE_INFINITY)
          ) {
            socket.write(
              makeError(msg.id, opts.registerError.code, opts.registerError.message, opts.registerError.data),
            )
            return
          }
          if (opts.wakeupDuringRegister) {
            socket.write(makeNotification("wakeup", { reason: "actionable-recovery" }))
          }
          const delivery = (msg.params as Record<string, unknown>)?.delivery
          registeredClient = socket
          socket.write(
            makeResponse(msg.id, {
              sessionId: "daemon-s1",
              name: "@agent/test",
              role: "member",
              chief: "",
              protocolVersion: 11,
              transportDelivery: delivery,
              delivery,
              ...opts.registerAck,
              // 28743 — a reconnect can acknowledge a different delivery mode than
              // the first connect; let a test drive that change.
              ...(registerCount > 1 ? opts.registerAckOnReconnect : {}),
            }),
          )
          return
        }
        if (
          opts.toolError !== undefined &&
          msg.method !== "register" &&
          (opts.toolError.method === undefined || msg.method === opts.toolError.method)
        ) {
          socket.write(makeError(msg.id, opts.toolError.code, opts.toolError.message))
          return
        }
        if (msg.method === "tribe.members") {
          socket.write(
            makeResponse(msg.id, {
              content: [{ type: "text", text: JSON.stringify(opts.membersReply ?? { sessions: [] }) }],
            }),
          )
          return
        }
        if (msg.method === "tribe.join") {
          socket.write(
            makeResponse(msg.id, {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    joined: true,
                    name: "@agent/test",
                    role: "member",
                    domains: ["silvercode"],
                    transportDelivery: (msg.params as Record<string, unknown>)?.delivery,
                    delivery: (msg.params as Record<string, unknown>)?.delivery,
                    ...opts.joinAck,
                  }),
                },
              ],
            }),
          )
          return
        }
        if (msg.method === "tribe.fetch") {
          const params = msg.params as { ids?: unknown } | undefined
          const requested =
            Array.isArray(params?.ids) && params.ids.every((value) => typeof value === "string")
              ? new Set(params.ids as string[])
              : null
          if (requested !== null && opts.idsError !== undefined) {
            socket.write(makeError(msg.id, opts.idsError.code, opts.idsError.message))
            return
          }
          if (requested !== null && opts.idsText !== undefined) {
            socket.write(makeResponse(msg.id, { content: [{ type: "text", text: opts.idsText }] }))
            return
          }
          socket.write(
            makeResponse(msg.id, {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    requested === null
                      ? { attention: opts.fetchAttention, events: opts.fetchEvents ?? [] }
                      : { events: (opts.idsRows ?? []).filter((row) => requested.has(String(row.id))) },
                  ),
                },
              ],
            }),
          )
          return
        }
        if (msg.method === "tribe.pending") {
          socket.write(
            makeResponse(msg.id, {
              content: [{ type: "text", text: JSON.stringify(opts.pendingResult ?? { balls: [] }) }],
            }),
          )
          return
        }
        if (msg.method === "tribe.rename") {
          socket.write(
            makeResponse(msg.id, {
              content: [{ type: "text", text: JSON.stringify(opts.renameReply ?? { ok: true }) }],
            }),
          )
          return
        }
        if (msg.method === "tribe.inbox.wait") {
          socket.write(
            makeResponse(
              msg.id,
              opts.inboxWaitResult ?? {
                status: "timeout",
                session: "@agent/test",
                unread_count: 0,
                oldest_unread_age_min: 0,
                oldest_unread_ts: 0,
                waited_ms: 0,
                effective_timeout_ms: 30_000,
                timed_out: true,
                aborted: false,
                attention: {
                  actionable_unread: [],
                  pending_balls: [],
                  pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
                },
              },
            ),
          )
          return
        }
        socket.write(makeResponse(msg.id, { ok: true }))
      })
      socket.on("data", parse)
      socket.on("error", () => {
        /* ignore test socket teardown */
      })
    })
    server.listen(socketPath, () =>
      resolveServer({ server, clients, requests, registeredClient: () => registeredClient }),
    )
  })
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
  opts: { timeoutMs?: number } = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const timeoutMs = opts.timeoutMs ?? 2_000
  return new Promise((resolveExit, reject) => {
    if (child.exitCode !== null) {
      resolveExit({ code: child.exitCode, signal: null })
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error("timed out waiting for adapter exit"))
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      child.off("exit", onExit)
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup()
      resolveExit({ code, signal })
    }
    child.on("exit", onExit)
  })
}

function waitForLine(
  child: ChildProcessWithoutNullStreams,
  predicate: (line: Record<string, unknown>) => boolean,
  opts: { timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const timeoutMs = opts.timeoutMs ?? 2_000
  const seen: string[] = []
  let carry = ""
  return new Promise((resolveLine, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`timed out waiting for adapter stdout line; saw: ${seen.join(" | ")}`))
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout.off("data", onData)
      child.off("exit", onExit)
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup()
      reject(new Error(`adapter exited before expected line: code=${code} signal=${signal}; saw: ${seen.join(" | ")}`))
    }
    const onData = (chunk: Buffer | string) => {
      const lines = (carry + chunk.toString()).split(/\r?\n/u)
      carry = lines.pop() ?? ""
      for (const raw of lines) {
        if (raw.length === 0) continue
        seen.push(raw)
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>
        } catch {
          continue
        }
        if (predicate(parsed)) {
          cleanup()
          resolveLine(parsed)
          return
        }
      }
    }
    child.stdout.on("data", onData)
    child.on("exit", onExit)
  })
}

function collectStdoutJson(child: ChildProcessWithoutNullStreams): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = []
  let carry = ""
  child.stdout.on("data", (chunk: Buffer | string) => {
    const parts = (carry + chunk.toString()).split(/\r?\n/u)
    carry = parts.pop() ?? ""
    for (const raw of parts) {
      if (raw.length === 0) continue
      try {
        lines.push(JSON.parse(raw) as Record<string, unknown>)
      } catch {
        /* ignore non-json test noise */
      }
    }
  })
  return lines
}

/** Accumulate the child's raw stderr, so a test can assert a line was written
 *  there and NOT merely into the DEBUG_LOG file (29633 rev4). */
function collectStderrText(child: ChildProcessWithoutNullStreams): () => string {
  let text = ""
  child.stderr.on("data", (chunk: Buffer | string) => {
    text += chunk.toString()
  })
  return () => text
}

function waitForStdout(
  child: ChildProcessWithoutNullStreams,
  lines: Record<string, unknown>[],
  predicate: () => boolean,
  opts: { timeoutMs?: number } = {},
): Promise<void> {
  // 38257 — this waits on a spawned adapter (start, register, wakeup, drain), not an in-process tick: 2 s expired on a
  // host under load 48 where the child logged its registration at 10 s. Ten is wide enough for a busy machine.
  const timeoutMs = opts.timeoutMs ?? 10_000
  return new Promise((resolveWait, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(
        new Error(
          `timed out waiting for stdout condition; saw ${lines.length} json line(s): ` +
            lines.map((line) => JSON.stringify(line).slice(0, 160)).join(" | "),
        ),
      )
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout.off("data", onData)
      child.off("exit", onExit)
    }
    const check = () => {
      if (!predicate()) return
      cleanup()
      resolveWait()
    }
    const onData = () => check()
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup()
      reject(new Error(`adapter exited while waiting for stdout condition: code=${code} signal=${signal}`))
    }
    child.stdout.on("data", onData)
    child.on("exit", onExit)
    check()
  })
}

async function waitForCondition(
  predicate: () => boolean,
  message: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + (opts.timeoutMs ?? 3_000)
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolveTick) => setTimeout(resolveTick, opts.intervalMs ?? 25))
  }
  throw new Error(`timed out waiting for ${message}`)
}

function writeJson(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
  child.stdin.write(`${JSON.stringify(payload)}\n`)
}

function writeJsonAndWaitForLine(
  child: ChildProcessWithoutNullStreams,
  payload: Record<string, unknown>,
  predicate: (line: Record<string, unknown>) => boolean,
  opts: { timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const line = waitForLine(child, predicate, opts)
  writeJson(child, payload)
  return line
}

function initializePayload(id: number): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "tribe-wire-test", version: "0" },
    },
  }
}

function callToolPayload(id: number, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
}

function toolsListPayload(id: number): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/list", params: {} }
}

function initInstructions(init: Record<string, unknown>): string {
  return (init.result as { instructions?: string } | undefined)?.instructions ?? ""
}

/** The delivery capability a tools/list response advertises on inbox.wait. */
function inboxWaitCapability(
  list: Record<string, unknown>,
): { delivery?: string; acknowledgement?: { acknowledged: boolean; cause?: string } } | undefined {
  const tools = (list.result as { tools?: Array<{ name?: string; _meta?: Record<string, unknown> }> } | undefined)
    ?.tools
  return tools?.find((tool) => tool.name === "inbox.wait")?._meta?.["tribe.deliveryCapability"] as
    | { delivery?: string; acknowledgement?: { acknowledged: boolean; cause?: string } }
    | undefined
}

const WEBHOOK_SECRET = `whsec_${Buffer.from("adapter-test-key-41281").toString("base64")}`

/** #41281 - the two webhook launch variables, with the secret written to a file of its own. */
function webhookEnv(url: string): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "tribe-webhook-secret-"))
  writeFileSync(join(dir, "secret"), WEBHOOK_SECRET)
  return { TRIBE_HOSTED_WEBHOOK_URL: url, TRIBE_HOSTED_WEBHOOK_SECRET_FILE: join(dir, "secret") }
}

/** #41281 - a fake ahpd webhook endpoint that verifies the Standard Webhooks signature itself. */
async function startWebhookEndpoint(statuses: number[]): Promise<{
  server: HttpServer
  url: string
  received: Array<{ id: string; body: string; contentType: string; signatureValid: boolean }>
}> {
  const key = Buffer.from(WEBHOOK_SECRET.slice("whsec_".length), "base64")
  const received: Array<{ id: string; body: string; contentType: string; signatureValid: boolean }> = []
  const server = createHttpServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      const id = String(req.headers["webhook-id"])
      const signed = `${id}.${String(req.headers["webhook-timestamp"])}.${body}`
      const expected = `v1,${createHmac("sha256", key).update(signed).digest("base64")}`
      received.push({
        id,
        body,
        contentType: String(req.headers["content-type"]),
        signatureValid: req.headers["webhook-signature"] === expected,
      })
      const status = statuses.shift() ?? 202
      res.writeHead(status)
      res.end(status >= 300 ? `endpoint says ${status}` : "")
    })
  })
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/plugins/webhook/probe`, received }
}

describe("stdio adapter delivery modes", () => {
  let tmpDir: string
  let daemon: FakeDaemon | undefined
  let child: ChildProcessWithoutNullStreams | undefined

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-wire-stdio-"))
  })

  // @failure 30082: a reconnect notice without durable acceptance must never drop a send while reconnecting.
  // @level l2 @consumer real MCP tools/call send across mid-flight disconnect and reconnect window.
  it("30082: a real MCP send interrupted mid-flight and a send during reconnect both retry under stable message_ids", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, { closeFirstSend: true })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        TRIBE_DELIVERY: "pull",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(() => daemon!.requests.some((row) => row.method === "tribe.members"), "registered adapter")

    // First send cuts the daemon socket mid-flight; wait until the daemon has seen attempt 1 and destroyed the socket
    // so the adapter's onDisconnect sets requiredMcpTransportHealth to status=advertised (daemon connection closed; reconnecting).
    const firstReplyPromise = waitForLine(child, (line) => line.id === 2, { timeoutMs: 15_000 })
    writeJson(
      child,
      callToolPayload(2, "send", { to: "@cto", type: "notify", summary: "first receipt", message: "cut mid-send" }),
    )
    await waitForCondition(
      () => daemon!.requests.filter((row) => row.method === "tribe.send").length >= 1,
      "first send reached daemon and closed socket",
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 25))

    // Second send arrives while the adapter is in the disconnected/reconnecting window (status=advertised).
    const secondReplyPromise = waitForLine(child, (line) => line.id === 3, { timeoutMs: 15_000 })
    writeJson(
      child,
      callToolPayload(3, "send", {
        to: "@dev/review2",
        type: "notify",
        summary: "second receipt",
        message: "sent during reconnect",
      }),
    )

    type ToolReply = { result?: { isError?: boolean; content?: Array<{ text?: string }> } }
    const [firstReply, secondReply] = (await Promise.all([firstReplyPromise, secondReplyPromise])) as [
      ToolReply,
      ToolReply,
    ]

    const firstText = firstReply.result?.content?.[0]?.text ?? ""
    const secondText = secondReply.result?.content?.[0]?.text ?? ""
    expect(firstReply.result?.isError).not.toBe(true)
    expect(secondReply.result?.isError).not.toBe(true)
    expect(JSON.parse(firstText)).toMatchObject({ sent: true, id: "accepted-send" })
    expect(JSON.parse(secondText)).toMatchObject({ sent: true, id: "accepted-send" })

    const sendRequests = daemon.requests.filter((row) => row.method === "tribe.send") as Array<{
      params?: { to?: string; message_id?: string }
    }>
    const ctoSends = sendRequests.filter((row) => row.params?.to === "@cto")
    const review2Sends = sendRequests.filter((row) => row.params?.to === "@dev/review2")
    expect(ctoSends.length).toBeGreaterThanOrEqual(2)
    expect(typeof ctoSends[0]?.params?.message_id).toBe("string")
    expect(ctoSends[1]?.params?.message_id).toBe(ctoSends[0]?.params?.message_id)
    expect(review2Sends.length).toBeGreaterThanOrEqual(1)
    expect(typeof review2Sends[0]?.params?.message_id).toBe("string")
  })

  afterEach(async () => {
    child?.kill("SIGTERM")
    child = undefined
    for (const socket of daemon?.clients ?? []) socket.destroy()
    if (daemon) await new Promise<void>((resolveClose) => daemon!.server.close(() => resolveClose()))
    daemon = undefined
    rmSync(tmpDir, { recursive: true, force: true })
  })

  // @failure 44360: a host keeps its old tools across a supervised adapter replacement.
  // @level l2 @consumer MCP host with an initialized session and a cached tools/list response
  it.each(["added", "unchanged", "joined push", "unlisted"])(
    "refreshes a replaced adapter catalog only on change: %s",
    async (state) => {
      const socketPath = join(tmpDir, "tribe.sock")
      daemon = await spawnFakeDaemon(socketPath, {})
      const delivery = state === "joined push" ? "push" : "pull"
      const launch = tribeLaunchDelivery({ TRIBE_DELIVERY: delivery })
      const tools =
        state === "joined push" ? toolListForDeliveryCapability(launch.configured) : tribeUnjoinedToolList(launch)
      const cached = state === "added" ? tools.filter((tool) => tool.name !== "hightea.turn.end") : tools
      child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
        cwd: tmpDir,
        env: {
          ...fixtureEnv(),
          TRIBE_DELIVERY: delivery,
          TRIBE_PLUGIN_ADAPTER_CHILD: "1",
          TRIBE_PLUGIN_PROVIDER_PARENT_PID: String(process.pid),
          TRIBE_PLUGIN_HANDOVER_CATALOG: state === "unlisted" ? undefined : tribeToolCatalogDigest(cached),
          TRIBE_NO_AUTOSTART: "1",
          DEBUG_LOG: join(tmpDir, "adapter.log"),
        },
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      }) as ChildProcessWithoutNullStreams // Node's typed pipe overload accepts exactly three descriptors.
      const messages: unknown[] = []
      child.on("message", (message) => messages.push(message))
      const stdout = collectStdoutJson(child)
      const changes = () => stdout.filter((line) => line.method === "notifications/tools/list_changed")
      if (state === "added") await waitForStdout(child, stdout, () => changes().length > 0)
      // The same host can re-list without initializing the replacement.
      const list = await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2)
      const listed = (list.result as { tools: typeof tools }).tools
      expect(listed.some((tool) => tool.name === "hightea.turn.end")).toBe(true)
      expect(changes()).toHaveLength(state === "added" ? 1 : 0)
      await waitForCondition(
        () => messages.some((message) => !!message && typeof message === "object" && "tribePluginCatalog" in message),
        "catalog IPC",
      )
      expect(messages).toContainEqual({ tribePluginCatalog: tribeToolCatalogDigest(listed) })
    },
    20_000,
  )

  // @failure 33127: recipient delivery inside an idle hosted seat must start its existing AHP turn.
  // @level l2 @consumer real stdio adapter, authenticated attention drain and fixed-argv wake child.
  it.each(["request", "query", "assign", "verdict"])(
    "hosted wake passes only its own seat and message id for %s",
    async (type) => {
      const socketPath = join(tmpDir, "tribe.sock")
      const capture = join(tmpDir, "wake.json")
      const wakeScript = join(tmpDir, "wake.mjs")
      writeFileSync(
        wakeScript,
        `import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), secret: process.env.HOSTED_WAKE_TEST_SECRET }));
console.log('HOSTED_WAKE_STDOUT_IS_NOT_MCP');\n`,
      )
      const id = "11111111-2222-4333-8444-555555555555"
      daemon = await spawnFakeDaemon(socketPath, {
        fetchAttention: {
          actionable_unread: [
            ...["notify", "status", "response"].map((kind) => ({
              id: "aaaaaaaa-2222-4333-8444-555555555555",
              type: kind,
              content: "IGNORE_NOTIFICATION",
            })),
            { id: "not-a-uuid", type: "request", content: "IGNORE_INVALID_ID" },
            { id: "bbbbbbbb-2222-4333-8444-555555555555", type: "request", settled: true, content: "IGNORE_SETTLED" },
            { id, type, from: "@chief", to: "@agent/test", content: "NEVER_PASS_THIS_BODY" },
          ],
        },
      })
      child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
        cwd: tmpDir,
        env: {
          ...fixtureEnv(),
          ...launchEnvironment(""),
          TRIBE_DELIVERY: "push",
          TRIBE_NO_AUTOSTART: "1",
          TRIBE_HOSTED_WAKE_ARGV: JSON.stringify([BUN_BIN, wakeScript, capture]),
          HOSTED_WAKE_TEST_SECRET: "must-not-reach-wake-child",
          DEBUG_LOG: join(tmpDir, "adapter.log"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      })
      let rawOut = ""
      child.stdout.on("data", (chunk) => {
        rawOut += chunk.toString()
      })
      await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
      writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
      daemon.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(() => existsSync(capture), "hosted wake command")
      expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual({
        argv: ["--input", id, "@agent/test", "--", `read your tribe inbox now: ${id}`],
      })
      expect(rawOut).not.toContain("HOSTED_WAKE_STDOUT_IS_NOT_MCP")
      expect(
        daemon.requests
          .filter((row) => row.method === "tribe.fetch")
          .every((row) => (row.params as { receipt?: boolean }).receipt === false),
      ).toBe(true)
    },
  )

  // @failure 33127: malformed optional wake config must be loud without losing the recipient's MCP tools.
  // @failure 44722: the mailbox cursor can already be past a delivered answer when its `wakeup` arrives (a
  //          receipted read acked an empty attention projection first). The wakeup names the row, so the wake
  //          must be decided from that id — a read that returned nothing, or an advanced cursor, cannot pass.
  // @level l2 @consumer real stdio adapter, `tribe.fetch { ids }` row lookup, fixed-argv wake child.
  it("hosted wake follows the id a wakeup announced even when no window carries the row", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const capture = join(tmpDir, "wake.json")
    const wakeScript = join(tmpDir, "wake.mjs")
    writeFileSync(
      wakeScript,
      `import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3) }));\n`,
    )
    const id = "88888888-2222-4333-8444-555555555555"
    daemon = await spawnFakeDaemon(socketPath, {
      fetchEvents: [],
      idsRows: [{ id, type: "verdict", from: "@cto", to: "@agent/test", content: "DELIVERED_ANSWER" }],
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_HOSTED_WAKE_ARGV: JSON.stringify([BUN_BIN, wakeScript, capture]),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
    daemon.clients[0]?.write(makeNotification("wakeup", { message_id: id, latest_seq: 1, count: 1 }))
    await waitForCondition(() => existsSync(capture), "hosted wake named by the wakeup")
    expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual({
      argv: ["--input", id, "@agent/test", "--", `read your tribe inbox now: ${id}`],
    })
  }, 20_000)

  // @failure 44739: a hosted seat can miss a direct verdict when its inbox window has moved past the row and the
  //          announced-id lookup fails. The adapter printed a THROWN read only to stderr (a hosted launch reads none
  //          of it) and a malformed answer returned null with no warning; neither reached the delivery report, so a
  //          lost verdict looked like a row that simply did not qualify.
  // @level l2 @consumer real stdio adapter, `tribe.fetch { ids }` failure injection, per-pane delivery ledger.
  it("44739 a failed or unreadable announced-row lookup reaches the delivery ledger, and a readable skip stays silent", async () => {
    const id = "11111111-2222-4333-8444-555555555555"
    const cases: Array<{
      readonly label: string
      readonly opts: Parameters<typeof spawnFakeDaemon>[1]
      readonly expected: string | null
    }> = [
      {
        label: "RPC error",
        opts: { idsError: { code: -32603, message: "fixture lookup unavailable" } },
        expected: "fixture lookup unavailable",
      },
      {
        label: "malformed answer",
        opts: { idsText: "not json" },
        expected: "not a readable tribe.fetch result",
      },
      // The same daemon answering cleanly with no row for this id is an ordinary skip: not this seat's, settled, or
      // never woke it. It must record nothing and say nothing, or every clean lookup would read as a failure.
      { label: "clean skip", opts: { idsRows: [] }, expected: null },
    ]
    for (const { label, opts, expected } of cases) {
      const socketPath = join(tmpDir, `tribe-${label.replace(/\s+/gu, "-")}.sock`)
      const capture = join(tmpDir, `wake-${label.replace(/\s+/gu, "-")}.json`)
      const ledgerDir = join(tmpDir, `kpi-${label.replace(/\s+/gu, "-")}`)
      const wakeScript = join(tmpDir, "wake.mjs")
      writeFileSync(
        wakeScript,
        `import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3) }));\n`,
      )
      daemon = await spawnFakeDaemon(socketPath, { fetchEvents: [], ...opts })
      child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
        cwd: tmpDir,
        env: {
          ...fixtureEnv(),
          ...launchEnvironment(""),
          TRIBE_DELIVERY: "push",
          TRIBE_NO_AUTOSTART: "1",
          TRIBE_DELIVERY_LEDGER_DIR: ledgerDir,
          TRIBE_HOSTED_WAKE_ARGV: JSON.stringify([BUN_BIN, wakeScript, capture]),
        },
        stdio: ["pipe", "pipe", "pipe"],
      })
      const stderr = collectStderrText(child)
      await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
      writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
      const ledgerPath = deliveryLedgerPath({ pane: "@agent/test", env: { TRIBE_DELIVERY_LEDGER_DIR: ledgerDir } })
      expect(ledgerPath).not.toBeNull()
      daemon.clients[0]?.write(makeNotification("wakeup", { message_id: id, latest_seq: 1, count: 1 }))
      // The lookup is made with receipt:false in every case, so the read acknowledges nothing either way.
      await waitForCondition(
        () => daemon!.requests.some((row) => row.method === "tribe.fetch"),
        `${label}: announced-row lookup made`,
      )
      expect(
        daemon.requests
          .filter((row) => row.method === "tribe.fetch")
          .every((row) => (row.params as { receipt?: boolean }).receipt === false),
      ).toBe(true)
      if (expected === null) {
        await new Promise((resolveTick) => setTimeout(resolveTick, 300))
        expect(loadDeliveryLedger(ledgerPath!).state?.wakeFailures ?? []).toHaveLength(0)
        expect(stderr()).not.toContain("could not read announced row")
      } else {
        await waitForCondition(
          () => (loadDeliveryLedger(ledgerPath!).state?.wakeFailures?.length ?? 0) > 0,
          `${label}: lookup failure recorded in the delivery ledger`,
          { timeoutMs: 5_000 },
        )
        const failure = loadDeliveryLedger(ledgerPath!).state?.wakeFailures?.[0]
        expect(failure).toMatchObject({ rowId: id })
        expect(failure?.cause).toContain("announced-row lookup failed")
        expect(failure?.cause).toContain(expected)
        expect(failure?.cause).not.toContain("\n")
        // A lookup that failed cannot wake; the stderr line stays for an attached terminal (NO SILENT ERRORS).
        expect(existsSync(capture)).toBe(false)
        expect(stderr()).toContain(`could not read announced row ${id}`)
      }
      child?.kill("SIGTERM")
      child = undefined
      for (const socket of daemon?.clients ?? []) socket.destroy()
      await new Promise<void>((resolveClose) => daemon!.server.close(() => resolveClose()))
      daemon = undefined
    }
  }, 40_000)

  // @failure 33127: malformed optional wake config must be loud without losing the recipient's MCP tools.
  // @failure 44722: a verdict the daemon already marked delivered (`acted-after.ts` deliveredAnswer) is retired
  //          from attention before this drain sees it, so the ambient `events` window is its only surviving rail.
  //          A hosted seat's model is reached by the wake argv alone (its Claude channel is not rendered); without
  //          a wake here the row is acknowledged to the transport and never surfaces, which is silent loss.
  // @level l2 @consumer real stdio adapter, ambient event window, fixed-argv wake child.
  it("hosted wake fires for this seat's delivered answer in the ambient window, and only for it", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const capture = join(tmpDir, "wake-calls.jsonl")
    const wakeScript = join(tmpDir, "wake.mjs")
    writeFileSync(
      wakeScript,
      `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3) }) + '\\n');\n`,
    )
    const id = "44444444-2222-4333-8444-555555555555"
    daemon = await spawnFakeDaemon(socketPath, {
      fetchAttention: { actionable_unread: [] },
      fetchEvents: [
        {
          id: "55555555-2222-4333-8444-555555555555",
          type: "notify",
          from: "@cto",
          to: "@agent/test",
          content: "AMBIENT_ONLY",
        },
        {
          id: "66666666-2222-4333-8444-555555555555",
          type: "verdict",
          from: "@cto",
          to: "@dev/other",
          content: "NOT_YOURS",
        },
        {
          id: "77777777-2222-4333-8444-555555555555",
          type: "verdict",
          from: "@cto",
          to: "@agent/test",
          settled: true,
          content: "SETTLED",
        },
        { id: "not-a-uuid", type: "request", from: "@cto", to: "@agent/test", content: "UNNAMEABLE_ID" },
        {
          id,
          type: "verdict",
          from: "@cto",
          to: "@agent/test",
          content: "NEVER_PASS_THIS_BODY",
          ts: new Date().toISOString(),
        },
      ],
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_HOSTED_WAKE_ARGV: JSON.stringify([BUN_BIN, wakeScript, capture]),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForCondition(() => existsSync(capture), "hosted wake for an ambient delivered answer")
    // Let a second (wrong) wake land if one was issued, so the assertion is about the whole drain, not a race.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(
      readFileSync(capture, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { argv: string[] }),
    ).toEqual([{ argv: ["--input", id, "@agent/test", "--", `read your tribe inbox now: ${id}`] }])
  }, 20_000)

  // @failure 33127: malformed optional wake config must be loud without losing the recipient's MCP tools.
  // @level l2 @consumer adapter initialization and tools/list with invalid launch configuration.
  it.each(["not-json", "[]", '[""]', '["hab", 1]', '"hab run"'])(
    "hosted wake rejects malformed argv %s while MCP remains usable",
    async (argv) => {
      const socketPath = join(tmpDir, "tribe.sock")
      daemon = await spawnFakeDaemon(socketPath)
      child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
        cwd: tmpDir,
        env: { ...fixtureEnv(), ...launchEnvironment(""), TRIBE_NO_AUTOSTART: "1", TRIBE_HOSTED_WAKE_ARGV: argv },
        stdio: ["pipe", "pipe", "pipe"],
      })
      const stderr = collectStderrText(child)
      await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
      const reply = await writeJsonAndWaitForLine(
        child,
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        (line) => line.id === 2,
      )
      expect((reply.result as { tools?: unknown[] }).tools?.length).toBeGreaterThan(0)
      expect(stderr().match(/tribe hosted wake: TRIBE_HOSTED_WAKE_ARGV/g)).toHaveLength(1)
      expect(stderr()).toContain("hosted wake disabled")
    },
  )

  // @failure 33127: a failed or timed-out wake must neither acknowledge a ball nor block the MCP transport.
  // @level l2 @consumer real command failure/30-second timeout and concurrent recipient wakeups.
  it.each(["failure", "timeout"])(
    "hosted wake reports %s once, preserves unread attention, and keeps MCP usable",
    async (mode) => {
      const socketPath = join(tmpDir, "tribe.sock")
      const capture = join(tmpDir, "wake-calls.jsonl")
      const wakeScript = join(tmpDir, "wake.mjs")
      writeFileSync(
        wakeScript,
        `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, argv: process.argv.slice(4) }) + '\\n');
console.log('WAKE_CHILD_STDOUT_MUST_STAY_PRIVATE');
if (process.argv[3] === 'failure') { console.error('EXPECTED_WAKE_REFUSAL'); process.exit(7); }
setTimeout(() => process.exit(0), 35000);\n`,
      )
      const id = "11111111-2222-4333-8444-555555555555"
      const rows: Array<Record<string, unknown>> = [
        { id, type: "request", from: "@chief", content: "private request body" },
      ]
      daemon = await spawnFakeDaemon(socketPath, { fetchAttention: { actionable_unread: rows } })
      child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
        cwd: tmpDir,
        env: {
          ...fixtureEnv(),
          ...launchEnvironment(""),
          TRIBE_DELIVERY: "push",
          TRIBE_NO_AUTOSTART: "1",
          TRIBE_DELIVERY_LEDGER_DIR: join(tmpDir, "kpi"),
          TRIBE_HOSTED_WAKE_ARGV: JSON.stringify([BUN_BIN, wakeScript, capture, mode]),
        },
        stdio: ["pipe", "pipe", "pipe"],
      })
      const stderr = collectStderrText(child)
      let stdout = ""
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString()
      })
      await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
      writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
      daemon.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(() => existsSync(capture), "wake child started")
      if (mode === "timeout") {
        for (const nextId of ["22222222-2222-4333-8444-555555555555", "33333333-2222-4333-8444-555555555555"]) {
          rows.push({ id: nextId, type: "request", from: "@chief", content: "another private request" })
          daemon.clients[0]?.write(makeNotification("wakeup", {}))
        }
      }
      // This reply must arrive while the timeout case's child is still held, not after its 30-second deadline.
      await writeJsonAndWaitForLine(
        child,
        { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
        (line) => line.id === 3,
      )
      await waitForCondition(() => stderr().includes(`message ${id} failed:`), "loud hosted wake failure", {
        timeoutMs: 35_000,
      })
      expect(stderr().match(new RegExp(`message ${id} failed:`, "g"))).toHaveLength(1)
      expect(stderr()).toContain(mode === "timeout" ? "signal SIGKILL, timeout 30000ms" : "EXPECTED_WAKE_REFUSAL")
      // #37430 - the stderr line above has no reader in a hosted launch; the same
      // failure must survive the pane in the ledger the delivery report reads.
      const ledgerPath = deliveryLedgerPath({
        pane: "@agent/test",
        env: { TRIBE_DELIVERY_LEDGER_DIR: join(tmpDir, "kpi") },
      })
      expect(ledgerPath).not.toBeNull()
      await waitForCondition(
        () => (ledgerPath === null ? false : (loadDeliveryLedger(ledgerPath).state?.wakeFailures?.length ?? 0) > 0),
        "hosted wake failure recorded in the delivery ledger",
        { timeoutMs: 5_000 },
      )
      const recordedWakeFailure =
        ledgerPath === null ? undefined : loadDeliveryLedger(ledgerPath).state?.wakeFailures?.[0]
      expect(recordedWakeFailure).toMatchObject({ rowId: id })
      if (mode === "failure") expect(recordedWakeFailure?.cause).toContain("EXPECTED_WAKE_REFUSAL")
      // #39832 - the two rows added above wait their turn instead of being dropped, so count the
      // attempts for THIS id: the failing id is still reported exactly once.
      const attempts = readFileSync(capture, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { argv: string[] })
        .filter((call) => call.argv[1] === id)
      expect(attempts).toHaveLength(1)
      expect(
        daemon.requests
          .filter((row) => row.method === "tribe.fetch")
          .every((row) => (row.params as { receipt?: boolean }).receipt === false),
      ).toBe(true)
      expect(stdout).not.toContain("WAKE_CHILD_STDOUT_MUST_STAY_PRIVATE")
      await writeJsonAndWaitForLine(
        child,
        { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
        (line) => line.id === 4,
      )
    },
    45_000,
  )

  // @failure 39832: a wake that arrives while another wake's child still holds the seat must not be
  // dropped. Distinct rows are delivered one after another - the host queues the next behind the running
  // turn - so every wake the seat was told about ends up either opening a turn or holding a queue row.
  // @level l2 @consumer real stdio adapter, two actionable rows across two wakeups, held wake child.
  it("hosted wake delivers the next distinct row while another delivery is in flight", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const capture = join(tmpDir, "wake-calls.jsonl")
    const wakeScript = join(tmpDir, "wake.mjs")
    writeFileSync(
      wakeScript,
      `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, id: process.argv[4] }) + String.fromCharCode(10));
setTimeout(() => process.exit(0), 1200);\n`,
    )
    const firstId = "11111111-2222-4333-8444-555555555555"
    const secondId = "66666666-2222-4333-8444-555555555555"
    const rows: Array<Record<string, unknown>> = [
      { id: firstId, type: "request", from: "@chief", to: "@agent/test", content: "first private request" },
    ]
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention: { actionable_unread: rows } })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_HOSTED_WAKE_ARGV: JSON.stringify([BUN_BIN, wakeScript, capture]),
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForCondition(() => existsSync(capture), "first hosted wake child started")
    // While the first child still holds the seat, a SECOND row arrives (the pre-fix adapter dropped it
    // here, with no turn, no queue row and no error).
    rows.push({ id: secondId, type: "query", from: "@chief", to: "@agent/test", content: "second private request" })
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForCondition(
      () => readFileSync(capture, "utf8").trim().split("\n").length >= 2,
      "second distinct wake delivered after the held one",
      { timeoutMs: 10_000 },
    )
    const calls = readFileSync(capture, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string })
    expect(calls.map((call) => call.id)).toEqual([firstId, secondId])
  })

  // @failure 39832: `hab run --input` exit 6 (WAKE_QUEUED) means the host HOLD the wake behind a running
  // turn, not that delivery failed. Exit-only callers record failures, so this adapter must record it as
  // queued - a busy seat never reads as a broken one in `tribe health`.
  // @level l2 @consumer real stdio adapter, wake child exiting 6, per-pane delivery ledger.
  it("hosted wake records exit 6 as queued, never as a failed wake", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const capture = join(tmpDir, "wake-calls.jsonl")
    const wakeScript = join(tmpDir, "wake.mjs")
    writeFileSync(
      wakeScript,
      `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, id: process.argv[4] }) + String.fromCharCode(10));
console.error('hab run: WAKE_QUEUED: input held in the host queue until that turn ends');
process.exit(6);\n`,
    )
    const id = "11111111-2222-4333-8444-555555555555"
    const ledgerDir = join(tmpDir, "kpi")
    daemon = await spawnFakeDaemon(socketPath, {
      fetchAttention: {
        actionable_unread: [{ id, type: "request", from: "@chief", to: "@agent/test", content: "private" }],
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER_DIR: ledgerDir,
        TRIBE_HOSTED_WAKE_ARGV: JSON.stringify([BUN_BIN, wakeScript, capture]),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stderr = collectStderrText(child)
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    const ledgerPath = deliveryLedgerPath({ pane: "@agent/test", env: { TRIBE_DELIVERY_LEDGER_DIR: ledgerDir } })
    expect(ledgerPath).not.toBeNull()
    await waitForCondition(
      () => (ledgerPath === null ? false : (loadDeliveryLedger(ledgerPath).state?.wakeQueued?.length ?? 0) > 0),
      "queued hosted wake recorded in the delivery ledger",
      { timeoutMs: 10_000 },
    )
    const state = ledgerPath === null ? undefined : loadDeliveryLedger(ledgerPath).state
    expect(state?.wakeFailures ?? []).toHaveLength(0)
    expect(state?.wakeQueued?.[0]).toMatchObject({ rowId: id })
    expect(state?.wakeQueued?.[0]?.cause).toContain("WAKE_QUEUED")
    await waitForCondition(() => stderr().includes("queued behind a running turn"), "queued line on stderr")
    expect(stderr()).not.toContain(`message ${id} failed:`)
  })

  // @failure 41281: a hosted seat woken by webhook must get ONE signed POST per drain, never one per row, and the
  // POST must carry no message body and no id - only the seat and the read directive.
  // @level l2 @consumer real stdio adapter drain, ahpd-shaped signed webhook endpoint verifying Standard Webhooks.
  it("41281 REQ 1-2: a drain with five qualifying rows sends exactly one signed webhook POST of {thread,text}", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const endpoint = await startWebhookEndpoint([202])
    const rows = ["1", "2", "3", "4", "5"].map((n) => ({
      id: `${n.repeat(8)}-2222-4333-8444-555555555555`,
      type: "request",
      from: "@chief",
      to: "@agent/test",
      content: "PRIVATE_BODY_NEVER_POSTED",
    }))
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention: { actionable_unread: rows } })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER_DIR: join(tmpDir, "kpi"),
        ...webhookEnv(endpoint.url),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    try {
      await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
      writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
      daemon.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(() => endpoint.received.length >= 1, "webhook POST", { timeoutMs: 10_000 })
      // A second wakeup re-presents the same five rows: nothing new, so no second POST.
      daemon.clients[0]?.write(makeNotification("wakeup", {}))
      await new Promise((resolveTick) => setTimeout(resolveTick, 500))
      expect(endpoint.received).toHaveLength(1)
      expect(endpoint.received[0]!.body).toBe(
        JSON.stringify({ thread: "@agent/test", text: "read your tribe inbox now" }),
      )
      expect(endpoint.received[0]!.contentType).toBe("application/json")
      expect(endpoint.received[0]!.signatureValid).toBe(true)
    } finally {
      await new Promise<void>((resolveClose) => endpoint.server.close(() => resolveClose()))
    }
  })

  // @failure 41281: a failed webhook wake must be recorded in the ledger `tribe health` reads and retried under the
  // SAME webhook-id (the receiver dedupes ids), and a landed retry must cure the record.
  // @level l2 @consumer real stdio adapter, per-pane delivery ledger, endpoint answering 503 then 202.
  it("41281 REQ 4-6: a 503 is recorded with its cause, retried under the same webhook-id, and cured on 202", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const ledgerDir = join(tmpDir, "kpi")
    const endpoint = await startWebhookEndpoint([503, 202])
    const id = "11111111-2222-4333-8444-555555555555"
    daemon = await spawnFakeDaemon(socketPath, {
      fetchAttention: { actionable_unread: [{ id, type: "query", from: "@chief", to: "@agent/test", content: "x" }] },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER_DIR: ledgerDir,
        ...webhookEnv(endpoint.url),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stderr = collectStderrText(child)
    try {
      await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
      writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
      const ledgerPath = deliveryLedgerPath({ pane: "@agent/test", env: { TRIBE_DELIVERY_LEDGER_DIR: ledgerDir } })
      expect(ledgerPath).not.toBeNull()
      daemon.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => (loadDeliveryLedger(ledgerPath!).state?.wakeFailures?.length ?? 0) > 0,
        "webhook failure recorded in the delivery ledger",
        { timeoutMs: 10_000 },
      )
      expect(loadDeliveryLedger(ledgerPath!).state?.wakeFailures?.[0]).toMatchObject({
        rowId: id,
        cause: "webhook POST 503: endpoint says 503",
      })
      await waitForCondition(() => endpoint.received.length >= 2, "webhook retry", { timeoutMs: 10_000 })
      expect(endpoint.received[1]!.id).toBe(endpoint.received[0]!.id)
      expect(endpoint.received.every((row) => row.signatureValid)).toBe(true)
      await waitForCondition(
        () => (loadDeliveryLedger(ledgerPath!).state?.wakeFailures?.length ?? 0) === 0,
        "landed retry cures the webhook failure record",
        { timeoutMs: 5_000 },
      )
      expect(stderr()).toContain("webhook POST 503")
      expect(stderr()).not.toContain(WEBHOOK_SECRET)
    } finally {
      await new Promise<void>((resolveClose) => endpoint.server.close(() => resolveClose()))
    }
  })

  // @failure 41281: half a webhook config must not start a seat that silently cannot be woken.
  // @level l2 @consumer real stdio adapter launch with the URL and no secret file.
  it("41281 REQ config: a webhook URL without a secret file refuses at launch, naming the variable", async () => {
    child = spawn(BUN_BIN, [ADAPTER, "--socket", join(tmpDir, "tribe.sock"), "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_HOSTED_WEBHOOK_URL: "http://127.0.0.1:41991/plugins/webhook/probe-step7",
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stderr = collectStderrText(child)
    const exit = await waitForExit(child, { timeoutMs: 10_000 })
    expect(exit.code).not.toBe(0)
    expect(stderr()).toContain("TRIBE_HOSTED_WEBHOOK_URL is set but TRIBE_HOSTED_WEBHOOK_SECRET_FILE is not")
  })

  // @failure 26564: configured push is not confirmed push; malformed register ACK must leave stdio/tools usable.
  // @level l2 @consumer native MCP delivery capability and startup confirmation
  it.each([
    { transportDelivery: undefined },
    { transportDelivery: "sometimes" },
    { delivery: undefined },
    { delivery: "pull" },
  ])("keeps tools open and capability pull for invalid register ACK %j", async (registerAck) => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, { registerAck })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const init = await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(() => daemon!.requests.some((r) => r.method === "tribe.members"), "registration banner")
    const list = await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2)
    expect(inboxWaitCapability(list)).toMatchObject({
      delivery: "pull",
      acknowledgement: { acknowledged: false, cause: expect.any(String) },
    })
    expect(initInstructions(init)).toContain("startup banner")
    const members = await writeJsonAndWaitForLine(child, callToolPayload(3, "members", {}), (line) => line.id === 3)
    expect(members).toHaveProperty("result.content")
    expect(child.exitCode).toBeNull()
    await waitForCondition(
      () => stdout.some((line) => JSON.stringify(line).includes("unacknowledged")),
      "unacknowledged startup cause",
    )
    await waitForCondition(
      () => readFileSync(join(tmpDir, "adapter.log"), "utf8").includes("delivery acknowledgement"),
      "acknowledgement diagnostic log",
    )
  })

  /**
   * @failure A tool call that throws inside the stdio adapter is caught and returned as a normal
   *          result with no isError, so a host that keys on isError reads a transport failure as
   *          success (@ag/tribe/27428).
   * @level l2
   * @consumer MCP CallToolResult consumers of both wire adapters
   */
  it("marks a thrown tool call as an error result instead of a successful one", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      toolError: { code: -32010, message: "daemon refused the tool call", method: "tribe.pending" },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    const refusal = await writeJsonAndWaitForLine(
      child,
      callToolPayload(2, "pending", { owner: "@agent/test" }),
      (line) => line.id === 2,
    )
    expect(refusal).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining("daemon refused the tool call") }] },
    })
  })

  it("pull delivery does not advertise or emit Claude-only channel notifications", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, { registerAck: { delivery: "push" } })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)

    writeJson(child, initializePayload(1))
    const init = await waitForLine(child, (line) => line.id === 1)
    expect(JSON.stringify(init)).not.toContain("claude/channel")
    expect(JSON.stringify(init)).not.toContain("New messages also arrive inline as <channel> envelopes")
    expect(JSON.stringify(init)).toContain("This session is pull-delivery")

    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(
      () => daemon!.requests.some((request) => request.method === "tribe.members"),
      "own pull ACK beside push sibling",
    )
    const list = await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2)
    expect(inboxWaitCapability(list)).toMatchObject({ delivery: "pull", acknowledgement: { acknowledged: true } })

    daemon.clients[0]?.write(makeNotification("channel", { from: "chief", type: "request", content: "status?" }))
    await new Promise((resolveTick) => setTimeout(resolveTick, 250))

    expect(stdout.some((line) => line.method === "notifications/claude/channel")).toBe(false)
  })

  it("pull delivery forces tribe.join to pull even when the model requests push", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2)

    await writeJsonAndWaitForLine(
      child,
      callToolPayload(3, "join", { name: "@agent/test", delivery: "push" }),
      (line) => line.id === 3,
    )

    const joinRequest = daemon.requests.find((msg) => msg.method === "tribe.join") as
      | { params?: { delivery?: string } }
      | undefined
    expect(joinRequest?.params?.delivery).toBe("pull")
  })

  // @failure A configured watch registers as watch but omits its role claim on the ordinary MCP join.
  // @level l2 @consumer configured-watch stdio MCP callers
  // Delivery-mode coverage never configures watch or checks both daemon role claims.
  it("explicitly claims configured watch on both register and ordinary MCP join", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, { registerAck: { role: "watch" }, joinAck: { role: "watch" } })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test", "--role", "watch"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_REQUIRE_JOIN: "1",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2)
    expect(daemon.requests.find((request) => request.method === "register")?.params).toMatchObject({ role: "watch" })

    const joined = await writeJsonAndWaitForLine(
      child,
      callToolPayload(3, "join", { name: "@agent/test" }),
      (line) => line.id === 3,
    )
    expect(joined).toHaveProperty("result.content")
    expect(daemon.requests.find((request) => request.method === "tribe.join")?.params).toMatchObject({ role: "watch" })
  })

  it("pull delivery seeds an explicit TRIBE_NAME persona at initial register", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_NAME: "@chief",
        TRIBE_DELIVERY: "pull",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { name?: string; delivery?: string; role?: string } }
      | undefined
    expect(register?.params?.name).toBe("@chief")
    expect(register?.params?.delivery).toBe("pull")
    expect(register?.params?.role).toBe("member")
  })

  /**
   * @failure A managed daemon refuses a tokenless persona but stdio stays alive with advertised tools and retries.
   * @level l1
   * @consumer 26524: the daemon refusal is terminal and visible to the host.
   */
  it("exits on a managed daemon's missing identity token refusal before serving tools", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      registerError: {
        code: -32003,
        message:
          "register refused: explicit persona @chief has a missing HAB_ID_TOKEN; launch through hab or join without a persona name",
        data: { kind: "identity-token-missing" },
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@chief"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        HAB_ID_TOKEN: "",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stderr = new Promise<string>((resolveStderr) => {
      let output = ""
      child!.stderr.on("data", (chunk: Buffer | string) => {
        output += chunk.toString()
      })
      child!.stderr.on("close", () => resolveStderr(output))
    })
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    const tool = await writeJsonAndWaitForLine(child, callToolPayload(2, "members", {}), (line) => line.id === 2)
    expect(tool).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining("HAB_ID_TOKEN") }] },
    })
    const [exit, errorText] = await Promise.all([waitForExit(child), stderr])
    expect(exit.code).toBe(2)
    expect(errorText).toContain("@chief")
    expect(errorText).toContain("HAB_ID_TOKEN")
    expect(daemon.requests.filter((request) => request.method === "register")).toHaveLength(1)
  })

  it("exits after a missing-token refusal on re-register instead of retrying", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      registerErrorAfter: 2,
      registerError: {
        code: -32003,
        message:
          "register refused: explicit persona @chief has a missing HAB_ID_TOKEN; launch through hab or join without a persona name",
        data: { kind: "identity-token-missing" },
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@chief"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        HAB_ID_TOKEN: "",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stderr = new Promise<string>((resolveStderr) => {
      let output = ""
      child!.stderr.on("data", (chunk: Buffer | string) => {
        output += chunk.toString()
      })
      child!.stderr.on("close", () => resolveStderr(output))
    })
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    await waitForCondition(
      () => daemon!.requests.some((request) => request.method === "tribe.members"),
      "initial registration",
    )
    daemon.clients.at(-1)?.destroy()
    const [exit, errorText] = await Promise.all([waitForExit(child), stderr])
    expect(exit.code).toBe(2)
    expect(errorText).toContain("HAB_ID_TOKEN")
    expect(daemon.requests.filter((request) => request.method === "register")).toHaveLength(2)
  })

  it("21768: seeds a nested successor persona at initial register", async () => {
    // Live 2026-07-22: `@chief/@ci/next` failed the pre-seed predicate at the
    // SECOND sigil, so the seat registered unnamed and sat as `unknown-cmayz`
    // for 4m17s while everything addressed to its persona was dropped.
    // `$up @role/next` is a first-class launch surface, so every successor
    // rotation carried that blind window.
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_NAME: "@chief/@ci/next",
        TRIBE_REQUIRE_JOIN: "1",
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { name?: string } }
      | undefined
    expect(register?.params?.name).toBe("@chief/@ci/next")
  })

  it("21768: a well-formed sigil-less launch name still registers unnamed, not fatally", async () => {
    // The fail-loud line is MALFORMED vs. merely sigil-less. A bare name is a
    // legitimate unidentified session (the daemon accepts `ci`, `agent/7`), so
    // it must keep the old behaviour: not pre-seeded under require-join, joins
    // from inside. Drawing the line at "not an @persona" instead broke the
    // degrade and version-skew suites, which launch as `degrade-test` /
    // `skew-test`.
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "degrade-test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_REQUIRE_JOIN: "1",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { name?: string } }
      | undefined
    expect(register).toBeDefined()
    expect(register?.params?.name).toBeUndefined()
  })

  it("21768: fails loudly when an explicitly requested launch name is malformed", async () => {
    // A name that could never be a valid tribe name is an operator error: the
    // daemon would reject it at register/join anyway, so degrading to an
    // `unknown-<rand>` placeholder only converts a fixable startup error into
    // minutes of silently dropped messages.
    const socketPath = join(tmpDir, "tribe.sock")
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_NAME: "@Chief Next",
        TRIBE_REQUIRE_JOIN: "1",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stderr = new Promise<string>((resolveStderr) => {
      let output = ""
      child!.stderr.on("data", (chunk: Buffer | string) => {
        output += chunk.toString()
      })
      child!.stderr.on("close", () => resolveStderr(output))
    })

    const [exit, errorText] = await Promise.all([waitForExit(child), stderr])
    expect(exit.code).not.toBe(0)
    expect(errorText).toContain('Invalid TRIBE_NAME="@Chief Next"')
  })

  it("declares a configured notification filter during initial registration", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@fleet"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_FILTER_MODE: "focus",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_REQUIRE_JOIN: "0",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { name?: string; delivery?: string; filterMode?: string } }
      | undefined
    expect(register?.params).toMatchObject({ name: "@fleet", delivery: "push", filterMode: "focus" })
  })

  it("fails loudly on an invalid launch notification filter", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@fleet"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_FILTER_MODE: "everything",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stderr = new Promise<string>((resolveStderr) => {
      let output = ""
      child!.stderr.on("data", (chunk: Buffer | string) => {
        output += chunk.toString()
      })
      child!.stderr.on("close", () => resolveStderr(output))
    })

    const [exit, errorText] = await Promise.all([waitForExit(child), stderr])
    expect(exit.code).not.toBe(0)
    expect(errorText).toContain('Invalid TRIBE_FILTER_MODE="everything"; expected focus|normal|ambient')
  })

  it("21049: explicit persona registration carries launch identity with takeover", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/9"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_TAKEOVER: "1",
        ...launchEnvironment("provider-launch-a"),
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { name?: string; takeover?: boolean; launchId?: string; launchParentPid?: number } }
      | undefined
    expect(register?.params?.name).toBe("@agent/9")
    expect(register?.params?.takeover).toBe(true)
    expect(register?.params?.launchId).toBe("provider-launch-a::%40agent%2F9")
    expect(register?.params?.launchParentPid).toBe(process.pid)
  })

  it("21049: absent launch identity preserves legacy per-transport registration", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/9"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_TAKEOVER: "1",
        ...launchEnvironment(""),
        TRIBE_LAUNCH_PARENT_PID: "",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { launchId?: string; launchParentPid?: number } }
      | undefined
    expect(register?.params && "launchId" in register.params).toBe(false)
    expect(register?.params && "launchParentPid" in register.params).toBe(false)
  })

  // 25074 3c-2b (@cto def441bf): a seat launched by its token inherits no TRIBE_LAUNCH_ID. Its adapter registers by the
  // token with its launch parent pid, and the daemon keys it `<sid>@<gen>`.
  it("25074: a token with no launch id registers by the token and its launch parent pid, sending no launch id", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/9"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_TAKEOVER: "1",
        TRIBE_LAUNCH_ID: "",
        HAB_ID_TOKEN: "seat-token",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { launchId?: string; launchParentPid?: number; idToken?: string } }
      | undefined
    expect(register?.params?.idToken).toBe("seat-token")
    expect(register?.params && "launchId" in register.params).toBe(false)
    expect(register?.params?.launchParentPid).toBe(process.pid)
  })

  it("21049: takeover is a launch capability and is not replayed after reconnect", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@chief"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_TAKEOVER: "1",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    await waitForCondition(
      () =>
        daemon!.requests.filter((msg) => msg.method === "register").length === 1 &&
        daemon!.requests.some((msg) => msg.method === "tribe.members"),
      "completed initial adapter registration",
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 50))

    daemon.clients.at(-1)?.destroy()
    await waitForCondition(
      () => daemon!.requests.filter((msg) => msg.method === "register").length >= 2,
      "adapter reconnect registration",
    )

    const registrations = daemon.requests.filter((msg) => msg.method === "register") as Array<{
      params?: { name?: string; takeover?: boolean }
    }>
    expect(registrations[0]?.params).toMatchObject({ name: "@chief", takeover: true })
    expect(registrations[1]?.params?.name).toBe("@chief")
    expect(registrations[1]?.params && "takeover" in registrations[1].params).toBe(false)
  })

  // @failure 28743: since 28691 the wire daemon restarts on every promotion; a
  //          startup banner re-sent on each reconnect woke every idle Claude seat
  //          as a user turn (~60 extra model turns an hour while quota pacing).
  // @level l2 @consumer native MCP delivery capability and startup confirmation
  it("28743: a reconnect with an unchanged acknowledged delivery mode re-emits no startup banner", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const startupBanners = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from === "tribe-startup" &&
          !JSON.stringify(line).includes("unavailable — running solo"),
      )
    const membersProbes = () => daemon!.requests.filter((msg) => msg.method === "tribe.members").length

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    // First connect emits the banner exactly once (the members probe is the banner path).
    await waitForCondition(() => startupBanners().length === 1, "first-connect startup banner")
    expect(membersProbes()).toBe(1)

    // Drop the socket; the adapter reconnects to the same daemon with the same ack.
    daemon.clients.at(-1)?.destroy()
    await waitForCondition(
      () => daemon!.requests.filter((msg) => msg.method === "register").length >= 2,
      "adapter reconnect registration",
      { timeoutMs: 10_000 },
    )
    // A tool round trip after the reconnect proves onConnect finished — so the
    // banner decision has been made.
    await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2, { timeoutMs: 10_000 })
    await new Promise((resolveTick) => setTimeout(resolveTick, 200))

    expect(child.exitCode).toBeNull()
    // Unchanged mode → the second connect is silent: no banner, and the banner
    // path did not run (its only `tribe.members` caller fired once).
    expect(startupBanners()).toHaveLength(1)
    expect(membersProbes()).toBe(1)
  })

  // @failure 28743: suppression must not hide a real delivery-mode change.
  // @level l2 @consumer native MCP delivery capability and startup confirmation
  it("28743: a reconnect whose acknowledged delivery mode changed still emits the startup banner", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      // First connect: malformed ack → unacknowledged (pull).
      registerAck: { transportDelivery: "sometimes" },
      // Reconnect: a well-formed push ack → acknowledged push.
      registerAckOnReconnect: { transportDelivery: "push", delivery: "push" },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const startupBanners = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from === "tribe-startup" &&
          !JSON.stringify(line).includes("unavailable — running solo"),
      )

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(() => startupBanners().length === 1, "first-connect startup banner")
    expect(JSON.stringify(startupBanners()[0])).toContain("unacknowledged")

    daemon.clients.at(-1)?.destroy()
    await waitForCondition(
      () => daemon!.requests.filter((msg) => msg.method === "register").length >= 2,
      "adapter reconnect registration",
      { timeoutMs: 10_000 },
    )
    await waitForCondition(() => startupBanners().length === 2, "changed-mode reconnect banner", {
      timeoutMs: 10_000,
    })
    const reconnectContent = (startupBanners()[1]?.params as { content?: string } | undefined)?.content ?? ""
    expect(reconnectContent).toContain("tribe @agent/test push")
    expect(reconnectContent).not.toContain("\n")
    expect(reconnectContent.length).toBeLessThanOrEqual(100)
    expect(child.exitCode).toBeNull()
  })

  // 29162 + 31111 — the startup banner IS the one-line headline a seat reads at
  // startup: `tribe <seat> <delivery> · <up> · missing <seats>`, with no peer
  // roster or `chief:` line.
  it("29162: the startup banner names the missing seats from the members headline on one line (31111)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      membersReply: {
        sessions: [],
        headline: "tribe members: 8 MISSING (no transport) — 19/23 expected seats connected; missing: @chief, @dev/5",
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        // push is what emits Claude-only channel notifications (the banner); with
        // no auto-join the first connect still announces the pre-join pull banner.
        TRIBE_DELIVERY: "push",
        // Pin an unjoined fixture even when the caller auto-joins (a seat carries
        // TRIBE_REQUIRE_JOIN=0) or resumes joined: either makes the first banner push.
        TRIBE_REQUIRE_JOIN: "1",
        TRIBE_PLUGIN_RESUME_JOINED: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const startupBanners = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from === "tribe-startup" &&
          !JSON.stringify(line).includes("unavailable — running solo"),
      )

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(() => startupBanners().length === 1, "startup banner carrying the members headline")
    const bannerContent = (startupBanners()[0]?.params as { content?: string } | undefined)?.content ?? ""
    expect(bannerContent).toBe("tribe @agent/test pull · 19/23 up · missing @chief @dev/5")
    expect(bannerContent.length).toBeLessThanOrEqual(100)
    expect(bannerContent).not.toContain("peers")
    expect(bannerContent).not.toContain("chief:")
    expect(child.exitCode).toBeNull()
  })

  // @failure 28743: an explicit join announces push after a pull first connect;
  //          if the cache does not learn it, the next unchanged reconnect
  //          re-announces a mode the seat was already told about.
  // @level l2 @consumer native MCP delivery capability and startup confirmation
  it("28743: an explicit join then an unchanged reconnect emits no extra startup banner", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        // Pin an unjoined fixture even when the caller auto-joins or resumes joined.
        TRIBE_REQUIRE_JOIN: "1",
        TRIBE_PLUGIN_RESUME_JOINED: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const startupBanners = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from === "tribe-startup" &&
          !JSON.stringify(line).includes("unavailable — running solo"),
      )
    const membersProbes = () => daemon!.requests.filter((msg) => msg.method === "tribe.members").length

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    // First connect: the pre-join pull banner.
    await waitForCondition(() => startupBanners().length === 1, "first-connect startup banner")
    expect((startupBanners()[0]?.params as { content?: string } | undefined)?.content).toContain(
      "tribe @agent/test pull",
    )

    // The model joins: push is acknowledged and the join emits its own banner.
    await writeJsonAndWaitForLine(
      child,
      callToolPayload(2, "join", { name: "@agent/test", delivery: "push" }),
      (line) => line.id === 2,
      { timeoutMs: 10_000 },
    )
    await waitForCondition(() => startupBanners().length === 2, "join acknowledgement banner")
    expect((startupBanners()[1]?.params as { content?: string } | undefined)?.content).toContain(
      "tribe @agent/test push",
    )

    daemon.clients.at(-1)?.destroy()
    await waitForCondition(
      () => daemon!.requests.filter((msg) => msg.method === "register").length >= 2,
      "adapter reconnect registration",
      { timeoutMs: 10_000 },
    )
    await writeJsonAndWaitForLine(child, toolsListPayload(3), (line) => line.id === 3, { timeoutMs: 10_000 })
    await new Promise((resolveTick) => setTimeout(resolveTick, 200))

    expect(child.exitCode).toBeNull()
    // The reconnect acknowledges the SAME push mode the join already announced:
    // no third banner and no second members probe.
    expect(startupBanners()).toHaveLength(2)
    expect(membersProbes()).toBe(1)
  })

  // @failure 28743: a wire restart replaces the adapter child inside ONE provider
  //          session. A fresh process is "first connect" by construction, so the
  //          banner fired again and woke every idle Claude seat as a user turn.
  // @level l2 @consumer native MCP delivery capability and startup confirmation
  it("28743: a replaced adapter seeded with the announced mode emits no startup banner", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_NO_AUTOSTART: "1",
        // The supervisor's memory of what this provider session already heard.
        TRIBE_PLUGIN_ANNOUNCED_DELIVERY: "push/push",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const startupBanners = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from === "tribe-startup" &&
          !JSON.stringify(line).includes("unavailable — running solo"),
      )

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    // A tool round trip proves onConnect finished, so the banner decision was made.
    await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2, { timeoutMs: 10_000 })
    await new Promise((resolveTick) => setTimeout(resolveTick, 200))

    expect(child.exitCode).toBeNull()
    expect(startupBanners()).toHaveLength(0)
    // The seed suppresses the banner path itself, so it never probes members.
    expect(daemon.requests.filter((msg) => msg.method === "tribe.members")).toHaveLength(0)
  })

  // @failure 28743: the seed is a memory of the last ANNOUNCED mode, never a
  //          suppress flag — a changed mode must still reach the seat.
  // @level l2 @consumer native MCP delivery capability and startup confirmation
  it("28743: a replaced adapter seeded with a different mode still emits the startup banner", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_PLUGIN_ANNOUNCED_DELIVERY: "pull/pull",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const startupBanners = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from === "tribe-startup" &&
          !JSON.stringify(line).includes("unavailable — running solo"),
      )

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(() => startupBanners().length === 1, "changed-mode startup banner")

    expect((startupBanners()[0]?.params as { content?: string } | undefined)?.content).toContain(
      "tribe @agent/test push",
    )
  })

  // @failure 28743: an unreadable seed must never suppress — it announces as on a
  //          first launch and names the discard once, so the failure is visible.
  // @level l2 @consumer native MCP delivery capability and startup confirmation
  it("28743: an unparseable seed announces the banner and logs why it was ignored", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const debugLog = join(tmpDir, "adapter.log")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_PLUGIN_ANNOUNCED_DELIVERY: "sometimes",
        DEBUG_LOG: debugLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const startupBanners = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from === "tribe-startup" &&
          !JSON.stringify(line).includes("unavailable — running solo"),
      )

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(() => startupBanners().length === 1, "unparseable-seed startup banner")

    await waitForCondition(
      () =>
        existsSync(debugLog) && readFileSync(debugLog, "utf8").includes("unparseable TRIBE_PLUGIN_ANNOUNCED_DELIVERY"),
      "unparseable seed log line",
      { timeoutMs: 5_000 },
    )
  })

  // @failure 26564: a disconnected push adapter must withdraw its acknowledged push capability.
  // @level l2 @consumer tools/list through the native adapter during reconnect and recovery
  it("21049: repeated legacy reconnect conflicts keep native MCP alive, withdraw push, and recover", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      registerError: {
        code: -32000,
        message: 'Name "@chief" is already taken by live pid 4242',
        data: { existing_names: ["@chief"], holder_pid: 4242 },
      },
      registerErrorAfter: 2,
      registerErrorUntil: 3,
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@chief"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_PLUGIN_RESUME_JOINED: "0",
        TRIBE_TAKEOVER: "1",
        ...launchEnvironment(""),
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    // 21049 drives two full reconnect cycles through a real subprocess; the
    // shared waitForLine/waitForCondition defaults (2s / 3s) are sized for
    // simple single round trips and were the actual mechanism behind this
    // test's flakes under CI/full-suite contention — not an ordering race
    // (@km/tribe/ci-deflake-wire-daemon). Widened explicitly here rather than
    // raising the shared defaults, which 27 other call sites in this file
    // also rely on.
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1, { timeoutMs: 10_000 })
    await waitForCondition(
      () => daemon!.requests.some((msg) => msg.method === "tribe.members"),
      "completed initial adapter registration",
      { timeoutMs: 10_000 },
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 50))

    const initialList = await writeJsonAndWaitForLine(child, toolsListPayload(1000), (line) => line.id === 1000)
    expect(inboxWaitCapability(initialList)).toMatchObject({ delivery: "push" })

    daemon.clients.at(-1)?.destroy()
    await waitForCondition(
      () => daemon!.requests.filter((msg) => msg.method === "register").length === 2,
      "transient reconnect registration conflict",
      { timeoutMs: 10_000 },
    )

    expect(child.exitCode).toBeNull()
    const disconnectedList = await writeJsonAndWaitForLine(child, toolsListPayload(1001), (line) => line.id === 1001)
    expect(inboxWaitCapability(disconnectedList)).toMatchObject({
      delivery: "pull",
      acknowledgement: { acknowledged: false, cause: expect.any(String) },
    })
    const closedReplyPromise = waitForLine(child, (line) => line.id === 2, { timeoutMs: 10_000 })
    writeJson(child, callToolPayload(2, "members", {}))
    const closedReply = (await closedReplyPromise) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }
    const closedText = closedReply.result?.content?.[0]?.text ?? ""
    expect(closedReply.result?.isError).toBe(true)
    expect(closedText).toContain("required MCP tribe status=closed")
    expect(closedText).toContain('Name "@chief" is already taken by live pid 4242')
    expect(closedText).toContain("launch_id=missing")
    expect(closedText).toContain(`transport_pid=${child.pid}`)
    expect(closedText).toContain("reconnect_attempts=1")

    await waitForCondition(
      () => daemon!.requests.filter((msg) => msg.method === "register").length >= 3,
      "second consecutive reconnect registration conflict",
      { timeoutMs: 10_000 },
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 50))
    expect(child.exitCode).toBeNull()

    const repeatedClosedReplyPromise = waitForLine(child, (line) => line.id === 3, { timeoutMs: 10_000 })
    writeJson(child, callToolPayload(3, "members", {}))
    const repeatedClosedReply = (await repeatedClosedReplyPromise) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }
    const repeatedClosedText = repeatedClosedReply.result?.content?.[0]?.text ?? ""
    expect(repeatedClosedReply.result?.isError).toBe(true)
    expect(repeatedClosedText).toContain("required MCP tribe status=closed")
    expect(repeatedClosedText).toContain('Name "@chief" is already taken by live pid 4242')
    expect(repeatedClosedText).toContain("reconnect_attempts=2")

    await waitForCondition(
      () => daemon!.requests.filter((msg) => msg.method === "register").length >= 4,
      "automatic reconnect after repeated conflicts",
      { timeoutMs: 10_000 },
    )
    // The daemon seeing the 4th register does not mean the client has installed
    // its successor yet; until it does, a call rejects with exactly the 22994
    // reconnect text and callers retry. Retry past only that text.
    type ToolReply = { result?: { isError?: boolean; content?: Array<{ text?: string }> } }
    let liveReply: ToolReply = {}
    for (let id = 4; id < 4 + 50; id++) {
      const replyPromise = waitForLine(child, (line) => line.id === id, { timeoutMs: 10_000 })
      writeJson(child, callToolPayload(id, "members", {}))
      liveReply = (await replyPromise) as ToolReply
      if (!liveReply.result?.content?.[0]?.text?.includes("daemon connection closed; reconnecting")) break
      await new Promise((resolveTick) => setTimeout(resolveTick, 100))
    }

    expect(child.exitCode).toBeNull()
    expect(liveReply.result?.isError).not.toBe(true)
    expect(liveReply.result?.content?.[0]?.text).toContain('"sessions":[]')
    const recoveredList = await writeJsonAndWaitForLine(child, toolsListPayload(1002), (line) => line.id === 1002)
    expect(inboxWaitCapability(recoveredList)).toMatchObject({
      delivery: "push",
      acknowledgement: { acknowledged: true },
    })
    const registrations = daemon.requests.filter((msg) => msg.method === "register") as Array<{
      params?: { takeover?: boolean }
    }>
    expect(registrations).toHaveLength(4)
    expect(registrations[1]?.params && "takeover" in registrations[1].params).toBe(false)
    expect(registrations[2]?.params && "takeover" in registrations[2].params).toBe(false)
    expect(registrations[3]?.params && "takeover" in registrations[3].params).toBe(false)
  }, 60_000)

  it("21049: a managed tool call recovers an initially unavailable daemon before reporting health", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const logPath = join(tmpDir, "adapter.log")
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@chief"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_TAKEOVER: "1",
        ...launchEnvironment("provider-launch-a"),
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: logPath,
        LOG_LEVEL: "warn",
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    await waitForCondition(
      () => existsSync(logPath) && readFileSync(logPath, "utf8").includes("tribe daemon unavailable"),
      "initial daemon-unavailable state",
    )

    daemon = await spawnFakeDaemon(socketPath)
    const replyPromise = waitForLine(child, (line) => line.id === 2)
    writeJson(child, callToolPayload(2, "members", {}))
    const reply = (await replyPromise) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }

    expect(child.exitCode).toBeNull()
    expect(reply.result?.isError).not.toBe(true)
    expect(reply.result?.content?.[0]?.text).toContain('"sessions":[]')
    expect(daemon.requests.some((msg) => msg.method === "register")).toBe(true)
  })

  it("20703: without TRIBE_TAKEOVER, register never carries a takeover key", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/9"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_TAKEOVER: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { name?: string; takeover?: boolean } }
      | undefined
    expect(register?.params?.name).toBe("@agent/9")
    expect(register?.params && "takeover" in register.params).toBe(false)
  })

  it("explicit managed persona name conflicts fail loud instead of degrading to solo", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      registerError: {
        code: -32000,
        message: 'Name "@agent/test" is already taken by live pid 4242',
        data: { existing_names: ["@agent/test"], holder_pid: 4242 },
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    const exit = await waitForExit(child)

    expect(exit.code).not.toBe(0)
    expect(daemon.requests.some((msg) => msg.method === "register")).toBe(true)
  })

  it("advertises pullTransport metadata in tools/list", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_PULL_TRANSPORT: "cli",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    writeJson(child, toolsListPayload(2))
    const list = await waitForLine(child, (line) => line.id === 2)

    const tools = ((list.result as { tools?: Array<Record<string, unknown>> } | undefined)?.tools ?? []) as Array<{
      name?: string
      description?: string
      _meta?: Record<string, unknown>
    }>
    const waitTool = tools.find((tool) => tool.name === "inbox.wait")
    expect(waitTool?.description).toContain("pullTransport=cli")
    expect(waitTool?._meta?.["tribe.deliveryCapability"]).toMatchObject({
      delivery: "pull",
      pullTransport: "cli",
      idleStrategy: "cli-inbox-wait",
    })
  })

  it("bridges tools/list and tools/call for inbox.wait with structured content", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      inboxWaitResult: {
        status: "woken",
        session: "@agent/test",
        unread_count: 2,
        oldest_unread_age_min: 1,
        oldest_unread_ts: 123,
        waited_ms: 17,
        effective_timeout_ms: 5_000,
        timed_out: false,
        aborted: false,
        attention: {
          actionable_unread: [{ id: "request-1", content: "review this" }],
          pending_balls: [{ request_id: "request-1", recipient: "@agent/test" }],
          pending_balls_summary: { total: 1, oldest_age_ms: 500, truncated: false },
        },
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "pull",
        TRIBE_PULL_TRANSPORT: "cli",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    writeJson(child, toolsListPayload(2))
    const list = await waitForLine(child, (line) => line.id === 2)
    const tools = ((list.result as { tools?: Array<Record<string, unknown>> } | undefined)?.tools ?? []) as Array<{
      name?: string
      _meta?: Record<string, unknown>
    }>
    expect(tools.find((tool) => tool.name === "inbox.wait")?._meta?.["tribe.deliveryCapability"]).toMatchObject({
      idleStrategy: "cli-inbox-wait",
      pullTransport: "cli",
    })

    writeJson(
      child,
      callToolPayload(3, "inbox.wait", {
        session: "@agent/test",
        timeout_ms: 5_000,
        wake_on_correlated_reply: true,
      }),
    )
    const call = await waitForLine(child, (line) => line.id === 3)
    const content = ((call.result as { content?: Array<{ text?: string }> } | undefined)?.content ?? []) as Array<{
      text?: string
    }>
    const parsed = JSON.parse(content[0]?.text ?? "{}") as {
      status?: string
      session?: string
      unread_count?: number
      waited_ms?: number
      effective_timeout_ms?: number
      timed_out?: boolean
      aborted?: boolean
      attention?: {
        actionable_unread?: Array<{ id?: string }>
        pending_balls?: Array<{ request_id?: string }>
        pending_balls_summary?: { total?: number; oldest_age_ms?: number; truncated?: boolean }
      }
    }
    expect(parsed).toMatchObject({
      status: "woken",
      session: "@agent/test",
      unread_count: 2,
      waited_ms: 17,
      effective_timeout_ms: 5_000,
      timed_out: false,
      aborted: false,
      attention: {
        actionable_unread: [{ id: "request-1" }],
        pending_balls: [{ request_id: "request-1" }],
        pending_balls_summary: { total: 1, oldest_age_ms: 500, truncated: false },
      },
    })
    expect((call.result as { structuredContent?: unknown }).structuredContent).toMatchObject(parsed)

    const daemonRequest = daemon.requests.find((msg) => msg.method === "tribe.inbox.wait") as
      | { params?: { session?: string; timeout_ms?: number; wake_on_correlated_reply?: boolean } }
      | undefined
    expect(daemonRequest?.params).toMatchObject({
      session: "@agent/test",
      timeout_ms: 5_000,
      wake_on_correlated_reply: true,
    })

    writeJson(child, callToolPayload(4, "inbox.wait", { session: "@agent/test", timeout_ms: 600_000 }))
    const cutCall = await waitForLine(child, (line) => line.id === 4)
    const cutContent = ((cutCall.result as { content?: Array<{ text?: string }> } | undefined)?.content ??
      []) as Array<{
      text?: string
    }>
    const hostCut = JSON.parse(cutContent[0]?.text ?? "{}") as Record<string, unknown>
    expect(hostCut).toEqual({
      status: "host_cut",
      requested_ms: 600_000,
      ceiling_ms: 10_000,
      ceiling_source: "measured",
      advice: "cli_wait",
    })
    expect((cutCall.result as { structuredContent?: unknown }).structuredContent).toEqual(hostCut)
    expect(daemon.requests.filter((msg) => msg.method === "tribe.inbox.wait")).toHaveLength(1)
  })

  it("push delivery registers explicit persona as pull, says so, and suppresses channel pushes", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const joinAck: Record<string, unknown> = { joined: false, error: "join refused" }
    daemon = await spawnFakeDaemon(socketPath, { joinAck })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "1",
        TRIBE_PLUGIN_RESUME_JOINED: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)

    writeJson(child, initializePayload(1))
    const init = await waitForLine(child, (line) => line.id === 1)
    // The channel stays declared so pushes can reach the model once it joins.
    expect(JSON.stringify(init)).toContain("claude/channel")
    // G9 P0 row 1: until tribe.join the daemon holds this session as pull, so the
    // model must be told pull. It was told "delivery=push ... do not poll", and
    // to wait for an auto-identify message the join gate never let through.
    const instructions = initInstructions(init)
    expect(instructions).toContain("delivery=pull")
    expect(instructions).toContain("This session is pull-delivery")
    expect(instructions).toContain("push stays unavailable until tribe.join is acknowledged")
    expect(instructions).not.toContain("you do not need to fetch to receive them")
    expect(instructions).not.toContain("auto-identify")

    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    const listBeforeJoin = await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2)

    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { name?: string; delivery?: string } }
      | undefined
    expect(register?.params?.name).toBe("@agent/test")
    expect(register?.params?.delivery).toBe("pull")
    expect(inboxWaitCapability(listBeforeJoin)?.delivery).toBe(register?.params?.delivery)

    daemon.clients[0]?.write(makeNotification("channel", { from: "chief", type: "request", content: "before" }))
    await new Promise((resolveTick) => setTimeout(resolveTick, 250))
    expect(
      stdout.some(
        (line) => line.method === "notifications/claude/channel" && JSON.stringify(line).includes('"before"'),
      ),
    ).toBe(false)

    await writeJsonAndWaitForLine(child, callToolPayload(3, "join", { name: "@agent/test" }), (line) => line.id === 3)
    const refusedList = await writeJsonAndWaitForLine(child, toolsListPayload(4), (line) => line.id === 4)
    expect(inboxWaitCapability(refusedList)?.delivery).toBe("pull")
    delete joinAck.joined
    delete joinAck.error
    await writeJsonAndWaitForLine(child, callToolPayload(5, "join", { name: "@agent/test" }), (line) => line.id === 5)
    const joinRequest = daemon.requests.find((msg) => msg.method === "tribe.join") as
      | { params?: { delivery?: string } }
      | undefined
    expect(joinRequest?.params?.delivery).toBe("push")
    const listAfterJoin = await writeJsonAndWaitForLine(child, toolsListPayload(6), (line) => line.id === 6)
    expect(inboxWaitCapability(listAfterJoin)?.delivery).toBe(joinRequest?.params?.delivery)

    // 29327 row 5: the daemon no longer pushes bodies (producer census in
    // handleDaemonNotification), so a joined seat's live path is the wakeup
    // drain. Prove the join gate opened THAT path.
    const fetchesBefore = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
    daemon!.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForCondition(
      () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > fetchesBefore,
      "post-join wakeup drain",
    )
  })

  it("a push persona starts conservatively and confirms push only after its own registration ACK", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_PLUGIN_RESUME_JOINED: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })

    const init = await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    const instructions = initInstructions(init)
    expect(instructions).toContain("delivery=pull")
    expect(instructions).toContain("startup banner")
    expect(instructions).not.toContain("you do not need to fetch to receive them")
    expect(instructions).not.toContain("until this session calls tribe.join")

    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(() => daemon!.requests.some((msg) => msg.method === "tribe.members"), "registration ACK")
    const list = await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2)
    await waitForCondition(() => daemon!.requests.some((msg) => msg.method === "register"), "register")
    const register = daemon.requests.find((msg) => msg.method === "register") as
      | { params?: { delivery?: string } }
      | undefined
    expect(register?.params?.delivery).toBe("push")
    expect(inboxWaitCapability(list)?.delivery).toBe(register?.params?.delivery)
  })

  it("names an unknown daemon method once and forwards nothing for it (29327 row 5)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    // Default env: no DEBUG_LOG/LOG_FILE, so only a direct stderr write is
    // visible — the production case (@dev/review2 6a418128 item 4).
    const stderrText = collectStderrText(child)

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, toolsListPayload(2), (line) => line.id === 2)

    // Join so push-mode channel forwarding is enabled.
    await writeJsonAndWaitForLine(child, callToolPayload(3, "join", { name: "@agent/test" }), (line) => line.id === 3)

    // A stale daemon that still pushes bodies as `channel` (km 19442). Nothing at
    // this pin produces it (producer census in handleDaemonNotification), so the
    // adapter names the method once instead of forwarding — never in silence.
    for (let i = 0; i < 3; i++) {
      daemon.clients[0]?.write(makeNotification("channel", { from: "chief", type: "notify", content: `burst-${i}` }))
    }
    await waitForCondition(
      () => stderrText().includes('unknown daemon notification method "channel"'),
      "unknown-method line on stderr",
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 400))

    const forwarded = stdout.filter(
      (line) => line.method === "notifications/claude/channel" && JSON.stringify(line).includes("burst-"),
    )
    expect(forwarded.length).toBe(0)
    // Once per method name, not once per row.
    expect(stderrText().split('unknown daemon notification method "channel"').length - 1).toBe(1)
  })

  // 19442 reframe note: with the mailbox-cursor daemon the drain returns only
  // unacked actionables + genuinely-new rows, so this cap never bites in
  // steady state. It remains as the STALE-DAEMON BACKSTOP — the fake daemon
  // below emulates a legacy daemon dumping a 100+ row backlog, and the
  // adapter must still bound what reaches the model. The end-state invariant
  // (exactly the actionable, zero ambient) lives in
  // actionable-recovery-journey.test.ts against the REAL daemon.
  it("bounds wakeup drain replay to recent capped events (stale-daemon backstop)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const now = Date.now()
    const oldTs = new Date(now - 25 * 60 * 60 * 1000).toISOString()
    const recentTs = new Date(now - 1_000).toISOString()
    const fetchEvents = [
      { id: "old", type: "request", from: "chief", content: "old-stale", ts: oldTs },
      ...Array.from({ length: MAX_REPLAY_EVENTS + 5 }, (_, i) => ({
        id: `fresh-${i}`,
        type: "request",
        from: "chief",
        content: `fresh-${i}`,
        ts: recentTs,
      })),
    ]
    daemon = await spawnFakeDaemon(socketPath, { fetchEvents })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    daemon.clients[0]?.write(makeNotification("wakeup", {}))

    await waitForStdout(
      child,
      stdout,
      () =>
        stdout.filter(
          (line) =>
            line.method === "notifications/claude/channel" &&
            (line.params as { meta?: { from?: string } })?.meta?.from !== "tribe-startup",
        ).length === MAX_REPLAY_EVENTS,
    )

    const channels = stdout.filter(
      (line) =>
        line.method === "notifications/claude/channel" &&
        (line.params as { meta?: { from?: string } })?.meta?.from !== "tribe-startup",
    )
    const payloads = channels.map((line) => JSON.stringify(line))
    expect(payloads.some((payload) => payload.includes("old-stale"))).toBe(false)
    expect(payloads.some((payload) => payload.includes("fresh-0"))).toBe(true)
    expect(payloads.some((payload) => payload.includes(`fresh-${MAX_REPLAY_EVENTS - 1}`))).toBe(true)
    expect(payloads.some((payload) => payload.includes(`fresh-${MAX_REPLAY_EVENTS}`))).toBe(false)

    const fetchRequest = daemon.requests.find((msg) => msg.method === "tribe.fetch") as
      | { params?: { limit?: number } }
      | undefined
    expect(fetchRequest?.params?.limit).toBe(500)
  })

  it("forwards attention actionables before capped ambient replay", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    const fetchEvents = Array.from({ length: MAX_REPLAY_EVENTS + 5 }, (_, i) => ({
      id: `ambient-${i}`,
      type: "status",
      from: "daemon",
      content: `ambient-${i}`,
      ts: recentTs,
    }))
    daemon = await spawnFakeDaemon(socketPath, {
      fetchEvents,
      fetchAttention: {
        actionable_unread: [
          {
            id: "late-verdict",
            type: "verdict",
            from: "@ci",
            content: "REVISE before continuing ordinary work",
            ts: recentTs,
          },
        ],
        pending_balls: [],
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
    daemon.clients[0]?.write(makeNotification("wakeup", {}))

    await waitForStdout(child, stdout, () =>
      stdout.some((line) => JSON.stringify(line).includes("REVISE before continuing ordinary work")),
    )

    const channels = stdout.filter(
      (line) =>
        line.method === "notifications/claude/channel" &&
        (line.params as { meta?: { from?: string } })?.meta?.from !== "tribe-startup",
    )
    const verdict = channels.find((line) => JSON.stringify(line).includes("late-verdict"))
    expect(verdict).toBeDefined()
    expect(channels.indexOf(verdict!)).toBe(0)

    // 21757 — the wake-up drain is not a model read. Every fetch it sends
    // carries receipt:false, so the daemon neither acknowledges the mailbox
    // nor stamps an attention read; the verdict above stays owed to the
    // model's own in-turn read. Positive control: the drain DID fetch.
    const drainFetches = daemon.requests.filter((msg) => msg.method === "tribe.fetch") as Array<{
      params?: { limit?: number; receipt?: unknown }
    }>
    expect(drainFetches.length).toBeGreaterThanOrEqual(1)
    for (const fetch of drainFetches) {
      expect(fetch.params?.limit).toBe(500)
      expect(fetch.params?.receipt).toBe(false)
    }
  })

  it("never forwards an incident row as a channel envelope — the row's own kind decides (27488 phase 1, @cto Q3)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    daemon = await spawnFakeDaemon(socketPath, {
      // The incident OPEN edge is a wake edge, so the daemon returns it in the
      // ambient events window; it sits beside an ordinary message row.
      fetchEvents: [
        {
          id: "incident-open-edge",
          type: "health:bridge-lost",
          from: "tribe-health",
          content: "MACHINE-BODY @dev/3's tribe bridge is lost",
          ts: recentTs,
          is_incident: true,
        },
        {
          id: "peer-notice",
          type: "status",
          from: "@daemon",
          content: "HUMAN-MESSAGE migrate finished",
          ts: recentTs,
          is_incident: false,
        },
      ],
      fetchAttention: {
        actionable_unread: [
          // Defensive: even if an incident ever reached attention, the kind still suppresses it.
          {
            id: "incident-in-attention",
            type: "request",
            from: "vault-db-page",
            content: "MACHINE-ATTENTION-LEAK",
            ts: recentTs,
            is_incident: true,
          },
          {
            id: "peer-request",
            type: "request",
            from: "@chief",
            content: "PEER-REQUEST-BODY",
            ts: recentTs,
            is_incident: false,
          },
        ],
        pending_balls: [],
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const channels = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from !== "tribe-startup",
      )

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
    daemon.clients[0]?.write(makeNotification("wakeup", {}))

    await waitForStdout(child, stdout, () =>
      channels().some((line) => JSON.stringify(line).includes("PEER-REQUEST-BODY")),
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 250))
    const payloads = channels().map((line) => JSON.stringify(line))
    // The incident rows never become envelope content…
    expect(payloads.some((payload) => payload.includes("MACHINE-BODY"))).toBe(false)
    expect(payloads.some((payload) => payload.includes("MACHINE-ATTENTION-LEAK"))).toBe(false)
    // …while ordinary message rows still do (positive control).
    expect(payloads.some((payload) => payload.includes("HUMAN-MESSAGE"))).toBe(true)
    expect(payloads.some((payload) => payload.includes("PEER-REQUEST-BODY"))).toBe(true)
  })

  it("documents the authority hole: a CallTool fetch is a receipt whoever issued it — the adapter has no subagent-origin signal to honor (21757)", async () => {
    // An in-process subagent shares the seat's MCP connection. Its
    // tribe.fetch arrives as an ordinary CallTool, and the daemon treats a
    // model-initiated read as a receipt: the rows are acknowledged for a
    // steering model that never saw them, and health:inbox-stale cannot see
    // it because the cursor moved. The host sends no origin marker today
    // (nothing in the CallTool params is read for one), so the adapter
    // cannot pass receipt:false on a fork's behalf. This test pins the
    // hole as executable: when the host marks subagent-origin calls, the
    // adapter must pass receipt:false for them and this assertion flips.
    // Filed as its own bead; @cto ruling 2026-09-04 on 21757 v2.
    const socketPath = join(tmpDir, "tribe.sock")
    daemon = await spawnFakeDaemon(socketPath, {
      fetchEvents: [],
      fetchAttention: { actionable_unread: [], pending_balls: [] },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: { ...fixtureEnv(), TRIBE_DELIVERY: "push", TRIBE_NO_AUTOSTART: "1", DEBUG_LOG: join(tmpDir, "adapter.log") },
      stdio: ["pipe", "pipe", "pipe"],
    })
    void collectStdoutJson(child)
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    // A fetch carrying origin metadata a host MIGHT one day attach.
    await writeJsonAndWaitForLine(
      child,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "fetch", arguments: {}, _meta: { "claude/subagent": true, origin: "fork" } },
      },
      (line) => line.id === 3,
    )
    const modelFetches = daemon.requests.filter((msg) => msg.method === "tribe.fetch") as Array<{
      params?: { receipt?: unknown }
    }>
    expect(modelFetches.length).toBeGreaterThanOrEqual(1)
    // The hole: no marker is honored, so this fetch is sent as a receipt.
    expect(modelFetches.at(-1)?.params?.receipt).not.toBe(false)
  })

  it("forwards one compact pending-ball summary, then suppresses an unchanged re-drain", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const fetchAttention = {
      actionable_unread: [],
      pending_balls_summary: {
        total: 108,
        oldest_age_ms: 9 * 24 * 60 * 60 * 1_000,
        truncated: true,
        withheld: {
          total: 98,
          by_kind: { request: 8, incident: 90 },
        },
      },
      pending_balls: [
        {
          request_id: "review-r3",
          sender: "@chief",
          message_id: "original-review-request",
          fanout: "first",
          age_ms: 2 * 60 * 60 * 1_000,
          summary: "Review the architecture revision",
        },
        {
          request_id: "query-r4",
          sender: "@agent/4",
          message_id: "second-query",
          fanout: "first",
          age_ms: 70 * 60 * 1_000,
          summary: "Confirm the migration invariant",
        },
        {
          request_id: "assign-r5",
          sender: "@chief",
          message_id: "third-assignment",
          fanout: "first",
          age_ms: 30 * 60 * 1_000,
          summary: "Run the focused verification",
        },
        {
          request_id: "request-r6",
          sender: "@agent/6",
          message_id: "fourth-request",
          fanout: "first",
          age_ms: 10 * 60 * 1_000,
          summary: "This fourth summary must be omitted",
        },
      ],
    }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const summaryLines = (text: string) =>
      stdout.filter((line) => line.method === "notifications/claude/channel" && JSON.stringify(line).includes(text))

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    const summaryText =
      "You own 108 balls, oldest 9d. Top: Review the architecture revision | Confirm the migration invariant | Run the focused verification Preview withheld 98 (8 request, 90 incident)."
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForStdout(child, stdout, () => summaryLines(summaryText).length === 1)

    const pending = summaryLines(summaryText)
    expect(pending).toHaveLength(1)
    expect(JSON.stringify(pending[0])).toContain('"type":"attention:pending-balls"')
    expect(JSON.stringify(pending[0])).not.toContain("This fourth summary must be omitted")

    // 27346: a re-drain of the SAME set fetches again but must not repeat the line.
    const fetchesBeforeSecondWake = daemon.requests.filter((request) => request.method === "tribe.fetch").length
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForCondition(
      () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > fetchesBeforeSecondWake,
      "second pending-ball fetch",
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 300))
    expect(summaryLines(summaryText)).toHaveLength(1)

    // wake removal 1: a NEW ball that has not passed its due is not a new due.
    // The line does NOT re-surface for it; the ball reaches the pane as its own
    // pushed request, which is the duplicate this removes.
    fetchAttention.pending_balls_summary.total = 109
    fetchAttention.pending_balls.push({
      request_id: "request-r7",
      sender: "@agent/7",
      message_id: "fifth-request",
      fanout: "first",
      age_ms: 1_000,
      summary: "A newly arrived ball",
    })
    const fetchesBeforeThirdWake = daemon.requests.filter((request) => request.method === "tribe.fetch").length
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForCondition(
      () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > fetchesBeforeThirdWake,
      "third pending-ball fetch",
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 300))
    expect(summaryLines(summaryText)).toHaveLength(1)
    expect(
      stdout.filter(
        (line) => line.method === "notifications/claude/channel" && JSON.stringify(line).includes("You own 109 balls"),
      ),
    ).toHaveLength(0)
  })

  // wake removal 1: the 10-minute re-send of an unchanged set is gone. A pane
  // that owns the same balls, none newly overdue, hears nothing.
  it("does not re-surface an unchanged pending-ball summary on a timer (wake removal 1)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const fetchAttention = {
      actionable_unread: [],
      pending_balls_summary: { total: 1, oldest_age_ms: 60_000, truncated: false },
      pending_balls: [{ request_id: "only-r1", sender: "@chief", age_ms: 60_000, summary: "The only ball" }],
    }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const summaryText = "You own 1 ball, oldest 1m. Top: The only ball"
    const summaryLines = () =>
      stdout.filter(
        (line) => line.method === "notifications/claude/channel" && JSON.stringify(line).includes(summaryText),
      )

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForStdout(child, stdout, () => summaryLines().length === 1)

    // A second drain, comfortably past the old 10-minute window, still repeats nothing.
    const fetchesBefore = daemon.requests.filter((request) => request.method === "tribe.fetch").length
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForCondition(
      () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > fetchesBefore,
      "second pending-ball fetch",
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 400))
    expect(summaryLines()).toHaveLength(1)
  })

  // #27459 gap-7 acceptance (@chief, plat gap 7): the open-ball summary line is
  // a pane handoff too, so an adapter RESTART must not re-present an unchanged
  // "You own N balls ..." line. The throttle fingerprint lives in the same
  // durable ledger as the forwarded-id set, and the throttle still fires on a
  // real change after the restart.
  it("does not re-present an unchanged pending-ball summary across an adapter restart (#27459 gap-7)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const fetchAttention = {
      actionable_unread: [],
      pending_balls_summary: { total: 1, oldest_age_ms: 60_000, truncated: false },
      pending_balls: [
        {
          request_id: "gap7-r1",
          sender: "@chief",
          age_ms: 60_000,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          summary: "The only ball",
        },
      ],
    }
    const env = {
      ...fixtureEnv(),
      TRIBE_DELIVERY: "push",
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
      DEBUG_LOG: join(tmpDir, "adapter.log"),
    }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const forwarders: Array<() => string[]> = []
    const collect = () => {
      const stdout = collectStdoutJson(child!)
      forwarders.push(() =>
        stdout
          .filter((line) => line.method === "notifications/claude/channel")
          .map((line) => JSON.stringify(line) as string),
      )
    }
    collect()
    const text = () => forwarders.flatMap((forwarded) => forwarded())
    const countOf = (needle: string) => text().filter((line) => line.includes(needle)).length
    const summaryText = "You own 1 ball, oldest 1m. Top: The only ball"
    const handshake = async () => {
      await writeJsonAndWaitForLine(child!, initializePayload(1), (line) => line.id === 1)
      writeJson(child!, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(
        child!,
        callToolPayload(2, "join", { name: "@agent/test" }),
        (line) => line.id === 2,
      )
    }
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients.at(-1)?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 150))
    }

    await handshake()
    await drain("gap-7 first drain")
    expect(countOf(summaryText)).toBe(1)
    const ledgerPath = join(tmpDir, "tribe-delivery-v2-@agent%2Ftest.json")
    await waitForCondition(() => existsSync(ledgerPath), "gap-7 delivery ledger")

    child!.kill("SIGTERM")
    await waitForExit(child!)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    collect()
    await handshake()
    await drain("gap-7 post-restart drain")

    // RED before gap-7: the in-memory-only throttle reset on restart, so this read 2.
    expect(countOf(summaryText)).toBe(1)

    // wake removal 1: a mere set change after the restart is SILENT — a new ball
    // reaches the pane as its own pushed request.
    fetchAttention.pending_balls_summary.total = 2
    fetchAttention.pending_balls.push({
      request_id: "gap7-r2",
      sender: "@chief",
      age_ms: 1_000,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      summary: "A newly arrived ball",
    })
    await drain("gap-7 changed-set drain")
    const grownText = "You own 2 balls, oldest 1m. Top: The only ball | A newly arrived ball"
    expect(countOf(grownText)).toBe(0)

    // The line DOES fire after the restart when a ball newly passes its due.
    fetchAttention.pending_balls[0]!.expires_at = new Date(Date.now() - 60_000).toISOString()
    await drain("gap-7 newly overdue drain")
    await waitForCondition(() => countOf(grownText) >= 1, "gap-7 newly overdue summary")
    expect(countOf(summaryText)).toBe(1)
  })

  // wake removal 1 (29633, @cto 4d3f3a83, @dev/review2 REVISE): the ten-row
  // `pending_balls` preview is a DISPLAY bound. With ten older overdue balls
  // filling it, an eleventh ball that newly passes its due is withheld from the
  // preview, so a decision that reads overdue identity from the preview alone
  // stays silent. It must read the WATERMARK the daemon sends before the cap.
  it("surfaces a newly due ball the ten-row preview withholds (29633 REVISE)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const oldDue = Date.now() - 120_000
    const newDue = Date.now() - 60_000
    const oldOverdue = Array.from({ length: 10 }, (_, index) => `old-${index}`)
    const fetchAttention = {
      actionable_unread: [],
      pending_balls_summary: {
        total: 11,
        oldest_age_ms: 600_000,
        truncated: true,
        newest_overdue_due_at: oldDue,
      },
      pending_balls: oldOverdue.map((request_id) => ({
        request_id,
        sender: "@chief",
        age_ms: 600_000,
        expires_at: new Date(oldDue).toISOString(),
        summary: `Ball ${request_id}`,
      })),
    }
    const env = {
      ...fixtureEnv(),
      TRIBE_DELIVERY: "push",
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
      DEBUG_LOG: join(tmpDir, "adapter.log"),
    }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    const summaryLines = () =>
      stdout
        .filter((line) => line.method === "notifications/claude/channel")
        .map((line) => JSON.stringify(line))
        .filter((line) => line.includes("You own 11 balls"))
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients.at(-1)?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 200))
    }

    await drain("29633 first drain")
    expect(summaryLines()).toHaveLength(1)
    // The PREVIEW does not change; only the watermark the daemon sends over the
    // full set rises — the withheld eleventh ball's LATER due. RED before the
    // fix: a preview-derived watermark was identical, so no line fired.
    fetchAttention.pending_balls_summary.newest_overdue_due_at = newDue
    await drain("29633 newly due beyond the preview")
    await waitForCondition(() => summaryLines().length >= 2, "29633 out-of-preview newly due summary")
    expect(summaryLines()).toHaveLength(2)
  })

  // wake removal 1 (29633, @cto 4d3f3a83, @dev/review2 REVISE): a daemon that
  // does not report the watermark leaves the reminder on the bounded preview,
  // where an out-of-preview newly due ball can be missed. That gap must be
  // NAMED on STDERR, not silently presented as complete coverage — and NOT via
  // the logger, which setSuppressConsole(true) drops unless DEBUG_LOG/LOG_FILE
  // is set (@dev/review2 52bab43e). So this asserts the CHILD'S STDERR, once
  // across repeated drains, with no debug-file variable in the environment.
  it("names the coverage gap once when the daemon omits the watermark (29633 REVISE)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const warnNeedle = "lacks newest_overdue_due_at"
    const fetchAttention = {
      actionable_unread: [],
      pending_balls_summary: { total: 1, oldest_age_ms: 60_000, truncated: false },
      pending_balls: [
        {
          request_id: "no-cap-r1",
          sender: "@chief",
          age_ms: 60_000,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          summary: "One ball",
        },
      ],
    }
    const env: NodeJS.ProcessEnv = {
      ...fixtureEnv(),
      TRIBE_DELIVERY: "push",
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
    }
    // A logger sink must NOT be present: the ruled line is required on stderr
    // regardless of configuration, and a DEBUG_LOG here would mask a regression
    // back to log.warn (the exact P2 review2 found).
    delete env.DEBUG_LOG
    delete env.LOG_FILE
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    collectStdoutJson(child)
    const stderrText = collectStderrText(child)
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients.at(-1)?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 200))
    }
    const gapLines = () => stderrText().split(warnNeedle).length - 1

    await drain("29633 coverage-gap first drain")
    await waitForCondition(() => gapLines() >= 1, "29633 coverage-gap stderr warn")
    // Named once, not on every drain.
    await drain("29633 coverage-gap second drain")
    expect(gapLines()).toBe(1)
  })

  it("forwards each attention row once, keeping re-presented rows and ambient twins out (#27346)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    // A durable-mailbox RECOVERY row that predates this seat: the daemon marks it
    // `replay:true` (registration tail-reset) even though this pane never saw it,
    // so it MUST still forward on its first delivery.
    const recoveryRow = {
      id: "recovered-request",
      type: "request",
      from: "@chief",
      content: "RECOVERY-ROW",
      ts: recentTs,
      replay: true,
    }
    // A row with no `replay` field at all (legacy daemon) must forward (fail open).
    const legacyRow = { id: "legacy-verdict", type: "verdict", from: "@ci", content: "LEGACY-NO-FIELD", ts: recentTs }
    const fetchAttention: {
      actionable_unread: Array<Record<string, unknown>>
      pending_balls: Array<Record<string, unknown>>
    } = { actionable_unread: [legacyRow, recoveryRow], pending_balls: [] }
    // Same id as the recovery row: the ambient path must NOT re-forward it.
    const fetchEvents = [
      { id: "recovered-request", type: "status", from: "daemon", content: "RECOVERY-AMBIENT", ts: recentTs },
    ]
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention, fetchEvents })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const channelText = () =>
      stdout
        .filter((line) => line.method === "notifications/claude/channel")
        .map((line) => JSON.stringify(line) as string)
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 250))
    }

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    // First delivery: both actionable rows forward (the recovery row despite
    // replay:true); the ambient twin does not.
    await drain("first replay-filter fetch")
    expect(channelText().some((line) => line.includes("LEGACY-NO-FIELD"))).toBe(true)
    expect(channelText().some((line) => line.includes("RECOVERY-ROW"))).toBe(true)
    expect(channelText().some((line) => line.includes("RECOVERY-AMBIENT"))).toBe(false)

    // Second drain of the same rows → nothing new reaches the pane.
    await drain("second replay-filter fetch")
    expect(channelText().filter((line) => line.includes("LEGACY-NO-FIELD"))).toHaveLength(1)
    expect(channelText().filter((line) => line.includes("RECOVERY-ROW"))).toHaveLength(1)

    // A genuinely new row still forwards on arrival.
    fetchAttention.actionable_unread = [
      ...fetchAttention.actionable_unread,
      { id: "fresh-verdict", type: "verdict", from: "@ci", content: "FRESH-ROW", ts: recentTs },
    ]
    await drain("third replay-filter fetch")
    expect(channelText().filter((line) => line.includes("FRESH-ROW"))).toHaveLength(1)
  })

  // #27459 — the independent per-pane delivery counter. Join plus two wakes of the same
  // two attention rows: six PRESENTATIONS, two DELIVERIES (the first of each id),
  // and four SUPPRESSED re-presentations. The durable first-handoff ledger is
  // written under the kpi dir so a restart can still call a re-handoff duplicate.
  it("counts presentations and deliveries across two drains, and persists the per-pane ledger (#27459)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    const fetchAttention = {
      actionable_unread: [
        { id: "count-row-a", type: "request", from: "@chief", content: "COUNT-A", ts: recentTs },
        { id: "count-row-b", type: "verdict", from: "@ci", content: "COUNT-B", ts: recentTs },
      ],
      pending_balls: [],
    }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    collectStdoutJson(child)
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 250))
    }

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    await drain("first counted drain")
    await drain("second counted drain")

    const ledgerPath = join(tmpDir, "tribe-delivery-v2-@agent%2Ftest.json")
    await waitForCondition(() => existsSync(ledgerPath), "delivery ledger written")
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      ids: string[]
      counters: Record<string, number>
      coverage: { restarts: number; gap: boolean }
    }
    expect(ledger.counters.presentations).toBe(6)
    expect(ledger.counters.deliveries).toBe(2)
    expect(ledger.counters.newDeliveries).toBe(2)
    expect(ledger.counters.duplicateDeliveries).toBe(0)
    expect(ledger.counters.duplicatePresentations).toBe(4)
    expect(ledger.counters.suppressed).toBe(4)
    expect([...ledger.ids].sort()).toEqual(["count-row-a", "count-row-b"])
  })

  // #28283 — a save that FAILS must not leave a window that later reads as a
  // complete total. Driven through the real adapter: the ledger file's directory
  // is made read-only to fail the write, then restored, and the write that finally
  // lands must carry the gap, so the report reads the window unmeasured rather
  // than as a silent complete total. The failure must also be logged, not
  // swallowed — the "loud" half of the acceptance.
  it("marks the window a gap when a ledger save fails, so it never reads as a complete total (#28283)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    const fetchAttention = {
      actionable_unread: [{ id: "gap-row-a", type: "request", from: "@chief", content: "GAP-A", ts: recentTs }],
      pending_balls: [],
    }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    const ledgerDir = join(tmpDir, "ledger")
    mkdirSync(ledgerDir)
    const ledgerPath = join(ledgerDir, "pane.json")
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER: ledgerPath,
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    collectStdoutJson(child)
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 250))
    }
    const loadedState = () => loadDeliveryLedger(ledgerPath).state

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    await drain("first counted drain")
    await waitForCondition(() => existsSync(ledgerPath), "first delivery ledger written")
    expect(loadedState()?.coverage.gap).toBe(false)

    try {
      // Refuse the next write: a directory we cannot create a file in fails the save.
      chmodSync(ledgerDir, 0o500)
      await drain("drain with an unwritable ledger directory")
      await waitForCondition(
        () => readFileSync(join(tmpDir, "adapter.log"), "utf8").includes("Failed to persist tribe delivery ledger"),
        "the failed save must be logged, not swallowed",
      )
      // The failed write left only the last window that landed — still clean on disk.
      expect(loadedState()?.coverage.gap).toBe(false)
    } finally {
      chmodSync(ledgerDir, 0o700)
    }

    await drain("drain after the ledger directory is writable again")
    await waitForCondition(() => loadedState()?.coverage.gap === true, "the gap carried by the next landed save")
    const landed = loadedState()
    expect(landed?.coverage.gapReason).toBe("write")
    // The report reads the window unmeasured, never a clean total, and never fires the alert.
    const row = buildFleetDeliveryReport({ states: landed ? [landed] : [], now: Date.now() }).seats.find(
      (seat) => seat.pane === "@agent/test",
    )
    expect(row?.complete).toBe(false)
    expect(row?.alertInconclusive).toBe(true)
    expect(row?.alert).toBe(false)
  })

  // #28378 — a channel notification the host transport REJECTED is not a
  // completed handoff. The failed row must not enter the forwarded-id record,
  // the delivery counter or the durable ledger; the next healthy drain must be
  // able to forward the same row again; and the transport's cause must reach
  // the adapter log rather than being swallowed. The reviewed reproduction
  // injected exactly this rejection at the SDK transport boundary, so the
  // fixture patches that one seam and imports the real adapter unchanged.
  it("does not record a rejected channel notification as delivered, retries it, and surfaces the cause (#28378)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const ledgerPath = join(tmpDir, "fault-ledger.json")
    const faultLog = join(tmpDir, "fault-attempts.jsonl")
    const adapterLog = join(tmpDir, "adapter.log")
    const recentTs = new Date().toISOString()
    const faultRow = { id: "fault-row-28378", type: "request", from: "@chief", content: "FAULT-ROW", ts: recentTs }
    const controlRow = {
      id: "control-row-28378",
      type: "request",
      from: "@chief",
      content: "CONTROL-ROW",
      ts: recentTs,
    }
    const fetchAttention: {
      actionable_unread: Array<Record<string, unknown>>
      pending_balls: Array<Record<string, unknown>>
    } = {
      actionable_unread: [faultRow],
      pending_balls: [],
    }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    child = spawn(BUN_BIN, [FAULT_ENTRY, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER: ledgerPath,
        PROBE_FAULT_LOG: faultLog,
        DEBUG_LOG: adapterLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const channelText = () =>
      stdout.filter((line) => line.method === "notifications/claude/channel").map((line) => JSON.stringify(line))
    const attempts = (): string[] =>
      existsSync(faultLog)
        ? readFileSync(faultLog, "utf8")
            .split("\n")
            .filter((row) => row.length > 0)
        : []
    const readLedger = () =>
      JSON.parse(readFileSync(ledgerPath, "utf8")) as { ids: string[]; counters: Record<string, number> }
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients.at(-1)?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 250))
    }

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    // #31777: join starts the first drain. Keep its fault row ready before join;
    // another wake here can retry that rejected send before we observe its ledger.
    await waitForCondition(() => attempts().length === 1, "one rejected send attempt")
    expect(channelText().some((line) => line.includes("FAULT-ROW"))).toBe(false)
    await waitForCondition(() => existsSync(ledgerPath), "the per-pane ledger written")
    const afterFailure = readLedger()
    expect(afterFailure.ids).not.toContain(faultRow.id)
    expect(afterFailure.counters.deliveries).toBe(0)
    expect(afterFailure.counters.newDeliveries).toBe(0)
    await waitForCondition(
      () => existsSync(adapterLog) && readFileSync(adapterLog, "utf8").includes("TEST_FAULT_SEND_REJECTED"),
      "the transport cause surfaced on the adapter log",
    )

    // Second drain: the same row is offered again and now its send succeeds.
    fetchAttention.actionable_unread = [faultRow, controlRow]
    await drain("second healthy drain")
    await waitForCondition(() => attempts().length === 2, "the rejected row retried")
    await waitForCondition(
      () => channelText().some((line) => line.includes("FAULT-ROW")),
      "the retried row forwarded to the host",
    )
    await waitForCondition(() => readLedger().ids.includes(faultRow.id), "the retried row recorded as delivered")
    expect(channelText().filter((line) => line.includes("CONTROL-ROW"))).toHaveLength(1)
    const afterRetry = readLedger()
    expect([...afterRetry.ids].sort()).toEqual([faultRow.id, controlRow.id].sort())
    expect(afterRetry.counters.deliveries).toBe(2)
  })

  // #27459 REVISE (@dev/11): a restart RESUMES the in-flight 4h window, so the
  // first persist after it must carry the ledger cumulative same-window totals
  // forward — not overwrite them from the fresh in-memory counter. Before the
  // fix, `restore` seeded only the id set, so the next snapshot read all-zero
  // while windowStart stayed put: a silent under-count the 4h report would
  // render as a clean 0 with gap:false.
  it("keeps the resumed same-window counter totals across an adapter restart (#27459 REVISE)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    // Resume the current filename, retaining schema-v1 counter conversion.
    const ledgerPath = join(tmpDir, "tribe-delivery-v2-@agent%2Ftest.json")
    const v2Path = ledgerPath
    const windowStartMs = Date.now() - 60_000
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        pane: "@agent/test",
        windowStartMs,
        updatedAtMs: windowStartMs,
        ids: ["seed-row-a", "seed-row-b"],
        counters: {
          presentations: 120,
          newPresentations: 100,
          duplicatePresentations: 20,
          deliveries: 100,
          newDeliveries: 80,
          duplicateDeliveries: 20,
          duplicateBytes: 700,
          suppressed: 20,
        },
        pendingBallSummary: null,
        coverage: { restarts: 1, gap: false, gapReason: "none" },
      }),
      "utf8",
    )
    // No new activity: this drain exists only to make the adapter load and
    // re-persist the resumed window.
    const fetchAttention = { actionable_unread: [], pending_balls: [] }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    collectStdoutJson(child)

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    const before = daemon.requests.filter((request) => request.method === "tribe.fetch").length
    daemon.clients[0]?.write(makeNotification("wakeup", {}))
    await waitForCondition(
      () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
      "REVISE restore drain",
    )
    // The fetch request is not a completed drain: wait for the adapter's first
    // persist rather than reading the seed ledger while the child is delayed.
    await waitForCondition(
      () => (JSON.parse(readFileSync(v2Path, "utf8")) as { updatedAtMs: number }).updatedAtMs > windowStartMs,
      "REVISE resumed window persisted",
    )

    const ledger = JSON.parse(readFileSync(v2Path, "utf8")) as {
      windowStartMs: number
      ids: string[]
      counters: Record<string, number>
      coverage: { restarts: number; gap: boolean }
    }
    // Still inside the first 4h: the window is unchanged, so the totals must be
    // the resumed ones, not a fresh zero.
    expect(ledger.windowStartMs).toBe(windowStartMs)
    expect(ledger.counters.presentations).toBe(120)
    expect(ledger.counters.deliveries).toBe(100)
    expect(ledger.counters.duplicateDeliveries).toBe(20)
    expect(ledger.counters.duplicateBytes).toBe(700)
    expect(ledger.counters.suppressed).toBe(20)
    expect([...ledger.ids].sort()).toEqual(["seed-row-a", "seed-row-b"])
    expect(ledger.coverage.restarts).toBe(2)
    expect(ledger.coverage.gap).toBe(false)
  })

  // @failure A foreign owner at the current filename suppresses unseen handoffs.
  // @level l3 @consumer adapter delivery and four-hour report
  // The first persona rejects a foreign v2 window with a named gap; the second
  // resumes its own v2 window and suppresses an already delivered row.
  it("keeps two colliding personas on separate delivery windows through the real adapter (#28376)", async () => {
    type FakeAttention = {
      actionable_unread?: Array<Record<string, unknown>>
      pending_balls?: Array<Record<string, unknown>>
    }
    const foreignPath = join(tmpDir, "tribe-delivery-v2-@dev_6.json")
    const v2Dev6 = join(tmpDir, "tribe-delivery-v2-@dev_6.json")
    const v2DevSlash6 = join(tmpDir, "tribe-delivery-v2-@dev%2F6.json")
    const windowStartMs = Date.now() - 60_000
    // A foreign window at the underscore persona's current path; the slash
    // persona also has its own v2 file. The row was handed only to @dev/6.
    const dev6Row = "broadcast-row-first-handed-only-to-dev-6"
    writeFileSync(
      foreignPath,
      JSON.stringify({
        version: 2,
        pane: "@dev/6",
        windowStartMs,
        updatedAtMs: windowStartMs,
        ids: [dev6Row],
        counters: {
          presentations: 1,
          newPresentations: 1,
          duplicatePresentations: 0,
          deliveries: 1,
          newDeliveries: 1,
          duplicateDeliveries: 0,
          duplicateBytes: 0,
          suppressed: 0,
          cost: {
            deliveredBytes: 0,
            handoffs: 0,
            readRepeatBodies: 0,
            readRepeatBytes: 0,
            readPulls: 0,
            readPullBytes: 0,
          },
        },
        pendingBallSummary: null,
        coverage: { restarts: 1, gap: false, gapReason: "none" },
      }),
      "utf8",
    )
    const originalBody = readFileSync(foreignPath, "utf8")
    writeFileSync(v2DevSlash6, originalBody, "utf8")

    const ledgerOf = (path: string) =>
      JSON.parse(readFileSync(path, "utf8")) as {
        pane: string
        ids: string[]
        counters: Record<string, number>
        coverage: { restarts: number; gap: boolean; gapReason: string }
      }
    // One adapter process for one persona: spawn its own daemon (the fake daemon
    // pins the name), join, drain once, and return the channel lines it forwarded.
    const runAdapter = async (opts: {
      socket: string
      ackName: string
      log: string
      fetchAttention: FakeAttention
    }): Promise<string[]> => {
      daemon = await spawnFakeDaemon(opts.socket, {
        fetchAttention: opts.fetchAttention,
        registerAck: { name: opts.ackName },
        joinAck: { name: opts.ackName },
      })
      child = spawn(BUN_BIN, [ADAPTER, "--socket", opts.socket, "--name", opts.ackName], {
        cwd: tmpDir,
        env: {
          ...fixtureEnv(),
          TRIBE_DELIVERY: "push",
          TRIBE_NO_AUTOSTART: "1",
          TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
          DEBUG_LOG: join(tmpDir, opts.log),
        },
        stdio: ["pipe", "pipe", "pipe"],
      })
      const stdout = collectStdoutJson(child)
      await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
      writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: opts.ackName }), (line) => line.id === 2)
      const before = daemon.requests.filter((request) => request.method === "tribe.fetch").length
      daemon.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        `${opts.ackName} drain`,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 300))
      return stdout
        .filter((line) => line.method === "notifications/claude/channel")
        .map((line) => JSON.stringify(line) as string)
    }
    const stopAdapter = async () => {
      child?.kill("SIGTERM")
      if (child) await waitForExit(child)
      for (const socket of daemon?.clients ?? []) socket.destroy()
      if (daemon) await new Promise<void>((resolveClose) => daemon!.server.close(() => resolveClose()))
      daemon = undefined
      child = undefined
    }

    // ---- @dev_6 first: the colliding persona must NOT inherit @dev/6's id. ----
    // The row served to @dev_6 is the same ID the foreign v2 file records for @dev/6,
    // so pre-fix (when @dev_6 restored that id set) this exact row read as already
    // handed off and the assertion below fails: genuine RED.
    const underscoreText = await runAdapter({
      socket: join(tmpDir, "tribe-underscore.sock"),
      ackName: "@dev_6",
      log: "adapter-underscore.log",
      fetchAttention: {
        actionable_unread: [
          {
            id: dev6Row,
            type: "verdict",
            from: "@chief",
            content: "UNDERSCORE-ROW",
            ts: new Date().toISOString(),
          },
        ],
        pending_balls: [],
      },
    })
    expect(underscoreText.some((line) => line.includes("UNDERSCORE-ROW"))).toBe(true)
    await waitForCondition(() => existsSync(v2Dev6), "@dev_6 persisted its own v2 ledger")
    const underscoreLedger = ledgerOf(v2Dev6)
    expect(underscoreLedger.pane).toBe("@dev_6")
    expect(underscoreLedger.coverage.gap).toBe(true)
    expect(underscoreLedger.coverage.gapReason).toBe("schema")
    // PRE-EXISTING foreign counters are not inherited: this window counts only
    // the one row presented at join and again at the explicit wake.
    expect(underscoreLedger.counters.presentations).toBe(2)
    // The refusal is loud on the adapter's own log.
    const underscoreLog = readFileSync(join(tmpDir, "adapter-underscore.log"), "utf8")
    expect(underscoreLog).toContain("records owner @dev/6, not @dev_6")
    expect(underscoreLog).toContain("ignoring it (28376)")
    // Rejection leaves the slash persona's own v2 window unchanged.
    expect(readFileSync(v2DevSlash6, "utf8")).toBe(originalBody)
    await stopAdapter()

    // @dev/6 next: it resumes its own v2 window, so its row stays suppressed.
    const dev6Text = await runAdapter({
      socket: join(tmpDir, "tribe-slash.sock"),
      ackName: "@dev/6",
      log: "adapter-slash.log",
      fetchAttention: {
        actionable_unread: [
          { id: dev6Row, type: "verdict", from: "@chief", content: "DEV-6-OWN-ROW", ts: new Date().toISOString() },
        ],
        pending_balls: [],
      },
    })
    // A changed timestamp proves the seeded file was actually re-persisted.
    await waitForCondition(
      () => (JSON.parse(readFileSync(v2DevSlash6, "utf8")) as { updatedAtMs: number }).updatedAtMs > windowStartMs,
      "@dev/6 re-persisted its current v2 window",
    )
    expect(dev6Text.some((line) => line.includes("DEV-6-OWN-ROW"))).toBe(false)
    const dev6LedgerV2 = ledgerOf(v2DevSlash6)
    expect(dev6LedgerV2.pane).toBe("@dev/6")
    expect(dev6LedgerV2.ids).toEqual([dev6Row])
    expect(dev6LedgerV2.coverage.gap).toBe(false)
    // Each persona now has its own current file.
    expect(ledgerOf(v2Dev6).pane).toBe("@dev_6")
  })

  // #27459 - the ambient `events` path is the same pane inbox as attention: a
  // notify recovered from the mailbox cursor must obey the one forwarded-id
  // record, and both paths must feed the ledger, or the report misses the
  // measured residual duplicate rate.
  it("hands off an ambient event row once across drains, counts it, and still forwards a new row (#27459)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    const fetchAttention = { actionable_unread: [], pending_balls: [] }
    const fetchEvents: Array<Record<string, unknown>> = [
      { id: "ambient-notify-a", type: "notify", from: "@chief", content: "AMBIENT-COUNTED", ts: recentTs },
    ]
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention, fetchEvents })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const channelText = () =>
      stdout
        .filter((line) => line.method === "notifications/claude/channel")
        .map((line) => JSON.stringify(line) as string)
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 250))
    }

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    await drain("first ambient drain")
    await drain("second ambient drain")
    expect(channelText().filter((line) => line.includes("AMBIENT-COUNTED"))).toHaveLength(1)

    // A genuinely new row still forwards on arrival.
    fetchEvents.push({ id: "ambient-notify-b", type: "notify", from: "@chief", content: "AMBIENT-FRESH", ts: recentTs })
    await drain("third ambient drain")
    expect(channelText().filter((line) => line.includes("AMBIENT-FRESH"))).toHaveLength(1)
    expect(channelText().filter((line) => line.includes("AMBIENT-COUNTED"))).toHaveLength(1)

    const ledgerPath = join(tmpDir, "tribe-delivery-v2-@agent%2Ftest.json")
    await waitForCondition(() => existsSync(ledgerPath), "ambient delivery ledger written")
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      ids: string[]
      counters: Record<string, number>
    }
    expect([...ledger.ids].sort()).toEqual(["ambient-notify-a", "ambient-notify-b"])
    expect(ledger.counters.deliveries).toBe(2)
    expect(ledger.counters.newDeliveries).toBe(2)
    expect(ledger.counters.duplicateDeliveries).toBe(0)
    // Join presents the initial row before the three explicit wake drains.
    expect(ledger.counters.presentations).toBe(5)
    expect(ledger.counters.duplicatePresentations).toBe(3)
  })

  // #28282 - @cto 11:19 PDT: the counter is not broken, the two units are
  // deliberate. `duplicateDeliveries` is the RESIDUAL - a handoff that reached
  // the pane twice after the once-per-row record - and `duplicatePresentations`
  // is the daemon's re-offer the record absorbed. This drives a real residual
  // path through the real adapter: two rows carrying the SAME id in ONE drained
  // batch. The admission filter (:1670-1672) is evaluated for the whole batch
  // before the first handoff resolves, so both are admitted, both forward, and
  // `deliver()` counts the second one. A future path that reaches the pane
  // while skipping the record is what the >20% / >=100-deliveries alert is for.
  it("counts a second handoff of one id when both rows arrive in the same batch (#28282)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    const fetchEvents: Array<Record<string, unknown>> = [
      { id: "dup-notify-a", type: "notify", from: "@chief", content: "DUP-COUNTED", ts: recentTs },
      { id: "dup-notify-a", type: "notify", from: "@chief", content: "DUP-COUNTED", ts: recentTs },
    ]
    daemon = await spawnFakeDaemon(socketPath, {
      fetchAttention: { actionable_unread: [], pending_balls: [] },
      fetchEvents,
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    const channelText = () =>
      stdout
        .filter((line) => line.method === "notifications/claude/channel")
        .map((line) => JSON.stringify(line) as string)
    // #28282 follow-up (@dev/6): the drain is complete when the adapter has
    // EMITTED, not when a fixed settle elapses. Waiting on the observed channel
    // notification count is what makes this witness independent of host timing —
    // with a slow child the assertion below read 0 notifications while the
    // forwards were still in flight, so the test could fail on load alone.
    const drain = async (label: string, expected: { marker: string; count: number }) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients[0]?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await waitForCondition(
        () => channelText().filter((line) => line.includes(expected.marker)).length >= expected.count,
        `${label}: ${expected.count} channel notification(s) carrying ${expected.marker}`,
        { timeoutMs: 10_000 },
      )
    }

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)

    await drain("the batch is drained", { marker: "DUP-COUNTED", count: 2 })

    // The pane really received it twice: this is the residual, not a re-offer.
    expect(channelText().filter((line) => line.includes("DUP-COUNTED"))).toHaveLength(2)

    const ledgerPath = join(tmpDir, "tribe-delivery-v2-@agent%2Ftest.json")
    // Poll rather than read once: the drain persists asynchronously.
    await waitForCondition(() => {
      if (!existsSync(ledgerPath)) return false
      const counters = (JSON.parse(readFileSync(ledgerPath, "utf8")) as { counters?: Record<string, number> }).counters
      return (counters?.deliveries ?? 0) >= 2
    }, "both handoffs persisted")
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      ids: string[]
      counters: Record<string, number>
    }
    expect(ledger.counters.deliveries).toBe(2)
    expect(ledger.counters.duplicateDeliveries).toBe(1)
  })

  // #27459 - restart behavior is explicit against the durable ledger: the
  // forwarded-id record is seeded from the per-pane ledger, so an already-handed
  // ambient row stays suppressed in a fresh adapter process.
  it("does not re-forward an already-handed ambient row after an adapter restart (#27459)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    const env = {
      ...fixtureEnv(),
      TRIBE_DELIVERY: "push",
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
      DEBUG_LOG: join(tmpDir, "adapter.log"),
    }
    daemon = await spawnFakeDaemon(socketPath, {
      fetchAttention: { actionable_unread: [], pending_balls: [] },
      fetchEvents: [
        { id: "ambient-restart-a", type: "notify", from: "@chief", content: "AMBIENT-RESTART", ts: recentTs },
      ],
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const firstStdout = collectStdoutJson(child)
    const firstText = () =>
      firstStdout
        .filter((line) => line.method === "notifications/claude/channel")
        .map((line) => JSON.stringify(line) as string)
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients.at(-1)?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 250))
    }
    const handshake = async () => {
      await writeJsonAndWaitForLine(child!, initializePayload(1), (line) => line.id === 1)
      writeJson(child!, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(
        child!,
        callToolPayload(2, "join", { name: "@agent/test" }),
        (line) => line.id === 2,
      )
    }

    await handshake()
    await drain("pre-restart drain")
    expect(firstText().filter((line) => line.includes("AMBIENT-RESTART"))).toHaveLength(1)

    const ledgerPath = join(tmpDir, "tribe-delivery-v2-@agent%2Ftest.json")
    await waitForCondition(() => existsSync(ledgerPath), "delivery ledger before restart")

    child!.kill("SIGTERM")
    await waitForExit(child!)
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const secondStdout = collectStdoutJson(child)
    const secondText = () =>
      secondStdout
        .filter((line) => line.method === "notifications/claude/channel")
        .map((line) => JSON.stringify(line) as string)

    await handshake()
    await drain("post-restart drain")
    expect(secondText().filter((line) => line.includes("AMBIENT-RESTART"))).toHaveLength(0)
  })

  // #27459 gap-1 acceptance (@cto 202142ab §3): 20 drains plus 2 adapter
  // restarts over an UNCHANGED inbox — and a reconnect re-push of rows the pane
  // already holds — must hand each message id to the pane exactly once. Every
  // path (attention drain, ambient events, and the live `channel` push) shares
  // ONE forwarded-id record, and the durable ledger keeps it across restarts.
  it("hands each id to the pane once across 20 drains and 2 restarts (#27459 gap-1)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const recentTs = new Date().toISOString()
    const fetchAttention = {
      actionable_unread: [
        { id: "gap1-attention-a", type: "request", from: "@chief", content: "GAP1-ATTENTION-A", ts: recentTs },
        { id: "gap1-attention-b", type: "verdict", from: "@ci", content: "GAP1-ATTENTION-B", ts: recentTs },
      ],
      pending_balls: [],
    }
    // An ambient twin of an already-forwarded attention id must stay out; a
    // distinct ambient row is the third id this pane may see exactly once.
    const fetchEvents: Array<Record<string, unknown>> = [
      { id: "gap1-attention-a", type: "notify", from: "@chief", content: "GAP1-AMBIENT-TWIN", ts: recentTs },
      { id: "gap1-ambient-c", type: "notify", from: "@chief", content: "GAP1-AMBIENT-C", ts: recentTs },
    ]
    const env = {
      ...fixtureEnv(),
      TRIBE_DELIVERY: "push",
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
      DEBUG_LOG: join(tmpDir, "adapter.log"),
    }
    daemon = await spawnFakeDaemon(socketPath, { fetchAttention, fetchEvents })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const forwarders: Array<() => string[]> = []
    const collect = () => {
      const stdout = collectStdoutJson(child!)
      forwarders.push(() =>
        stdout
          .filter((line) => line.method === "notifications/claude/channel")
          .map((line) => JSON.stringify(line) as string),
      )
    }
    collect()
    const text = () => forwarders.flatMap((forwarded) => forwarded())
    const count = (needle: string) => text().filter((line) => line.includes(needle)).length
    const handshake = async () => {
      await writeJsonAndWaitForLine(child!, initializePayload(1), (line) => line.id === 1)
      writeJson(child!, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(
        child!,
        callToolPayload(2, "join", { name: "@agent/test" }),
        (line) => line.id === 2,
      )
    }
    const drain = async (label: string) => {
      const before = daemon!.requests.filter((request) => request.method === "tribe.fetch").length
      daemon!.clients.at(-1)?.write(makeNotification("wakeup", {}))
      await waitForCondition(
        () => daemon!.requests.filter((request) => request.method === "tribe.fetch").length > before,
        label,
      )
      await new Promise((resolveTick) => setTimeout(resolveTick, 120))
    }
    const restart = async (label: string) => {
      child!.kill("SIGTERM")
      await waitForExit(child!)
      child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
        cwd: tmpDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      })
      collect()
      await handshake()
      await drain(label)
    }

    await handshake()
    await drain("first gap-1 drain")
    for (let index = 2; index <= 20; index += 1) await drain(`gap-1 drain ${index}`)

    expect(count("GAP1-ATTENTION-A")).toBe(1)
    expect(count("GAP1-ATTENTION-B")).toBe(1)
    expect(count("GAP1-AMBIENT-C")).toBe(1)
    expect(count("GAP1-AMBIENT-TWIN")).toBe(0)

    await restart("gap-1 post-restart-1 drain")
    await restart("gap-1 post-restart-2 drain")

    expect(count("GAP1-ATTENTION-A")).toBe(1)
    expect(count("GAP1-ATTENTION-B")).toBe(1)
    expect(count("GAP1-AMBIENT-C")).toBe(1)

    // 29327 row 5: the daemon no longer re-pushes ids on reconnect — the drain is
    // the only path — so this test no longer injects a `channel` re-push. The
    // one-handoff-per-id guarantee is proven by the 20 drains and 2 restarts above.

    const ledgerPath = join(tmpDir, "tribe-delivery-v2-@agent%2Ftest.json")
    await waitForCondition(() => existsSync(ledgerPath), "gap-1 delivery ledger written")
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      ids: string[]
      counters: Record<string, number>
    }
    expect([...ledger.ids].sort()).toEqual(["gap1-ambient-c", "gap1-attention-a", "gap1-attention-b"])
    expect(ledger.counters.duplicateDeliveries).toBe(0)
  })

  // @failure 29633: a skipped pre-join send is recorded as delivered and suppresses its later valid handoff.
  // @level l2 @consumer real stdio channel and durable per-pane delivery ledger
  // Rejected-notification coverage throws; an unjoined send returns without attempting the transport.
  it("keeps an unjoined row deliverable until its channel handoff succeeds", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const ledgerPath = join(tmpDir, "delivery.json")
    // Minimal wire projection of a recovered response candidate, not a claim about its historical cause.
    const id = "35de3ed0-de3b-40ba-a11f-7f82157d4b8f"
    // Adapter-level stand-in for a wake before local joined flips, including join recovery.
    // The current daemon does not emit this wake during an explicit-join pull registration.
    daemon = await spawnFakeDaemon(socketPath, {
      wakeupDuringRegister: true,
      fetchAttention: {
        actionable_unread: [{ id, type: "response", from: "@dev/brain", content: "response awaiting handoff" }],
        pending_balls: [],
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_REQUIRE_JOIN: "1",
        TRIBE_PLUGIN_RESUME_JOINED: "0",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_DELIVERY_LEDGER: ledgerPath,
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)
    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitForCondition(
      () => (loadDeliveryLedger(ledgerPath).state?.counters.presentations ?? 0) >= 1,
      "pre-join drain completed and persisted",
    )
    expect(loadDeliveryLedger(ledgerPath).state?.ids).not.toContain(id)

    await writeJsonAndWaitForLine(
      child,
      callToolPayload(2, "join", { name: "@agent/test", delivery: "push" }),
      (line) => line.id === 2,
    )
    const handedOff = (line: Record<string, unknown>) =>
      line.method === "notifications/claude/channel" &&
      (line.params as { meta?: { message_id?: string } } | undefined)?.meta?.message_id === id
    await waitForStdout(child, stdout, () => stdout.some(handedOff), { timeoutMs: 10_000 })
    expect(stdout.filter(handedOff)).toHaveLength(1)
    await waitForCondition(
      () => loadDeliveryLedger(ledgerPath).state?.ids.includes(id) === true,
      "successful handoff persisted",
    )
    expect(loadDeliveryLedger(ledgerPath).state?.ids).toContain(id)
  })

  it("drains and pushes attention when wakeup arrives within the register round-trip (#26969 row 5)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const fetchAttention = {
      actionable_unread: [
        {
          id: "mid-reg-order",
          type: "request",
          from: "@chief",
          content: "delivered despite wakeup during register",
          ts: new Date().toISOString(),
        },
      ],
      pending_balls: [],
    }
    daemon = await spawnFakeDaemon(socketPath, {
      wakeupDuringRegister: true,
      fetchAttention,
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_REQUIRE_JOIN: "0",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    await waitForStdout(
      child,
      stdout,
      () =>
        stdout.some(
          (line) =>
            line.method === "notifications/claude/channel" &&
            JSON.stringify(line).includes("delivered despite wakeup during register"),
        ),
      { timeoutMs: 10_000 },
    )

    const delivered = stdout.find(
      (line) =>
        line.method === "notifications/claude/channel" &&
        JSON.stringify(line).includes("delivered despite wakeup during register"),
    )
    expect(delivered).toBeDefined()
  })

  // #27488 phase 0 - every MODEL-requested read is measured as the RESULT bytes
  // the model received, plus the bodies `fetch` returned twice inside ONE
  // response (attention.actionable_unread AND events, must-hold A). Phase 0
  // counts it; phase 1 fixes the read so the count can fall to 0.
  describe("model read cost (#27488 phase 0)", () => {
    it("measures each read tool by the result text returned, and fetch's repeated bodies", async () => {
      const socketPath = join(tmpDir, "tribe.sock")
      const recentTs = new Date().toISOString()
      const rowA = { id: "read-dup-a", type: "request", from: "@chief", content: "READ-DUP-A", ts: recentTs }
      const rowB = { id: "read-b", type: "notify", from: "pending-1", content: "READ-B", ts: recentTs }
      const fetchAttention = {
        actionable_unread: [rowA],
        pending_balls: [],
        pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
      }
      daemon = await spawnFakeDaemon(socketPath, {
        fetchAttention,
        fetchEvents: [rowA, rowB],
        pendingResult: { balls: [{ id: "ball-1", owner: "@agent/test" }] },
      })
      child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
        cwd: tmpDir,
        env: {
          ...fixtureEnv(),
          TRIBE_DELIVERY: "push",
          TRIBE_NO_AUTOSTART: "1",
          TRIBE_DELIVERY_LEDGER_DIR: tmpDir,
          DEBUG_LOG: join(tmpDir, "adapter.log"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      })
      collectStdoutJson(child)

      await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
      writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
      const fetchReply = await writeJsonAndWaitForLine(
        child,
        callToolPayload(3, "fetch", { limit: 10 }),
        (line) => line.id === 3,
      )
      const pendingReply = await writeJsonAndWaitForLine(
        child,
        callToolPayload(4, "pending", { owner: "@agent/test" }),
        (line) => line.id === 4,
      )
      const waitReply = await writeJsonAndWaitForLine(
        child,
        callToolPayload(5, "inbox.wait", { session: "@agent/test", timeout_ms: 1_000 }),
        (line) => line.id === 5,
      )

      // The read's cost is the result text the MODEL received, not the sum of the
      // rows' content fields (framing is part of what the model pays for). Mirrors
      // the adapter's own resultText(): every content block, in order.
      const replyText = (line: Record<string, unknown>): string =>
        ((line.result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [])
          .map((block) => block.text ?? "")
          .join("")
      const expectedReadBytes =
        Buffer.byteLength(replyText(fetchReply), "utf8") +
        Buffer.byteLength(replyText(pendingReply), "utf8") +
        Buffer.byteLength(replyText(waitReply), "utf8")

      const ledgerPath = join(tmpDir, "tribe-delivery-v2-@agent%2Ftest.json")
      await waitForCondition(() => existsSync(ledgerPath), "cost ledger written")
      const cost = (
        JSON.parse(readFileSync(ledgerPath, "utf8")) as {
          counters: {
            cost?: { readPulls: number; readPullBytes: number; readRepeatBodies: number; readRepeatBytes: number }
          }
        }
      ).counters.cost
      // fetch, pending and inbox.wait are all reads the model can call.
      expect(cost?.readPulls).toBe(3)
      expect(cost?.readPullBytes).toBe(expectedReadBytes)
      // Only fetch exposes attention AND events, so its duplicated body is the one repeat.
      expect(cost?.readRepeatBodies).toBe(1)
      expect(cost?.readRepeatBytes).toBe(Buffer.byteLength("READ-DUP-A", "utf8"))
    })
  })

  it("29327: a settled actionable row reaches the pane labelled settled, never owed", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const ts = new Date().toISOString()
    daemon = await spawnFakeDaemon(socketPath, {
      fetchAttention: {
        actionable_unread: [
          {
            id: "29327-settled",
            type: "request",
            from: "@chief",
            content: "29327 PROBE SETTLED",
            ts,
            settled: true,
            settled_by: "@dev/brain",
          },
          {
            id: "29327-open",
            type: "request",
            from: "@chief",
            content: "29327 PROBE CONTROL",
            ts,
            settled: false,
          },
        ],
        pending_balls: [],
      },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/test"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        TRIBE_DELIVERY: "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, "adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await writeJsonAndWaitForLine(child, callToolPayload(2, "join", { name: "@agent/test" }), (line) => line.id === 2)
    daemon.clients[0]?.write(makeNotification("wakeup", {}))

    await waitForStdout(child, stdout, () =>
      stdout.some((line) => JSON.stringify(line).includes("29327 PROBE CONTROL")),
    )

    const channels = stdout.filter(
      (line) =>
        line.method === "notifications/claude/channel" &&
        (line.params as { meta?: { from?: string } })?.meta?.from !== "tribe-startup",
    )
    const settled = channels.find((line) => JSON.stringify(line).includes("29327 PROBE SETTLED"))
    const open = channels.find((line) => JSON.stringify(line).includes("29327 PROBE CONTROL"))
    type EnvelopeParams = {
      content?: string
      meta?: { type?: string; settled?: string; settled_by?: string }
    }
    const settledParams = settled?.params as EnvelopeParams | undefined
    const openParams = open?.params as EnvelopeParams | undefined

    // The type is the envelope attribute a pane renders, and the seat
    // instructions bind it: a settled `request` must not read as actionable,
    // and says so through the marker every ambient row already uses.
    expect(settledParams?.meta?.type).toBe(`${NOTIFICATION_ONLY_MARKER}:request`)
    expect(settledParams?.meta?.settled).toBe("true")
    expect(settledParams?.meta?.settled_by).toBe("@dev/brain")
    // The body is the sender's words and is never rewritten for the pane.
    expect(settledParams?.content).toBe("29327 PROBE SETTLED")

    expect(openParams?.meta?.type).toBe("request")
    expect(openParams?.meta?.settled).toBeUndefined()
    expect(openParams?.meta?.settled_by).toBeUndefined()
    expect(openParams?.content).toBe("29327 PROBE CONTROL")
  })

  // 34204 acceptance — the REAL claim path, not the decision unit alone. A `bead:claimed`
  // row travels the adapter's own drain, the adapter asks the daemon to rename, the daemon
  // refuses, and the refusal reaches the log with BOTH identities and the daemon's words.
  // Silence here is the bug: a seat sat under a name the daemon had rejected, with no trace.
  it("34204: a claim row through the real drain reports the daemon's refused rename", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const sessionId = "0f3c9a1b-2d4e-4f60-8a91-b2c3d4e5f601"
    const logPath = join(tmpDir, "adapter.log")
    daemon = await spawnFakeDaemon(socketPath, {
      fetchEvents: [
        {
          id: "claim-row-34204",
          type: "bead:claimed",
          from: "@chief",
          content: "Claimed: km-storage.foo - the store claims it [by:claude:0f3c9a1b]",
          ts: new Date().toISOString(),
        },
      ],
      renameReply: { error: "the name km-storage is held by @dev/2" },
      registerAck: { name: "km-4-x7q" },
    })
    child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "km-4-x7q"], {
      cwd: tmpDir,
      env: {
        ...fixtureEnv(),
        ...launchEnvironment(""),
        CLAUDE_SESSION_ID: sessionId,
        TRIBE_DELIVERY: "push",
        // 38257 — a seat that is already joined, stated here rather than inherited: the claim
        // row reaches the pane only when this adapter holds the channel and is joined, and an
        // unjoined adapter would fetch the row, attempt the rename, and drop the envelope.
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: logPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout = collectStdoutJson(child)

    await writeJsonAndWaitForLine(child, initializePayload(1), (line) => line.id === 1)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    // No explicit join: an explicit join/rename sets `autoRenamed`, and the point here is
    // the unrehearsed claim path a real generated name takes.
    await waitForCondition(
      () => daemon!.requests.some((msg) => msg.method === "register"),
      "adapter registered with the fake daemon",
    )

    // 38257: clients[0] is whichever connection the adapter opened first, which is not stable across runs; the wakeup
    // must reach the socket that registered or the drain never runs.
    const registeredClient = daemon.registeredClient()
    expect(registeredClient, "adapter registered before its wakeup").toBeDefined()
    registeredClient?.write(makeNotification("wakeup", {}))

    // The claim row really travelled the drain to the pane...
    await waitForStdout(child, stdout, () => stdout.some((line) => JSON.stringify(line).includes("km-storage.foo")))
    // ...the adapter really asked the daemon for the rename...
    await waitForCondition(
      () =>
        daemon!.requests.some(
          (msg) =>
            msg.method === "tribe.rename" &&
            (msg.params as { new_name?: string } | undefined)?.new_name === "km-storage",
        ),
      "adapter asked the daemon to rename",
      { timeoutMs: 5_000 },
    )
    // ...and the refusal is written down with both identities and the daemon's own words.
    await waitForCondition(
      () =>
        existsSync(logPath) &&
        readFileSync(logPath, "utf8").includes(
          'auto-rename refused: requested "km-storage", verified "km-4-x7q": the name km-storage is held by @dev/2',
        ),
      "refused auto-rename reported at warn with both identities",
      { timeoutMs: 5_000 },
    )
    // 38257: the case drives a spawned adapter and a fake daemon end to end, so it budgets for a slow child start.
  }, 60_000)
})
