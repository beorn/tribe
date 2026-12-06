/**
 * @failure  an unverified session's send is refused by the daemon, but the text its MCP caller gets names no route,
 *           so the model relays "passed, delivery not confirmed" and the operator's message is lost (#41051).
 * @level    l1
 * @consumer @hh/tent/41051 (@cto ruling 304459f5, option B: refuse to the sender verbatim and name the route)
 * @testonly none
 *
 * Real daemon + real stdio adapters. The operator's Mac session connects with a name of its own and no identity
 * token, so the daemon holds it as claimed. Its send must come back on the adapter's stdout as an error result that
 * says nothing was delivered and names the declared route, word for word, and no row may be written.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"
import { openDatabase } from "../../daemon/src/lib/database.ts"
import { tribeAmbientEnvironmentNames } from "../src/daemon-environment.ts"
import { launchToken } from "./launch-token.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const ADAPTER = resolve(HERE, "../src/stdio-adapter.ts")
const DAEMON = resolve(HERE, "../../daemon/src/daemon.ts")
const BUN_BIN = process.versions.bun ? process.execPath : "bun"
const ROUTE = "To reach {to}, write in its Hightea room or on Telegram to @chief/chat."

const BASE_ENV: NodeJS.ProcessEnv = (() => {
  const env = { ...process.env }
  for (const name of tribeAmbientEnvironmentNames()) delete env[name]
  return env
})()

type ToolResult = { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
type AdapterHandle = { child: ChildProcessWithoutNullStreams; stdout: Record<string, unknown>[]; logPath: string }

const children: ChildProcessWithoutNullStreams[] = []
let tmpDir = ""

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL")
  if (tmpDir) safeRemoveSync(tmpDir, { within: realpathSync(tmpdir()), allowMissing: true })
  tmpDir = ""
})

function writeJson(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
  child.stdin.write(`${JSON.stringify(payload)}\n`)
}

function collectStdout(child: ChildProcessWithoutNullStreams): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = []
  let buffer = ""
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8")
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>)
    }
  })
  return lines
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function callTool(adapter: AdapterHandle, id: number, name: string, args: Record<string, unknown>) {
  writeJson(adapter.child, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
  try {
    await waitFor(() => adapter.stdout.some((line) => line.id === id), `${name} response`)
  } catch (error) {
    const log = existsSync(adapter.logPath) ? readFileSync(adapter.logPath, "utf8").slice(-2000) : "(no log)"
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${log}`)
  }
  return adapter.stdout.find((line) => line.id === id)!.result as ToolResult
}

/** Registration can lag the initialize handshake; retry until the daemon knows this adapter. */
async function callToolWhenRegistered(
  adapter: AdapterHandle,
  firstId: number,
  name: string,
  args: Record<string, unknown>,
) {
  const deadline = Date.now() + 30_000
  for (let id = firstId; ; id += 100) {
    const result = await callTool(adapter, id, name, args)
    const text = result.content?.map((part) => part.text ?? "").join("\n") ?? ""
    if (!text.includes("awaiting daemon registration") && !text.includes("daemon connection closed")) return result
    if (Date.now() > deadline) throw new Error(`adapter never registered: ${text}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

function spawnAdapter(name: string, idToken: string, logName: string): AdapterHandle {
  const logPath = join(tmpDir, logName)
  const child = spawn(BUN_BIN, [ADAPTER, "--socket", join(tmpDir, "tribe.sock"), "--name", name], {
    cwd: tmpDir,
    env: {
      ...BASE_ENV,
      TRIBE_NAME: "",
      TRIBE_SESSION_NAME: "",
      TRIBE_DELIVERY: "pull",
      TRIBE_PULL_TRANSPORT: "mcp",
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_REQUIRE_JOIN: "0",
      TRIBE_TAKEOVER: "1",
      TRIBE_PLUGIN_ADAPTER_CHILD: "",
      TRIBE_PLUGIN_PROVIDER_PARENT_PID: "1",
      HAB_ID_TOKEN: idToken,
      DEBUG: "tribe:*",
      DEBUG_LOG: logPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as ChildProcessWithoutNullStreams
  children.push(child)
  const adapter: AdapterHandle = { child, stdout: collectStdout(child), logPath }
  writeJson(child, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "tribe-41051-test", version: "0" } },
  })
  writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
  return adapter
}

function sessionIdentitySid(dbPath: string, name: string): unknown {
  const db = openDatabase(dbPath)
  try {
    return (
      db.prepare("SELECT identity_sid FROM sessions WHERE name = ?").get(name) as { identity_sid?: unknown } | null
    )?.identity_sid
  } finally {
    db.close()
  }
}

function messageCount(dbPath: string, content: string): number {
  const db = openDatabase(dbPath)
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE content = ?").get(content) as { n: number }).n
  } finally {
    db.close()
  }
}

async function startDaemon(env: NodeJS.ProcessEnv): Promise<{ socketPath: string; dbPath: string }> {
  tmpDir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-41051-"))
  const socketPath = join(tmpDir, "tribe.sock")
  const dbPath = join(tmpDir, "tribe.db")
  const verifierPath = join(tmpDir, "verifier.ts")
  writeFileSync(
    verifierPath,
    `export const IDENTITY_VERIFIER_INTERFACE = 1
export async function verifyIdentity(token) {
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))
  return { result: "verified", actor: claims.act.sub, sid: claims.sid, gen: claims.gen }
}
`,
  )
  const daemon = spawn(
    BUN_BIN,
    [DAEMON, "--socket", socketPath, "--db", dbPath, "--foreground", "--no-lore", "--identity-verifier", verifierPath],
    {
      cwd: tmpDir,
      env: {
        ...BASE_ENV,
        TRIBE_NO_PLUGINS: "1",
        TRIBE_ACTIVITY_LOG: join(tmpDir, "activity.jsonl"),
        TRIBE_DAEMON_STDERR_LOG: join(tmpDir, "daemon-stderr.log"),
        DEBUG: "tribe:*",
        DEBUG_LOG: join(tmpDir, "daemon.log"),
        LOG_FILE: join(tmpDir, "daemon.log"),
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  ) as ChildProcessWithoutNullStreams
  children.push(daemon)
  await waitFor(() => existsSync(socketPath), "daemon socket")
  return { socketPath, dbPath }
}

async function refusedSend(dbPath: string, content: string): Promise<{ result: ToolResult; text: string }> {
  const seat = spawnAdapter("@dev/4", launchToken("dev4-launch", "@dev/4"), "dev4.log")
  await callToolWhenRegistered(seat, 10, "members", {})
  // The operator's Mac session: a name of its own and no identity token.
  const mac = spawnAdapter("duet", "", "duet.log")
  await callToolWhenRegistered(mac, 20, "members", {})
  // Registered by name with no verified launch: the daemon holds it as claimed (#37676).
  expect(sessionIdentitySid(dbPath, "duet")).toBeNull()
  const result = await callTool(mac, 30, "send", {
    to: "@dev/4",
    message: content,
    type: "request",
    summary: "feedback",
  })
  return { result, text: result.content?.map((part) => part.text ?? "").join("\n") ?? "" }
}

describe("#41051: an unverified session's refused send reaches its caller, naming the route", () => {
  it("a declared route: the error says nothing was delivered and names the route word for word", async () => {
    const { dbPath } = await startDaemon({ TRIBE_UNVERIFIED_SEND_ROUTE: ROUTE })
    const { result, text } = await refusedSend(dbPath, "operator feedback")
    expect(result.isError).toBe(true)
    expect(text).toContain("This session (duet) isn't a verified Wire member, so nothing was delivered to @dev/4.")
    expect(text).toContain("To reach @dev/4, write in its Hightea room or on Telegram to @chief/chat.")
    expect(messageCount(dbPath, "operator feedback")).toBe(0)
  }, 60_000)

  it("no declared route: the error still says nothing was delivered and names the missing setting", async () => {
    const { dbPath } = await startDaemon({})
    const { result, text } = await refusedSend(dbPath, "operator feedback, no route")
    expect(result.isError).toBe(true)
    expect(text).toContain("This session (duet) isn't a verified Wire member, so nothing was delivered to @dev/4.")
    expect(text).toContain("No other route to a seat is declared on this Wire (TRIBE_UNVERIFIED_SEND_ROUTE is unset).")
    expect(messageCount(dbPath, "operator feedback, no route")).toBe(0)
  }, 60_000)
})
