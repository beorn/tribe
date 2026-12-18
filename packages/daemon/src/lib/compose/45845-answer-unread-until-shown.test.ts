/**
 * @failure #45845: an agent on a host (Codex, Luna) asks a question mid-turn, the answer arrives during the same turn,
 *          and its inbox says 0 unread while nothing ever showed it. The daemon took a socket write as the read, but
 *          that socket only gets a wakeup without text, and the host queues the wake behind the running turn.
 * @level l1
 * @consumer the `register` handler (showsText), the session row it projects, and the acted-after rule as read by
 *           `cli_inbox_status`, `tribe.fetch` and the health page's inbox lag.
 * @testonly none
 */
import { createServer, Socket } from "node:net"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createScope } from "tribe-wire"
import { readUnverifiedTokenClaims } from "tribe-wire/lib/identity-token"
import { TRIBE_PROTOCOL_VERSION } from "tribe-wire/lib/socket"
import { recordTurnEndReceipt } from "../acted-after.ts"
import { createTribeContext } from "../context.ts"
import { createStatements, openDatabase } from "../database.ts"
import { projectHealthCadence } from "../health-cadence.ts"
import type { LoadedIdentityVerifier } from "../identity-verifier.ts"
import { createBaseTribe } from "./base.ts"
import { withBroadcast } from "./with-broadcast.ts"
import { withClientRegistry } from "./with-client-registry.ts"
import { withDispatcher } from "./with-dispatcher.ts"

const tokenFor = (name: string, sid: string) =>
  `e30.${Buffer.from(JSON.stringify({ sid, act: { sub: name } })).toString("base64url")}.sig`

const verifier: LoadedIdentityVerifier = {
  path: "/test/verifier",
  suppliesGen: false,
  verify: async (token) => {
    const claims = readUnverifiedTokenClaims(token)
    return { result: "verified", actor: claims.actor, sid: claims.sid }
  },
}

function createHarness() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-45845-"))
  const scope = createScope("45845-answer-unread")
  const db = openDatabase(join(dir, "tribe.sqlite"))
  const stmts = createStatements(db)
  scope.defer(() => db.close())
  const context = (sessionId: string, initialName: string, sessionRole: "daemon" | "pending") =>
    createTribeContext({
      db,
      stmts,
      sessionId,
      sessionRole,
      initialName,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
      onMessageInserted: undefined,
    })
  const daemonCtx = context("daemon-45845", "daemon", "daemon")
  const socketPath = join(dir, "tribe.sock")
  const base = {
    ...createBaseTribe({ scope }),
    config: {
      socketPath,
      dbPath: join(dir, "tribe.sqlite"),
      recallDbPath: join(dir, "recall.sqlite"),
      vaultDbPath: null,
      idleQuitAfterSec: -1,
      idleQuitSource: "flag" as const,
      inheritFd: null,
      focusPollMs: 60_000,
      summaryPollMs: 120_000,
      summarizerMode: "off" as const,
      recallEnabled: false,
    },
    db,
    stmts,
    daemonCtx,
    recall: null,
    socket: {
      server: createServer(),
      socketPath,
      binding: Promise.resolve("listening" as const),
      inheritedFd: false,
      startedAt: Date.now(),
      handedOff: false,
    },
  }
  const { registry } = withClientRegistry()(createBaseTribe({ scope }))
  const { broadcast } = withBroadcast()({ ...base, registry })
  const daemon = withDispatcher({ suppressWindowMs: Number.MAX_SAFE_INTEGER, identityVerifier: verifier })({
    ...base,
    registry,
    broadcast,
  })
  const writes = new Map<string, string[]>()
  let seq = 0

  async function request<T>(connId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
    const raw = await daemon.dispatcher.handleRequest({ jsonrpc: "2.0", id: `r-${++seq}`, method, params }, connId)
    const parsed = JSON.parse(raw) as { result?: T; error?: { code: number; message: string } }
    if (parsed.error) throw new Error(`${method} failed (${parsed.error.code}): ${parsed.error.message}`)
    return parsed.result as T
  }
  async function tool<T>(connId: string, name: string, params: Record<string, unknown>): Promise<T> {
    const result = await request<{ content: Array<{ text: string }> }>(connId, name, params)
    return JSON.parse(result.content[0]!.text) as T
  }

  return {
    db,
    tool,
    async register(name: string, declaration: Record<string, unknown> = {}) {
      const connId = `conn-${name}`
      const socket = new Socket()
      const lines: string[] = []
      writes.set(name, lines)
      Object.defineProperty(socket, "writable", { value: true, configurable: true })
      socket.write = (payload: string | Uint8Array) => {
        lines.push(String(payload))
        return true
      }
      registry.attachTransport(connId, {
        socket,
        id: connId,
        name: `pending-${connId}`,
        role: "pending",
        domains: [],
        project: dir,
        projectName: "hh",
        projectId: "p",
        pid: 0,
        launchId: null,
        launchParentPid: null,
        claudeSessionId: null,
        peerSocket: null,
        conn: "test",
        ctx: context(connId, `pending-${connId}`, "pending"),
        registeredAt: Date.now(),
        lastActivityAt: Date.now(),
        recall: { sessionId: null, claudePid: null },
      })
      const launchId = `launch-${name.replace(/\W/g, "")}`
      await request(connId, "register", {
        name,
        role: "member",
        domains: [],
        pid: process.pid,
        launchId,
        launchParentPid: process.pid,
        idToken: tokenFor(name, launchId),
        projectName: "hh",
        projectId: "p",
        delivery: "push",
        protocolVersion: TRIBE_PROTOCOL_VERSION,
        ...declaration,
      })
      return connId
    },
    async unread(name: string): Promise<string[]> {
      const status = await request<{ unread_ids: string[] }>(`conn-${name}`, "cli_inbox_status", { session: name })
      return status.unread_ids
    },
    wasWoken: (name: string, id: string) => writes.get(name)!.some((line) => line.includes(id)),
    /** The launch's turn ends now, after everything written to its socket so far. */
    endTurn(name: string) {
      const row = db.prepare("SELECT launch_id, launch_parent_pid FROM sessions WHERE name = ?").get(name) as {
        launch_id: string
        launch_parent_pid: number
      }
      recordTurnEndReceipt(db, {
        session: name,
        launchId: row.launch_id,
        launchParentPid: row.launch_parent_pid,
        receivedAt: Date.now() + 1_000,
      })
    },
    inboxLag: (name: string, now: number) =>
      projectHealthCadence(db, { now, connectedSessionNames: [name] }).inbox_lag.find((row) => row.session === name)!,
    async dispose() {
      await scope[Symbol.asyncDispose]()
      safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
    },
  }
}

type Harness = ReturnType<typeof createHarness>
let h: Harness
beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  h = createHarness()
})
afterEach(async () => {
  await h.dispose()
  vi.restoreAllMocks()
})

/** The worker asks the peer, and the peer's answer is written to the worker's socket. */
async function answered(type: "response" | "verdict"): Promise<string> {
  const ask = await h.tool<{ id: string }>("conn-@dev/5", "tribe.send", {
    to: "@cto",
    message: "may I build this?",
    summary: "question",
    type: "request",
  })
  const answer = await h.tool<{ id: string }>("conn-@cto", "tribe.send", {
    to: "@dev/5",
    message: "yes, build it",
    summary: "answer",
    type,
    reply: ask.id,
  })
  await vi.waitFor(() => expect(h.wasWoken("@dev/5", answer.id)).toBe(true))
  return answer.id
}

describe("an answer is read on write only where the connection shows its text (#45845)", () => {
  for (const type of ["response", "verdict"] as const) {
    it(`a ${type} to a push connection that declares nothing stays unread until the agent fetches it`, async () => {
      await h.register("@dev/5")
      await h.register("@cto")
      const id = await answered(type)
      expect(await h.unread("@dev/5")).toContain(id)

      await h.tool("conn-@dev/5", "tribe.send", { to: "@cto", message: "working", summary: "working", type: "notify" })
      h.endTurn("@dev/5")
      expect(await h.unread("@dev/5")).toContain(id)

      const read = await h.tool<{ attention: { actionable_unread: Array<{ id: string; content: string }> } }>(
        "conn-@dev/5",
        "tribe.fetch",
        {},
      )
      expect(read.attention.actionable_unread).toContainEqual(expect.objectContaining({ id, content: "yes, build it" }))
      expect(await h.unread("@dev/5")).not.toContain(id)
    })

    it(`a ${type} to a connection that declares it shows text is read by the write`, async () => {
      await h.register("@dev/5", { showsText: true })
      await h.register("@cto")
      expect(await h.unread("@dev/5")).not.toContain(await answered(type))
    })
  }

  it("health holds it for the inline grace, then counts it as written and not fetched", async () => {
    await h.register("@dev/5")
    await h.register("@cto")
    await answered("response")
    const running = h.inboxLag("@dev/5", Date.now())
    expect([running.actionable_rows, running.actionable_held_rows]).toEqual([0, 1])
    const late = h.inboxLag("@dev/5", Date.now() + 3_600_000)
    expect(late.actionable_rows).toBe(1)
    expect(late.actionable_causes.map((entry) => entry.cause)).toEqual(["delivered-inline-unfetched"])
  })

  it("health still names an answer that was never written to the connection", async () => {
    await h.register("@dev/5")
    await h.register("@cto")
    await answered("response")
    h.db.run("UPDATE sessions SET last_delivered_seq = 0 WHERE name = '@dev/5'")
    const lag = h.inboxLag("@dev/5", Date.now() + 3_600_000)
    expect(lag.actionable_causes.map((entry) => entry.cause)).toEqual(["never-delivered"])
  })

  it("refuses a declaration that is not a boolean", async () => {
    await expect(h.register("@dev/5", { showsText: "yes" })).rejects.toThrow("showsText must be a boolean")
  })
})
