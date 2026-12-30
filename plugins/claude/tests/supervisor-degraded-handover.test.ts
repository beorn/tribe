/**
 * @failure  A cold start that finds no daemon-published landing root gave up after the handshake budget and exited,
 *           and no claude-acp or codex host respawns an MCP server, so the seat had no Tribe for the life of its
 *           host process (2026-12-08: eight hosted seats). The supervisor must answer the host itself while degraded
 *           (named errors, never empty), keep waiting for the root, and hand the session to the landing adapter
 *           without dropping or double-answering a single request (#42077, @cto 2933146c and 1074102d).
 * @level    l2 - a real supervisor process, a fake daemon on a temp socket whose landing root appears on demand,
 *           and a stub landing adapter that records its stdin lines and handover environment
 * @consumer @tribe/42077-supervisor-cold-giveup-terminal
 * @testonly none
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createLineParser } from "../../../packages/wire/src/parser.ts"
import { isRequest, makeResponse } from "../../../packages/wire/src/rpc.ts"
import {
  tribeLaunchDelivery,
  tribeToolCatalogDigest,
  tribeUnjoinedToolList,
} from "../../../packages/wire/src/lib/mcp-surface.ts"
import { PLUGIN_CODE_ROOT_WINDOW_ENV } from "../supervisor-policy.ts"
import { AG_HOST_SESSION_STATE_DIR_ENV } from "tribe-wire/lib/ag-host-env"
import { HAB_ID_TOKEN_ENV, HAB_ID_TOKEN_FILE_ENV } from "tribe-wire/lib/hab-session-env"
import {
  TRIBE_PLUGIN_HANDOVER_CATALOG_ENV,
  TRIBE_PLUGIN_HOST_INITIALIZE_ENV,
  TRIBE_PLUGIN_PROVIDER_PARENT_PID_ENV,
} from "tribe-wire/lib/session-identity-env"

const PLUGIN_ROOT = resolve(import.meta.dirname, "..")
const SERVER = join(PLUGIN_ROOT, "server.ts")
const WINDOW_MS = 300

let dir: string
let landing: string
let socketPath: string
let stubLog: string
let daemon: Server
let publishedRoot: string | null = null
const children: ChildProcess[] = []

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "degraded-handover-"))
  landing = join(dir, "landing")
  mkdirSync(join(landing, "plugins", "claude"), { recursive: true })
  socketPath = join(dir, "tribe.sock")
  stubLog = join(dir, "stub.jsonl")
  publishedRoot = null
  // The stub stands in for the landing adapter: it records its handover env once, then every stdin line it gets.
  writeFileSync(
    join(landing, "plugins", "claude", "server.ts"),
    [
      'import { appendFileSync } from "node:fs"',
      "const out = process.env.STUB_LOG",
      "appendFileSync(out, JSON.stringify({ env: {",
      `  catalog: process.env.${TRIBE_PLUGIN_HANDOVER_CATALOG_ENV} ?? null,`,
      `  hostInitialize: process.env.${TRIBE_PLUGIN_HOST_INITIALIZE_ENV} ?? null } }) + "\\n")`,
      "let buf = ''",
      "process.stdin.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\\n')) >= 0) {",
      "  const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) appendFileSync(out, JSON.stringify({ line }) + '\\n') } })",
      "process.stdin.on('end', () => process.exit(0))",
      "",
    ].join("\n"),
  )
  // The fake daemon answers cli_status with no code identity until the test publishes the landing root.
  daemon = createServer((socket) => {
    const parse = createLineParser((msg) => {
      if (!isRequest(msg) || msg.method !== "cli_status") return
      socket.write(
        makeResponse(
          msg.id,
          publishedRoot === null
            ? { sessions: [] }
            : { sessions: [], daemon: { code_identity: { cert: "cert-1", root: publishedRoot } } },
        ),
      )
    })
    socket.on("data", parse)
    socket.on("error", () => {})
  })
  await new Promise<void>((done) => daemon.listen(socketPath, done))
})

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL")
  daemon?.close()
  // raw-delete-allow: this test's own mkdtemp root.
  rmSync(dir, { recursive: true, force: true })
})

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TRIBE_SOCKET: socketPath,
    TRIBE_NO_AUTOSTART: "1",
    TRIBE_NAME: "@agent/test",
    TRIBE_DELIVERY: "pull",
    STUB_LOG: stubLog,
    [AG_HOST_SESSION_STATE_DIR_ENV]: dir,
    [PLUGIN_CODE_ROOT_WINDOW_ENV]: String(WINDOW_MS),
    ...overrides,
  }
  delete env[HAB_ID_TOKEN_ENV]
  delete env[HAB_ID_TOKEN_FILE_ENV]
  delete env[TRIBE_PLUGIN_PROVIDER_PARENT_PID_ENV]
  return env
}

interface Host {
  readonly child: ChildProcess
  readonly replies: Array<Record<string, unknown>>
  send(message: Record<string, unknown>): void
  reply(id: number): Promise<Record<string, unknown>>
}

function startHost(overrides: NodeJS.ProcessEnv = {}): Host {
  const child = spawn(process.execPath, [SERVER], {
    cwd: PLUGIN_ROOT,
    env: baseEnv(overrides),
    stdio: ["pipe", "pipe", "pipe"],
  })
  children.push(child)
  const replies: Array<Record<string, unknown>> = []
  let buf = ""
  child.stdout?.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8")
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (line.trim() !== "") replies.push(JSON.parse(line) as Record<string, unknown>)
    }
  })
  return {
    child,
    replies,
    send: (message) => child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
    reply: async (id) => {
      let found: Record<string, unknown> | undefined
      await vi.waitFor(
        () => {
          found = replies.find((r) => r.id === id)
          expect(found).toBeDefined()
        },
        { timeout: 8_000 },
      )
      return found as Record<string, unknown>
    },
  }
}

interface StubRecord {
  readonly env?: { readonly catalog: string | null; readonly hostInitialize: string | null }
  readonly line?: string
}

/** The JSON-RPC id of a line the stub adapter received. */
function lineId(line: string): unknown {
  return (JSON.parse(line) as { id?: unknown }).id
}

function stubRecords(): StubRecord[] {
  if (!existsSync(stubLog)) return []
  return readFileSync(stubLog, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as StubRecord)
}

const INITIALIZE_PARAMS = {
  protocolVersion: "2025-06-18",
  capabilities: { roots: {} },
  clientInfo: { name: "codex-mcp-client", version: "9.9.9" },
}

describe("a cold start with no landing root answers the host itself, then hands over (#42077)", () => {
  it("answers initialize within the budget, lists the adapter's catalog, and fails every call by name", async () => {
    const host = startHost()
    const sentAt = Date.now()
    host.send({ id: 1, method: "initialize", params: INITIALIZE_PARAMS })
    const init = await host.reply(1)
    // The budget: the code-root window plus the supervisor's own start, well inside a host's ~10 s MCP timeout.
    expect(Date.now() - sentAt).toBeLessThan(WINDOW_MS + 5_000)
    expect(init.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "tribe" },
      capabilities: { tools: { listChanged: true } },
    })
    expect(String((init.result as { instructions?: unknown }).instructions)).toContain("Tribe coordination")
    host.send({ method: "notifications/initialized" })

    host.send({ id: 2, method: "tools/list" })
    const list = (await host.reply(2)).result as { tools: Array<{ name: string }> }
    const launch = tribeLaunchDelivery(baseEnv())
    expect(list.tools.map((tool) => tool.name)).toEqual(tribeUnjoinedToolList(launch).map((tool) => tool.name))

    host.send({ id: 3, method: "tools/call", params: { name: "fetch", arguments: {} } })
    const call = (await host.reply(3)).result as { isError: boolean; content: Array<{ text: string }> }
    expect(call.isError).toBe(true)
    expect(call.content[0]?.text).toMatch(
      /^tribe not connected: .+; retry \d+, next in \d+s; started \d{4}-\d{2}-\d{2}T/,
    )
    // No fake presence and no guessed root: nothing was spawned, and the supervisor did not exit.
    expect(stubRecords()).toEqual([])
    expect(host.child.exitCode).toBeNull()
  }, 20_000)

  it("hands over when the root appears: every request is answered degraded or forwarded, exactly once", async () => {
    const host = startHost()
    host.send({ id: 1, method: "initialize", params: INITIALIZE_PARAMS })
    await host.reply(1)
    host.send({ id: 2, method: "tools/list" })
    await host.reply(2)

    // Calls keep arriving while the root is published and the adapter is spawned: none may be dropped or doubled.
    const ids: number[] = []
    publishedRoot = landing
    for (let id = 100; id < 160; id += 1) {
      ids.push(id)
      host.send({ id, method: "tools/call", params: { name: "fetch", arguments: {} } })
      await new Promise((done) => setTimeout(done, 25))
    }
    await vi.waitFor(() => expect(stubRecords().some((r) => r.env !== undefined)).toBe(true), { timeout: 8_000 })
    // One more after the handover, so the forwarded side is never empty by timing luck.
    host.send({ id: 999, method: "tools/call", params: { name: "fetch", arguments: {} } })
    ids.push(999)
    await vi.waitFor(
      () => expect(stubRecords().some((r) => r.line !== undefined && lineId(r.line) === 999)).toBe(true),
      { timeout: 8_000 },
    )

    const answered = host.replies.map((r) => r.id).filter((id): id is number => typeof id === "number" && id >= 100)
    const forwarded = stubRecords()
      .filter((r) => r.line !== undefined)
      .map((r) => lineId(r.line as string) as number)
    expect(new Set(answered).size, "no request answered twice").toBe(answered.length)
    expect(new Set(forwarded).size, "no request forwarded twice").toBe(forwarded.length)
    expect(
      answered.filter((id) => forwarded.includes(id)),
      "never both answered and forwarded",
    ).toEqual([])
    expect(
      [...answered, ...forwarded].sort((a, b) => a - b),
      "never dropped",
    ).toEqual(ids)
    expect(forwarded).toContain(999)

    // The adapter that took over got the host's initialize verbatim and the digest of the catalog it was served.
    const env = stubRecords().find((r) => r.env !== undefined)?.env
    expect(JSON.parse(env?.hostInitialize ?? "null")).toEqual(INITIALIZE_PARAMS)
    expect(env?.catalog).toBe(tribeToolCatalogDigest(tribeUnjoinedToolList(tribeLaunchDelivery(baseEnv()))))
  }, 30_000)

  it("the host's EOF still ends the session: the landing adapter's stdin closes and the supervisor exits 0", async () => {
    const host = startHost()
    host.send({ id: 1, method: "initialize", params: INITIALIZE_PARAMS })
    await host.reply(1)
    publishedRoot = landing
    await vi.waitFor(() => expect(stubRecords().some((r) => r.env !== undefined)).toBe(true), { timeout: 8_000 })
    host.child.stdin?.end()
    await vi.waitFor(() => expect(host.child.exitCode).toBe(0), { timeout: 8_000 })
  }, 20_000)

  it("a host that leaves while degraded ends the supervisor: exit 0, never a spawn (@dev/12 d08b23ba)", async () => {
    const host = startHost()
    host.send({ id: 1, method: "initialize", params: INITIALIZE_PARAMS })
    await host.reply(1)
    let stderr = ""
    host.child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    host.child.stdin?.end()
    await vi.waitFor(() => expect(host.child.exitCode).toBe(0), { timeout: 5_000 })
    expect(stderr).toContain("the host closed stdin before any landing root was published; stopping")
    // A root published after the host left reaches no one: nothing is spawned for a session that is gone.
    publishedRoot = landing
    await new Promise((done) => setTimeout(done, 1_000))
    expect(stubRecords()).toEqual([])
  }, 20_000)

  it("a push host gets the degraded banner after initialized, naming why; the seat stays unjoined", async () => {
    const host = startHost({ TRIBE_DELIVERY: "push" })
    host.send({ id: 1, method: "initialize", params: INITIALIZE_PARAMS })
    const init = await host.reply(1)
    expect(init.result).toMatchObject({ capabilities: { experimental: { "claude/channel": {} } } })
    host.send({ method: "notifications/initialized" })
    await vi.waitFor(() => expect(host.replies.some((r) => r.method === "notifications/claude/channel")).toBe(true), {
      timeout: 8_000,
    })
    const banner = host.replies.find((r) => r.method === "notifications/claude/channel") as {
      params: { content: string; meta: Record<string, string> }
    }
    expect(banner.params.content).toMatch(/^\*\*tribe\*\* degraded: tribe not connected: .+not joined\.$/)
    expect(banner.params.meta).toEqual({ from: "tribe-startup", type: "system" })
  }, 20_000)
})
