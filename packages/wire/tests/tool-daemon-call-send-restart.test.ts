/**
 * @failure A tribe.send made while the daemon restarts fails: the socket was gone 57 s on the 2026-12-11 19:17Z
 *   promotion restart, a single-recipient send retried only 8 s and a recipient-list send not at all (#44350).
 *   A retry that lands twice would be as wrong as one that never lands.
 * @level l2 — the REAL daemon on a temporary socket and database, stopped and started again on the same database,
 *   and the real reconnecting client under callTribeTool, the path both MCP adapters share.
 * @consumer @hh/tent/44350-wire-restart-bus-gap; stdio + http MCP adapters via callTribeTool.
 * @testonly none
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"
import { openDatabase } from "../../daemon/src/lib/database.ts"
import { connectToDaemon, createReconnectingClient, type DaemonClient } from "../src/client.ts"
import { tribeAmbientEnvironmentNames } from "../src/daemon-environment.ts"
import { callTribeTool } from "../src/lib/tool-daemon-call.ts"
import { TRIBE_PROTOCOL_VERSION } from "../src/lib/socket.ts"
import { launchToken, writeClaimsVerifier } from "./launch-token.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const DAEMON = resolve(HERE, "../../daemon/src/daemon.ts")
const BUN_BIN = process.versions.bun ? process.execPath : "bun"
const BASE_ENV: NodeJS.ProcessEnv = (() => {
  const env = { ...process.env }
  for (const name of tribeAmbientEnvironmentNames()) delete env[name]
  return env
})()

let tmpDir = ""
const daemons: ChildProcessWithoutNullStreams[] = []
const clients: DaemonClient[] = []

afterEach(() => {
  for (const client of clients.splice(0)) client.close()
  for (const daemon of daemons.splice(0)) daemon.kill("SIGKILL")
  if (tmpDir) safeRemoveSync(tmpDir, { within: realpathSync(tmpdir()), allowMissing: true })
  tmpDir = ""
})

function spawnDaemon(socketPath: string, dbPath: string, verifier: string): ChildProcessWithoutNullStreams {
  const proc = spawn(
    BUN_BIN,
    [DAEMON, "--socket", socketPath, "--db", dbPath, "--foreground", "--no-lore", "--identity-verifier", verifier],
    {
      cwd: tmpDir,
      env: {
        ...BASE_ENV,
        TRIBE_NO_PLUGINS: "1",
        TRIBE_ACTIVITY_LOG: join(tmpDir, "activity.jsonl"),
        TRIBE_DAEMON_STDERR_LOG: join(tmpDir, "daemon-stderr.log"),
        DEBUG_LOG: join(tmpDir, "daemon.log"),
        LOG_FILE: join(tmpDir, "daemon.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  ) as ChildProcessWithoutNullStreams
  daemons.push(proc)
  return proc
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((tick) => setTimeout(tick, 25))
  }
  const log = join(tmpDir, "daemon.log")
  throw new Error(`timed out waiting for ${label}\n${existsSync(log) ? readFileSync(log, "utf8").slice(-2_000) : ""}`)
}

function registration(name: string, launchId: string) {
  return {
    name,
    idToken: launchToken(launchId, name),
    launchId,
    launchParentPid: process.pid,
    role: "member",
    domains: ["test"],
    project: tmpDir,
    projectName: "test",
    protocolVersion: TRIBE_PROTOCOL_VERSION,
    pid: process.pid,
    delivery: "pull",
  }
}

function rowsWithContent(dbPath: string, content: string): number {
  const db = openDatabase(dbPath)
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE content = ?").get(content) as { n: number }).n
  } finally {
    db.close()
  }
}

function sentResult(result: unknown): Record<string, unknown> {
  const text = (result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "{}"
  return JSON.parse(text) as Record<string, unknown>
}

describe("callTribeTool send across a daemon restart (#44350)", () => {
  it("lands a retried send exactly once, a recipient list included", async () => {
    tmpDir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-send-restart-"))
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    const verifier = join(tmpDir, "launch-verifier.ts")
    writeClaimsVerifier(verifier, { gen: false })

    const first = spawnDaemon(socketPath, dbPath, verifier)
    await waitFor(() => existsSync(socketPath), "first daemon socket")
    // The recipients join once so the roster knows them; the sender re-registers on every reconnect.
    for (const name of ["@restart/r1", "@restart/r2"]) {
      const recipient = await connectToDaemon(socketPath)
      await recipient.call("register", registration(name, `restart-${name.slice(name.lastIndexOf("/") + 1)}`))
      recipient.close()
    }
    const sender = await createReconnectingClient({
      socketPath,
      noSpawn: true,
      onConnect: async (client) => {
        await client.call("register", registration("@restart/sender", "restart-sender"))
      },
    })
    clients.push(sender)

    // A single send and a recipient-list send under client message_ids land on the first daemon. Their retries below
    // model first writes that committed before the connection died: the same message_ids must dedupe on the restarted
    // daemon with zero duplicate rows (#44350, #44370).
    const single = { to: "@restart/r1", message: `single ${randomUUID()}`, type: "notify", summary: "single" }
    const messageId = randomUUID()
    expect(sentResult(await callTribeTool(sender, "send", { ...single, message_id: messageId }))).toMatchObject({
      sent: true,
    })
    const committedList = {
      to: ["@restart/r1", "@restart/r2"],
      message: `committed-list ${randomUUID()}`,
      type: "notify",
    }
    const committedListId = randomUUID()
    const firstListResult = sentResult(
      await callTribeTool(sender, "send", { ...committedList, summary: "committed-list", message_id: committedListId }),
    )
    expect(firstListResult).toMatchObject({ sent: true })
    const listRows = rowsWithContent(dbPath, committedList.message)
    expect(listRows).toBe(2)
    expect(rowsWithContent(dbPath, single.message)).toBe(1)

    first.kill("SIGTERM")
    await waitFor(() => first.exitCode !== null || first.signalCode !== null, "first daemon exit")
    await waitFor(() => !existsSync(socketPath), "first daemon socket removed", 10_000)

    // All three sends start while no daemon listens; they must outlast the gap and the reconnect.
    const list = { to: ["@restart/r1", "@restart/r2"], message: `list ${randomUUID()}`, type: "notify" }
    const retried = callTribeTool(sender, "send", { ...single, message_id: messageId }, { sendRetryDelayMs: 50 })
    const retriedList = callTribeTool(
      sender,
      "send",
      { ...committedList, summary: "committed-list", message_id: committedListId },
      { sendRetryDelayMs: 50 },
    )
    const listSend = callTribeTool(sender, "send", { ...list, summary: "list" }, { sendRetryDelayMs: 50 })
    await new Promise((gap) => setTimeout(gap, 1_500))
    spawnDaemon(socketPath, dbPath, verifier)

    const [retriedResult, retriedListResult, listResult] = await Promise.all([retried, retriedList, listSend])
    expect(sentResult(retriedResult)).toMatchObject({ id: messageId, deduplicated: true })
    expect(sentResult(retriedListResult)).toMatchObject({
      sent: true,
      ids: firstListResult.ids,
      deduplicated: true,
      deliveries: (firstListResult.deliveries as Array<Record<string, unknown>>).map((d) => ({
        recipient: d.recipient,
        deduplicated: true,
      })),
    })
    expect(sentResult(listResult)).toMatchObject({ sent: true })
    expect(rowsWithContent(dbPath, single.message)).toBe(1)
    expect(rowsWithContent(dbPath, committedList.message)).toBe(listRows)
    expect(rowsWithContent(dbPath, list.message)).toBe(listRows)
  }, 90_000)
})
