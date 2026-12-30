/**
 * @failure  #44960 (@cto fd7b9a03): agy Stop hook cannot detect a live inbox-wait when `inbox_wait_active` is missing
 *           from `tribe inbox-status --json`, `tribe members --json` omits `consumers`, or `maybeDeliveryNote`
 *           misleadingly says "no push client" while a pull seat holds an active `inbox-wait`.
 * @level    l1
 * @consumer tribe daemon `cli_inbox_status`, `tribe.members`, `maybeDeliveryNote`, and `tools/tribe-idle-attention-hook.ts`
 * @testonly none
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, Socket as NetSocket, type Server } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createScope } from "tribe-wire"
import { parseMembersObservation } from "../../../../wire/src/lib/member-observation.ts"
import { readUnverifiedTokenClaims } from "tribe-wire/lib/identity-token"
import { TRIBE_PROTOCOL_VERSION, type JsonRpcRequest } from "tribe-wire/lib/socket"
import { createTribeContext } from "../context.ts"
import { createStatements, openDatabase } from "../database.ts"
import type { LoadedIdentityVerifier } from "../identity-verifier.ts"
import { createBaseTribe } from "./base.ts"
import { withClientRegistry } from "./with-client-registry.ts"
import { withDispatcher } from "./with-dispatcher.ts"

const managedToken = (name: string, sid: string) =>
  `e30.${Buffer.from(JSON.stringify({ sid, act: { sub: name } })).toString("base64url")}.sig`

const managedVerifier: LoadedIdentityVerifier = {
  path: "/test/managed-verifier",
  suppliesGen: false,
  verify: async (token) => {
    try {
      const claims = readUnverifiedTokenClaims(token)
      return { result: "verified", actor: claims.actor, sid: claims.sid }
    } catch {
      return { result: "unreadable", reason: "invalid test token" }
    }
  },
}

/**
 * @consumer #44960 (@cto fd7b9a03): `tribe inbox-status --json` (`inbox_wait_active`), `tribe members --json`
 * (`consumers`), and `maybeDeliveryNote` (truthful wording when a pull seat holds a live `inbox-wait`).
 */

type TestSocket = NetSocket & {
  writes: string[]
}

function createTestSocket(): TestSocket {
  const socket = Object.assign(new NetSocket(), { writes: [] as string[] })
  Object.defineProperty(socket, "writable", { value: true, configurable: true })
  socket.write = ((chunk: string | Uint8Array) => {
    socket.writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }) as NetSocket["write"]
  return socket
}

function createFakeServer(): Server {
  return createServer()
}

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), "tribe-44960-"))
  const scope = createScope("44960-inbox-wait-observability")
  const db = openDatabase(join(dir, "tribe.sqlite"))
  const stmts = createStatements(db)
  scope.defer(() => db.close())

  const daemonCtx = createTribeContext({
    db,
    stmts,
    sessionId: "daemon-test",
    sessionRole: "daemon",
    initialName: "daemon",
    domains: [],
    claudeSessionId: null,
    claudeSessionName: null,
    onMessageInserted: undefined,
  })
  const { registry } = withClientRegistry()(createBaseTribe({ scope }))
  const daemon = withDispatcher({
    suppressWindowMs: Number.MAX_SAFE_INTEGER,
    identityVerifier: managedVerifier,
  })({
    scope,
    daemonSessionId: "daemon-test",
    startedAt: Date.now(),
    daemonVersion: "test",
    daemonPid: process.pid,
    config: {
      socketPath: join(dir, "tribe.sock"),
      dbPath: join(dir, "tribe.sqlite"),
      idleQuitAfterSec: -1,
      idleQuitSource: "flag" as const,
      inheritFd: null,
    },
    db,
    stmts,
    daemonCtx,
    registry,
    broadcast: {
      pushToClient() {},
      persistDeliveredCursor() {},
      async toConnected() {},
      log() {},
      flushConnection() {},
      discardConnection() {},
      messageTap() {},
    },
    socket: {
      server: createFakeServer(),
      socketPath: join(dir, "tribe.sock"),
      binding: Promise.resolve("listening" as const),
      inheritedFd: false,
      startedAt: Date.now(),
      handedOff: false,
    },
  })

  let seq = 0
  const nextId = (prefix: string) => `${prefix}-${++seq}`
  const { socketToClient } = registry

  return {
    connect(connId: string) {
      const socket = createTestSocket()
      const pendingName = `pending-${connId}`
      const pendingCtx = createTribeContext({
        db,
        stmts,
        sessionId: connId,
        sessionRole: "pending",
        initialName: pendingName,
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
        onMessageInserted: daemonCtx.onMessageInserted,
      })
      registry.attachTransport(connId, {
        socket,
        id: connId,
        name: pendingName,
        role: "pending",
        domains: [],
        project: dir,
        projectName: "hh",
        projectId: "test-project",
        pid: 0,
        launchId: null,
        launchParentPid: null,
        claudeSessionId: null,
        peerSocket: null,
        conn: "test",
        ctx: pendingCtx,
        registeredAt: Date.now(),
        lastActivityAt: Date.now(),
      })
      socketToClient.set(socket, connId)
      return socket
    },
    async request<T>(connId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
      const req: JsonRpcRequest = { jsonrpc: "2.0", id: nextId(method), method, params }
      const raw = await daemon.dispatcher.handleRequest(req, connId)
      const parsed = JSON.parse(raw) as { result?: T; error?: { code: number; message: string } }
      if (parsed.error) throw new Error(`${method} failed (${parsed.error.code}): ${parsed.error.message}`)
      return parsed.result as T
    },
    async register(connId: string, name: string, delivery: "push" | "pull") {
      const launchId = `launch-${connId}`
      return this.request(connId, "register", {
        name,
        role: "member",
        domains: [],
        cwd: dir,
        pid: process.pid,
        launchId,
        launchParentPid: process.pid,
        idToken: managedToken(name, launchId),
        projectName: "hh",
        projectId: "test-project",
        delivery,
        protocolVersion: TRIBE_PROTOCOL_VERSION,
      })
    },
    async dispose() {
      await scope[Symbol.asyncDispose]()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

let activeHarness: ReturnType<typeof createHarness> | null = null
let stdoutSpy: ReturnType<typeof vi.spyOn> | undefined

beforeEach(() => {
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
})

afterEach(async () => {
  stdoutSpy?.mockRestore()
  stdoutSpy = undefined
  if (activeHarness) {
    const h = activeHarness
    activeHarness = null
    await h.dispose()
  }
})

describe("44960 — inbox_wait_active, members consumers, and truthful inbox-wait delivery note", () => {
  it("exposes inbox_wait_active on cli_inbox_status, consumers on tribe.members, and truthful delivery note while a pull seat waits", async () => {
    const h = createHarness()
    activeHarness = h

    h.connect("conn-pull")
    await h.register("conn-pull", "@dev/23", "pull")

    h.connect("conn-push")
    await h.register("conn-push", "@cto", "push")

    // 1. Before any inbox-wait is parked: inbox_wait_active=false, pull consumers=[], push consumers=["push-client"].
    const statusBefore = await h.request<{ inbox_wait_active?: boolean }>("conn-push", "cli_inbox_status", {
      session: "@dev/23",
    })
    expect(statusBefore.inbox_wait_active).toBe(false)

    const membersBeforeRaw = await h.request<{ content: Array<{ text: string }> }>("conn-push", "tribe.members", {})
    const membersBefore = parseMembersObservation(JSON.parse(membersBeforeRaw.content[0]!.text))
    expect(membersBefore.sessions.find((s) => s.name === "@dev/23")?.consumers).toEqual([])
    expect(membersBefore.sessions.find((s) => s.name === "@cto")?.consumers).toEqual(["push-client"])

    // Sending an untracked notify to a pull seat WITHOUT inbox-wait still reports "no push client".
    const notifyWithoutWait = await h.request<{ content: Array<{ text: string }> }>("conn-push", "tribe.send", {
      to: "@dev/23",
      message: "heads up without waiter",
      type: "notify",
      summary: "heads up without waiter",
    })
    const notifyWithoutWaitPayload = JSON.parse(notifyWithoutWait.content[0]!.text) as { warning?: string }
    expect(notifyWithoutWaitPayload.warning).toContain("@dev/23: queued, no wakeup (no push client)")

    // 2. Observer cli_inbox_wait (--session) does NOT forge the seat's live consumer; only the seat's own launch-verified wait does.
    h.connect("conn-observer-wait")
    const observerPromise = h.request<{ status: string }>("conn-observer-wait", "cli_inbox_wait", {
      session: "@dev/23",
      timeout_ms: 60,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const statusWithObserver = await h.request<{ inbox_wait_active?: boolean }>("conn-push", "cli_inbox_status", {
      session: "@dev/23",
    })
    expect(statusWithObserver.inbox_wait_active).toBe(false)
    expect((await observerPromise).status).toBe("timeout")

    // 3. Park the seat's own launch-verified cli_inbox_wait_by_launch_v1 for @dev/23.
    h.connect("conn-wait")
    const waitPromise = h.request<{ status: string }>("conn-wait", "cli_inbox_wait_by_launch_v1", {
      launch_id: "launch-conn-pull",
      id_token: managedToken("@dev/23", "launch-conn-pull"),
      timeout_ms: 5_000,
      wake_on_correlated_reply: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    const statusDuring = await h.request<{ inbox_wait_active?: boolean }>("conn-push", "cli_inbox_status", {
      session: "@dev/23",
    })
    expect(statusDuring.inbox_wait_active).toBe(true)

    const membersDuringRaw = await h.request<{ content: Array<{ text: string }> }>("conn-push", "tribe.members", {})
    const membersDuring = parseMembersObservation(JSON.parse(membersDuringRaw.content[0]!.text))
    expect(membersDuring.sessions.find((s) => s.name === "@dev/23")?.consumers).toEqual(["inbox-wait"])

    // Sending an untracked notify while inbox-wait is active gives the truthful inbox-wait note.
    const notifyWithWait = await h.request<{ content: Array<{ text: string }> }>("conn-push", "tribe.send", {
      to: "@dev/23",
      message: "heads up while waiting",
      type: "notify",
      summary: "heads up while waiting",
    })
    const notifyWithWaitPayload = JSON.parse(notifyWithWait.content[0]!.text) as {
      warning?: string
      ended_wait?: boolean
    }
    expect(notifyWithWaitPayload.ended_wait).toBeUndefined()
    expect(notifyWithWaitPayload.warning).toContain(
      "@dev/23: queued (inbox-wait wakes on actionable/correlated mail, not untracked notify)",
    )
    expect(notifyWithWaitPayload.warning).not.toContain("no push client")

    // 4. Sending a tracked request wakes the parked inbox-wait immediately; inbox_wait_active returns to false and consumers to [].
    const askNow = async () => {
      const sent = await h.request<{ content: Array<{ text: string }> }>("conn-push", "tribe.send", {
        to: "@dev/23",
        message: "please answer now",
        type: "request",
        summary: "please answer now",
      })
      return JSON.parse(sent.content[0]!.text) as { ended_wait?: boolean }
    }
    expect(await askNow()).toMatchObject({ sent: true, ended_wait: true })
    const waitResult = await waitPromise
    expect(waitResult.status).toBe("woken")
    expect((await askNow()).ended_wait, "nobody waits any more").toBeUndefined()

    const statusAfter = await h.request<{ inbox_wait_active?: boolean }>("conn-push", "cli_inbox_status", {
      session: "@dev/23",
    })
    expect(statusAfter.inbox_wait_active).toBe(false)

    const membersAfterRaw = await h.request<{ content: Array<{ text: string }> }>("conn-push", "tribe.members", {})
    const membersAfter = parseMembersObservation(JSON.parse(membersAfterRaw.content[0]!.text))
    expect(membersAfter.sessions.find((s) => s.name === "@dev/23")?.consumers).toEqual([])
  })
})
