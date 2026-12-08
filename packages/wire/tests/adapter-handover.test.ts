/**
 * @failure  An adapter that takes over a session the plugin supervisor answered while the daemon was down (#42077)
 *           either refuses the host's calls because it never saw an initialize, or leaves the host with a stale tool
 *           catalog, or tells the host to re-list on every handover even when nothing changed (@cto 1074102d
 *           conditions 4 and 5).
 * @level    l2 - the real stdio adapter process with no daemon (autostart off), driven over its stdin like a host
 * @consumer @tribe/42077-supervisor-cold-giveup-terminal
 * @testonly none
 */
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { tribeAmbientEnvironmentNames } from "../src/daemon-environment.ts"
import { tribeLaunchDelivery, tribeToolCatalogDigest, tribeUnjoinedToolList } from "../src/lib/mcp-surface.ts"
import { TRIBE_PLUGIN_HANDOVER_CATALOG_ENV, TRIBE_PLUGIN_HOST_INITIALIZE_ENV } from "../src/lib/session-identity-env.ts"

const ADAPTER = resolve(import.meta.dirname, "../src/stdio-adapter.ts")
const BUN_BIN = process.versions.bun ? process.execPath : "bun"

let dir: string
const children: ChildProcess[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "adapter-handover-"))
})

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL")
  rmSync(dir, { recursive: true, force: true })
})

function adapterEnv(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of tribeAmbientEnvironmentNames()) delete env[name]
  return {
    ...env,
    TRIBE_DELIVERY: "pull",
    TRIBE_NO_AUTOSTART: "1",
    TRIBE_NAME: "",
    DEBUG_LOG: join(dir, "adapter.log"),
    ...overrides,
  }
}

function startAdapter(overrides: NodeJS.ProcessEnv = {}) {
  const child = spawn(BUN_BIN, [ADAPTER, "--socket", join(dir, "no-daemon.sock")], {
    cwd: dir,
    env: adapterEnv(overrides),
    stdio: ["pipe", "pipe", "pipe"],
  })
  children.push(child)
  const lines: Array<Record<string, unknown>> = []
  let buf = ""
  child.stdout?.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8")
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (line.trim() !== "") lines.push(JSON.parse(line) as Record<string, unknown>)
    }
  })
  return {
    lines,
    send: (message: Record<string, unknown>) =>
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
    reply: async (id: number) => {
      await vi.waitFor(() => expect(lines.some((line) => line.id === id)).toBe(true), { timeout: 10_000 })
      return lines.find((line) => line.id === id) as Record<string, unknown>
    },
    listChanged: () => lines.filter((line) => line.method === "notifications/tools/list_changed").length,
  }
}

const LANDING_DIGEST = tribeToolCatalogDigest(tribeUnjoinedToolList(tribeLaunchDelivery({ TRIBE_DELIVERY: "pull" })))
const HOST_INITIALIZE = JSON.stringify({ protocolVersion: "2025-06-18", clientInfo: { name: "codex", version: "1" } })

describe("an adapter that takes over a degraded session (#42077)", () => {
  it("serves tools/list and tools/call with no initialize of its own, as a respawn does", async () => {
    const adapter = startAdapter({
      [TRIBE_PLUGIN_HANDOVER_CATALOG_ENV]: LANDING_DIGEST,
      [TRIBE_PLUGIN_HOST_INITIALIZE_ENV]: HOST_INITIALIZE,
    })
    adapter.send({ id: 7, method: "tools/list" })
    const list = (await adapter.reply(7)).result as { tools: Array<{ name: string }> }
    expect(list.tools.length).toBeGreaterThan(0)
    adapter.send({ id: 8, method: "tools/call", params: { name: "members", arguments: {} } })
    const call = await adapter.reply(8)
    // Answered by the tool handler (here: no daemon, so a named failure), never a JSON-RPC "not initialized" error.
    expect(call.error).toBeUndefined()
    expect(call.result).toMatchObject({ content: [{ type: "text" }] })
  }, 30_000)

  it("sends no tools/list_changed when the served catalog is this landing's", async () => {
    const adapter = startAdapter({
      [TRIBE_PLUGIN_HANDOVER_CATALOG_ENV]: LANDING_DIGEST,
      [TRIBE_PLUGIN_HOST_INITIALIZE_ENV]: HOST_INITIALIZE,
    })
    adapter.send({ id: 1, method: "ping" })
    await adapter.reply(1)
    await new Promise((done) => setTimeout(done, 1_500))
    expect(adapter.listChanged()).toBe(0)
  }, 30_000)

  it("sends exactly one tools/list_changed when the served catalog differs", async () => {
    const adapter = startAdapter({
      [TRIBE_PLUGIN_HANDOVER_CATALOG_ENV]: "0".repeat(32),
      [TRIBE_PLUGIN_HOST_INITIALIZE_ENV]: HOST_INITIALIZE,
    })
    adapter.send({ id: 1, method: "ping" })
    await adapter.reply(1)
    await vi.waitFor(() => expect(adapter.listChanged()).toBe(1), { timeout: 5_000 })
    await new Promise((done) => setTimeout(done, 1_000))
    expect(adapter.listChanged()).toBe(1)
  }, 30_000)
})
