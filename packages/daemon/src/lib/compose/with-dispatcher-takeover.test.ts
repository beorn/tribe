/**
 * Explicit-persona takeover (20703) — a managed respawn that registers with
 * an EXPLICIT persona name AND `takeover: true` supersedes a live holder of
 * that name instead of hitting NameConflictError. Covers:
 *
 *   (a) regression pin — without `takeover`, an explicit-name collision from
 *       a different live pid still fails loud (c0b8caf behavior, unchanged).
 *   (b) takeover success — with `takeover: true` + the same explicit name,
 *       the live holder is retired (socket destroyed, dropped from the live
 *       roster) and a `session.superseded` journal event is recorded.
 *   (c) explicit-name guard — `takeover: true` WITHOUT an explicit `name`
 *       (the auto/adopted-name path) never supersedes, even when the
 *       resolved name collides with a live holder's name.
 *
 * Harness is a trimmed copy of `with-dispatcher-self-registration.test.ts`'s
 * `createDispatcherHarness()` (same fake-socket / fake-server shape), widened
 * to accept `claudeSessionName` and `takeover` register params and to expose
 * `db` for direct journal-row assertions.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server, Socket as NetSocket } from "node:net"
import type { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { addWriter, getLogLevel, setLogLevel } from "loggily"
import { createScope } from "tribe-wire"
import { TRIBE_PROTOCOL_VERSION, type JsonRpcRequest } from "tribe-wire/lib/socket"
import type { TribeRole } from "tribe-wire/lib/config"
import { createTribeContext } from "../context.ts"
import { openDatabase, createStatements } from "../database.ts"
import { sendMessage } from "../messaging.ts"
import { registerSession } from "../session.ts"
import { readProcessStartTime } from "../session-transport-state.ts"
import { withClientRegistry } from "./with-client-registry.ts"
import { createBaseTribe } from "./base.ts"
import { withDispatcher, type DispatcherRuntimeHooks } from "./with-dispatcher.ts"
import type { IdentityVerdict } from "../identity-verifier.ts"

let stdoutSpy: ReturnType<typeof vi.spyOn> | undefined
beforeEach(() => {
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
})
afterEach(() => {
  stdoutSpy?.mockRestore()
  stdoutSpy = undefined
})

const TOKEN_WITH_UNREADABLE_SIGNATURE = `e30.${Buffer.from(JSON.stringify({ sid: "unreadable-sid", act: { sub: "@dev/7" } })).toString("base64url")}.sig`

// Most older verifier fixtures name synthetic tokens by a short key. Present those keys in a readable JWT envelope
// at register, so the new daemon syntax gate tests the real shape while each stub still receives its original key.
const fixtureToken = (key: string) =>
  `e30.${Buffer.from(JSON.stringify({ sid: "fixture-sid", act: { sub: "@fixture" }, fixture: key })).toString("base64url")}.sig`
const fixtureKey = (token: string) => {
  const payload = token.split(".")[1]
  if (payload === undefined) return token
  try {
    return (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { fixture?: string }).fixture ?? token
  } catch {
    return token
  }
}

beforeEach(() => {
  // Takeover specimens intentionally exercise the dispatcher's loud ownership
  // handoff diagnostics; behavioral assertions below prove the displacement.
  vi.spyOn(console, "warn").mockImplementation(() => {})
})

type TestSocket = NetSocket & {
  destroyedByDispatcher: boolean
  writes: string[]
}

type RegisterResult = {
  sessionId: string
  name: string
  role: TribeRole
}

type CliStatusResult = {
  sessions: Array<{
    name: string
    pid: number
    role: TribeRole
  }>
}

type JsonRpcResponse<T> = {
  result?: T
  error?: {
    code: number
    message: string
    data?: { existing_names?: string[]; holder_pid?: number | null }
  }
}

type RegisterParams = {
  role?: TribeRole
  delivery?: "push" | "pull"
  adapterExitRecord?: unknown
  name?: string
  pid: number
  project: string
  claudeSessionName?: string
  takeover?: boolean
  identityToken?: string
  launchId?: string
  launchParentPid?: number
  idToken?: string
  mailboxAuthorityHash?: string
  filterMode?: string
}

let cleanup: (() => Promise<void>) | null = null

afterEach(async () => {
  if (!cleanup) return
  const dispose = cleanup
  cleanup = null
  await dispose()
})

describe("dispatcher explicit-persona takeover (@ag/tribe/20703)", () => {
  // @failure 26564: explicit malformed delivery must not silently inherit the omitted declaration's push default.
  // @level l2 @consumer raw registration validation before any transport becomes eligible
  it("refuses malformed delivery and retains push only for an omitted declaration", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("delivery-validation")
    const params = {
      name: "delivery-validation-member",
      role: "member",
      pid: 5101,
      project: "/tmp/p",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
    }
    for (const delivery of [null, "invalid", 42, {}]) {
      const refusal = parseError(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "invalid-delivery",
            method: "register",
            params: { ...params, delivery },
          },
          "delivery-validation",
        ),
      )
      expect(refusal.code).toBe(-32602)
      expect(refusal.message).toContain("register delivery must be push or pull")
      expect(harness.registry.isPushTransport("delivery-validation")).toBe(false)
    }
    const accepted = parseResult<RegisterResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "omitted-delivery",
          method: "register",
          params,
        },
        "delivery-validation",
      ),
    )
    expect(accepted).toMatchObject({ transportDelivery: "push", delivery: "push" })
    expect(harness.registry.isPushTransport("delivery-validation")).toBe(true)
  })

  it("rejects partial launch identity instead of silently downgrading to legacy registration", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-id-only")
    const idOnly = parseError(
      await harness.register("conn-id-only", {
        name: "@agent/76",
        pid: 2901,
        project: "/tmp/km-wt9-partial",
        launchId: "provider-launch-a",
      }),
    )
    expect(idOnly).toMatchObject({
      code: -32602,
      message: "register requires launchId and launchParentPid together; omit both for legacy transport registration",
    })

    harness.addPendingClient("conn-parent-only")
    const parentOnly = parseError(
      await harness.register("conn-parent-only", {
        name: "@agent/76",
        pid: 2902,
        project: "/tmp/km-wt9-partial",
        launchParentPid: 100,
      }),
    )
    expect(parentOnly).toMatchObject({
      code: -32602,
      message: "register requires launchId and launchParentPid together; omit both for legacy transport registration",
    })

    harness.addPendingClient("conn-invalid-pair")
    const invalidPair = parseError(
      await harness.register("conn-invalid-pair", {
        name: "@agent/76",
        pid: 2903,
        project: "/tmp/km-wt9-partial",
        launchId: " ",
        launchParentPid: 0,
      }),
    )
    expect(invalidPair).toMatchObject({
      code: -32602,
      message:
        "register launch identity requires a non-empty launchId and positive integer launchParentPid; omit both for legacy transport registration",
    })
  })

  it("(a) regression pin: without takeover, an explicit-name collision from a different live pid still fails loud", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-holder")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-holder", { name: "@agent/77", pid: 3001, project: "/tmp/km-wt9-a" }),
    )
    expect(holder.name).toBe("@agent/77")

    harness.addPendingClient("conn-contender")
    const err = parseError(
      await harness.register("conn-contender", { name: "@agent/77", pid: 3002, project: "/tmp/km-wt9-a" }),
    )
    expect(err.message).toBe('Name "@agent/77" is already taken by live pid 3001')
    expect(err.data?.holder_pid).toBe(3001)

    const status = parseResult<CliStatusResult>(await harness.cliStatus())
    const agentSessions = status.sessions.filter((s) => s.name === "@agent/77")
    expect(agentSessions).toHaveLength(1)
    expect(agentSessions[0]?.pid).toBe(3001)
    expect(harness.supersededEvents("@agent/77")).toHaveLength(0)
  })

  it("(b) takeover: explicit takeover:true supersedes the live holder and journals session.superseded", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const holderSocket = harness.addPendingClient("conn-holder")
    parseResult<RegisterResult>(
      await harness.register("conn-holder", { name: "@agent/78", pid: 4001, project: "/tmp/km-wt9-b" }),
    )

    harness.addPendingClient("conn-taker")
    // Pin the level: the parent shell's LOG_LEVEL must not decide whether this
    // behavior assertion sees the warning.
    const previousLogLevel = getLogLevel()
    setLogLevel("warn")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const taker = parseResult<RegisterResult>(
        await harness.register("conn-taker", {
          name: "@agent/78",
          pid: 4002,
          project: "/tmp/km-wt9-b",
          takeover: true,
        }),
      )
      expect(taker.name).toBe("@agent/78")

      expect(holderSocket.destroyedByDispatcher).toBe(true)

      const status = parseResult<CliStatusResult>(await harness.cliStatus())
      const agentSessions = status.sessions.filter((s) => s.name === "@agent/78")
      expect(agentSessions).toHaveLength(1)
      expect(agentSessions[0]?.pid).toBe(4002)

      const events = harness.supersededEvents("@agent/78")
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        name: "@agent/78",
        old_pid: 4001,
        new_pid: 4002,
        reason: "explicit-persona takeover (20703)",
      })

      // Loud-recovery evidence: the warn line names the superseded name and
      // both pids, so a human scanning logs can see the takeover happened
      // without querying the journal.
      const warnLines = warnSpy.mock.calls.map((call) => call.join(" "))
      const takeoverLine = warnLines.find((line) => /takeover: superseding live holder of "@agent\/78"/.test(line))
      expect(takeoverLine).toBeDefined()
      expect(takeoverLine).toContain("old pid 4001")
      expect(takeoverLine).toContain("new pid 4002")
    } finally {
      warnSpy.mockRestore()
      setLogLevel(previousLogLevel)
    }
  })

  it("(c) takeover requires an explicit name: takeover:true without `name` never supersedes, even on a resolved-name collision", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const holderSocket = harness.addPendingClient("conn-holder")
    parseResult<RegisterResult>(
      await harness.register("conn-holder", { name: "@agent/79", pid: 5001, project: "/tmp/km-wt9-c" }),
    )

    // No `name` param — only `claudeSessionName`, which resolveName() falls
    // back to (case 2) precisely because p.name is absent. It happens to
    // collide with the live holder's name, exercising the "resolved name
    // matches a live holder" branch WITHOUT the caller ever supplying an
    // explicit `name` — the exact guard `typeof p.name === "string"` protects.
    harness.addPendingClient("conn-contender")
    const err = parseError(
      await harness.register("conn-contender", {
        pid: 5002,
        project: "/tmp/km-wt9-c",
        claudeSessionName: "@agent/79",
        takeover: true,
      }),
    )
    expect(err.message).toBe('Name "@agent/79" is already taken by live pid 5001')
    expect(err.data?.holder_pid).toBe(5001)

    expect(holderSocket.destroyedByDispatcher).toBe(false)
    const status = parseResult<CliStatusResult>(await harness.cliStatus())
    const agentSessions = status.sessions.filter((s) => s.name === "@agent/79")
    expect(agentSessions).toHaveLength(1)
    expect(agentSessions[0]?.pid).toBe(5001)
    expect(harness.supersededEvents("@agent/79")).toHaveLength(0)
  })

  it("consumes takeover once per launch so a displaced launch cannot reclaim the persona", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-launch-a")
    parseResult<RegisterResult>(
      await harness.register("conn-launch-a", {
        name: "@agent/84",
        pid: 8401,
        project: "/tmp/km-wt9-launch-a",
        launchId: "provider-launch-a",
        launchParentPid: 84,
        takeover: true,
      }),
    )
    harness.db
      .prepare("INSERT INTO dedup (key, session_id, ts) VALUES (?, ?, ?)")
      .run("short-lived:test-key", "daemon-test", 0)
    harness.cleanupDedup(Number.MAX_SAFE_INTEGER)
    expect(harness.db.prepare("SELECT key FROM dedup ORDER BY key").all()).toEqual([
      { key: 'launch-takeover:["@agent/84","provider-launch-a",84]' },
    ])

    harness.addPendingClient("conn-launch-b")
    parseResult<RegisterResult>(
      await harness.register("conn-launch-b", {
        name: "@agent/84",
        pid: 8402,
        project: "/tmp/km-wt9-launch-b",
        launchId: "provider-launch-b",
        launchParentPid: 85,
        takeover: true,
      }),
    )

    harness.addPendingClient("conn-launch-a-replay")
    const replay = parseError(
      await harness.register("conn-launch-a-replay", {
        name: "@agent/84",
        pid: 8403,
        project: "/tmp/km-wt9-launch-a",
        launchId: "provider-launch-a",
        launchParentPid: 84,
        takeover: true,
      }),
    )
    expect(replay.message).toBe('Name "@agent/84" is already taken by live pid 8402')

    const status = parseResult<CliStatusResult>(await harness.cliStatus())
    expect(status.sessions.filter((session) => session.name === "@agent/84")).toEqual([
      expect.objectContaining({ pid: 8402 }),
    ])
    expect(harness.supersededEvents("@agent/84")).toHaveLength(1)
  })
})

describe("provider-parent transport fan-in (@ag/tribe/22631)", () => {
  it("attaches a legacy parent publisher and its launch-bearing MCP child without mutual takeover", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const parentSocket = harness.addPendingClient("conn-parent-publisher")
    const parent = parseResult<RegisterResult>(
      await harness.register("conn-parent-publisher", {
        name: "@dev/2",
        pid: 48829,
        project: "/tmp/hh-wt2",
        takeover: true,
      }),
    )

    const mcpSocket = harness.addPendingClient("conn-mcp-adapter")
    const mcp = parseResult<RegisterResult>(
      await harness.register("conn-mcp-adapter", {
        name: "@dev/2",
        pid: 49853,
        project: "/tmp/hh-wt2",
        takeover: true,
        identityToken: "tok-dev-2",
        launchId: "hab-dev-2-g7-a1",
        launchParentPid: 48829,
      }),
    )

    const reconnectedParentSocket = harness.addPendingClient("conn-parent-publisher-reconnect")
    const reconnectedParent = parseResult<RegisterResult>(
      await harness.register("conn-parent-publisher-reconnect", {
        name: "@dev/2",
        pid: 48829,
        project: "/tmp/hh-wt2",
        takeover: true,
      }),
    )

    expect(mcp.sessionId).toBe(parent.sessionId)
    expect(reconnectedParent.sessionId).toBe(parent.sessionId)
    expect(parentSocket.destroyedByDispatcher).toBe(false)
    expect(mcpSocket.destroyedByDispatcher).toBe(false)
    expect(reconnectedParentSocket.destroyedByDispatcher).toBe(false)
    expect(harness.supersededEvents("@dev/2")).toHaveLength(0)

    harness.dropClient("conn-parent-publisher")
    harness.dropClient("conn-mcp-adapter")
    harness.dropClient("conn-parent-publisher-reconnect")

    const restartedParentSocket = harness.addPendingClient("conn-parent-after-daemon-restart")
    const restartedParent = parseResult<RegisterResult>(
      await harness.register("conn-parent-after-daemon-restart", {
        name: "@dev/2",
        pid: 48829,
        project: "/tmp/hh-wt2",
        takeover: true,
      }),
    )
    expect(restartedParent.sessionId).toBe(parent.sessionId)
    expect(restartedParentSocket.destroyedByDispatcher).toBe(false)

    const persisted = harness.db
      .prepare("SELECT pid, identity_token, launch_id, launch_parent_pid FROM sessions WHERE id = ?")
      .get(parent.sessionId) as {
      pid: number
      identity_token: string | null
      launch_id: string | null
      launch_parent_pid: number | null
    }
    expect(persisted).toEqual({
      pid: 48829,
      identity_token: "tok-dev-2",
      launch_id: "hab-dev-2-g7-a1",
      launch_parent_pid: 48829,
    })
  })

  it("keeps a different full launch on the explicit takeover path", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const holderSocket = harness.addPendingClient("conn-launch-holder")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-launch-holder", {
        name: "@dev/2",
        pid: 49853,
        project: "/tmp/hh-wt2",
        takeover: true,
        identityToken: "tok-dev-2-old",
        launchId: "hab-dev-2-g7-a1",
        launchParentPid: 48829,
      }),
    )

    harness.addPendingClient("conn-foreign-launch")
    const foreign = parseResult<RegisterResult>(
      await harness.register("conn-foreign-launch", {
        name: "@dev/2",
        pid: 50999,
        project: "/tmp/hh-wt2",
        takeover: true,
        identityToken: "tok-dev-2-new",
        launchId: "hab-dev-2-g8-a1",
        launchParentPid: 49853,
      }),
    )

    expect(foreign.sessionId).not.toBe(holder.sessionId)
    expect(holderSocket.destroyedByDispatcher).toBe(true)
    expect(harness.supersededEvents("@dev/2")).toEqual([
      expect.objectContaining({
        old_pid: 49853,
        new_pid: 50999,
        reason: "explicit-persona takeover (20703)",
      }),
    ])
  })
})

describe("asymmetric identity displacement (@ag/tribe/21052)", () => {
  // The 19442 agent/4 adapter-death class: a token-less carrier (CLI drains
  // register with no identityToken) grabs a persona name across a daemon
  // restart; the managed adapter's re-register then hits NameConflictError and
  // its 20703 squatter-cleanup exit kills it permanently — the "squatter"
  // verdict was wrong. A token-BEARING explicit-persona claim must displace a
  // token-LESS live holder WITHOUT takeover. One-directional by construction:
  // token-less claimants never displace, and token-vs-token keeps fail-loud
  // semantics so 21049's mutual-eviction loop stays impossible.
  it("(a) token-bearing explicit claim supersedes a token-less live holder without takeover", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const holderSocket = harness.addPendingClient("conn-cli-holder")
    parseResult<RegisterResult>(
      await harness.register("conn-cli-holder", { name: "@agent/81", pid: 6001, project: "/tmp/km-wt9-d" }),
    )

    harness.addPendingClient("conn-adapter")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const claimant = parseResult<RegisterResult>(
        await harness.register("conn-adapter", {
          name: "@agent/81",
          pid: 6002,
          project: "/tmp/km-wt9-d",
          identityToken: "tok-agent81",
        }),
      )
      expect(claimant.name).toBe("@agent/81")
      expect(holderSocket.destroyedByDispatcher).toBe(true)

      const status = parseResult<CliStatusResult>(await harness.cliStatus())
      const agentSessions = status.sessions.filter((s) => s.name === "@agent/81")
      expect(agentSessions).toHaveLength(1)
      expect(agentSessions[0]?.pid).toBe(6002)

      const events = harness.supersededEvents("@agent/81")
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        name: "@agent/81",
        old_pid: 6001,
        new_pid: 6002,
        reason: "identity displacement of token-less holder (21052)",
      })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("(b) loop-proof pin: token-bearing vs token-bearing still fails loud (21049 unchanged)", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-adapter-1")
    parseResult<RegisterResult>(
      await harness.register("conn-adapter-1", {
        name: "@agent/82",
        pid: 7001,
        project: "/tmp/km-wt9-e",
        identityToken: "tok-first",
      }),
    )

    harness.addPendingClient("conn-adapter-2")
    const err = parseError(
      await harness.register("conn-adapter-2", {
        name: "@agent/82",
        pid: 7002,
        project: "/tmp/km-wt9-e",
        identityToken: "tok-second",
      }),
    )
    expect(err.message).toBe('Name "@agent/82" is already taken by live pid 7001')
    expect(harness.supersededEvents("@agent/82")).toHaveLength(0)
  })

  it("(c) token-less claimant never displaces a token-bearing holder", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const holderSocket = harness.addPendingClient("conn-adapter-holder")
    parseResult<RegisterResult>(
      await harness.register("conn-adapter-holder", {
        name: "@agent/83",
        pid: 8001,
        project: "/tmp/km-wt9-f",
        identityToken: "tok-holder",
      }),
    )

    harness.addPendingClient("conn-cli-claimant")
    const err = parseError(
      await harness.register("conn-cli-claimant", { name: "@agent/83", pid: 8002, project: "/tmp/km-wt9-f" }),
    )
    expect(err.message).toBe('Name "@agent/83" is already taken by live pid 8001')
    expect(holderSocket.destroyedByDispatcher).toBe(false)
    expect(harness.supersededEvents("@agent/83")).toHaveLength(0)
  })
})

describe("one-shot CLI join checkpoint (@ag/tribe/22429)", () => {
  it("observes the live native holder without claiming, renaming, or retiring it", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const holderSocket = harness.addPendingClient("conn-native-holder")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-native-holder", {
        name: "@agent/8",
        pid: 8801,
        project: "/tmp/km-wt8",
        launchId: "provider-launch-agent-8",
        launchParentPid: 88,
        takeover: true,
      }),
    )
    const sessionLinesBefore = harness.sessionLines()

    const checkpoint = parseResult<{
      joined: boolean
      observed: boolean
      name: string
      memberId: string
      transportPids: number[]
    }>(
      await harness.request("cli_join", {
        name: "@agent/8",
        role: "member",
        domains: ["test-lean"],
        delivery: "pull",
      }),
    )

    expect(checkpoint).toMatchObject({
      joined: true,
      observed: true,
      name: "@agent/8",
      memberId: holder.sessionId,
      transportPids: [8801],
    })
    expect(holderSocket.destroyedByDispatcher).toBe(false)
    expect(parseResult<CliStatusResult>(await harness.cliStatus()).sessions).toEqual([
      expect.objectContaining({ name: "@agent/8", pid: 8801 }),
    ])
    expect(harness.sessionLines()).toBe(sessionLinesBefore)
  })

  it("fails loud when no persistent native holder can own the requested persona", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const result = parseResult<{ joined: boolean; observed: boolean; error: string }>(
      await harness.request("cli_join", { name: "@agent/8", role: "member", domains: [], delivery: "pull" }),
    )

    expect(result).toMatchObject({ joined: false, observed: false })
    expect(result.error).toContain("one-shot CLI cannot establish persistent membership")
    expect(parseResult<CliStatusResult>(await harness.cliStatus()).sessions).toEqual([])
  })

  it("does not mistake a surviving watch transport for a persistent member", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-native-holder")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-native-holder", {
        name: "@agent/8",
        pid: 8801,
        project: "/tmp/km-wt8",
        takeover: true,
      }),
    )
    harness.addWatchTransport("conn-watch", holder.sessionId)
    harness.dropClient("conn-native-holder")

    const result = parseResult<{ joined: boolean; observed: boolean; error: string }>(
      await harness.request("cli_join", { name: "@agent/8" }),
    )

    expect(result).toMatchObject({ joined: false, observed: false })
    expect(result.error).toContain("one-shot CLI cannot establish persistent membership")
    expect(parseResult<CliStatusResult>(await harness.cliStatus()).sessions).toEqual([])
  })
})

function createDispatcherHarness(
  hooks: DispatcherRuntimeHooks = {},
  seed?: (ctx: ReturnType<typeof createTribeContext>) => void,
  configOverrides: { duplicateIncidentOwner?: string; duplicateYieldMode?: "observe" | "act" } = {},
) {
  const tempDir = mkdtempSync(join(tmpdir(), "tribe-dispatcher-takeover-"))
  const scope = createScope("dispatcher-takeover-test")
  const db = openDatabase(join(tempDir, "tribe.sqlite"))
  const stmts = createStatements(db)
  scope.defer(() => rmSync(tempDir, { recursive: true, force: true }))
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
  seed?.(daemonCtx)
  const { registry } = withClientRegistry()(createBaseTribe({ scope }))
  const { clients, socketToClient } = registry
  const healthLogs: Array<{ type: string; message: string }> = []
  const fakeServer = createFakeServer()

  const shape = {
    scope,
    daemonSessionId: "daemon-test",
    startedAt: Date.now(),
    daemonVersion: "test",
    daemonPid: process.pid,
    config: {
      socketPath: join(tempDir, "tribe.sock"),
      dbPath: join(tempDir, "tribe.sqlite"),
      idleQuitAfterSec: -1,
      idleQuitSource: "flag" as const,
      inheritFd: null,
      ...configOverrides,
    },
    db,
    stmts,
    daemonCtx,
    registry,
    broadcast: {
      notify() {},
      pushToClient() {},
      persistDeliveredCursor() {},
      async toConnected() {},
      log(message: string, type: string) {
        healthLogs.push({ message, type })
      },
      flushConnection() {},
      discardConnection() {},
      messageTap() {},
    },
    socket: {
      server: fakeServer,
      socketPath: join(tempDir, "tribe.sock"),
      binding: Promise.resolve("listening" as const),
      inheritedFd: false,
      startedAt: Date.now(),
      handedOff: false,
    },
  }
  const verifier = hooks.identityVerifier
  const daemon = withDispatcher({
    suppressWindowMs: Number.MAX_SAFE_INTEGER,
    ...hooks,
    ...(verifier === undefined || verifier === null
      ? {}
      : {
          identityVerifier: {
            ...verifier,
            async verify(token: string) {
              const key = fixtureKey(token)
              try {
                return await verifier.verify(key)
              } catch (error) {
                // Preserve the real verifier's leakage shape: its fault may echo the presented token, not our key.
                if (key !== token && error instanceof Error) throw new Error(error.message.replaceAll(key, token))
                throw error
              }
            },
          },
        }),
  })(shape)

  return {
    dispatcher: daemon.dispatcher,
    registry,
    daemonCtx,
    healthLogs,
    register(connId: string, params: RegisterParams) {
      const req: JsonRpcRequest = {
        jsonrpc: "2.0",
        id: `register-${connId}`,
        method: "register",
        params: {
          ...params,
          ...(hooks.identityVerifier &&
          params.idToken &&
          params.idToken !== "not-a-jws" &&
          !params.idToken.includes(".")
            ? { idToken: fixtureToken(params.idToken) }
            : {}),
          role: params.role ?? "member",
          projectName: "km-wt9",
          projectId: "test-project",
          delivery: params.delivery ?? "pull",
          protocolVersion: TRIBE_PROTOCOL_VERSION,
        },
      }
      return daemon.dispatcher.handleRequest(req, connId)
    },
    cliStatus() {
      return daemon.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "status", method: "cli_status", params: {} },
        "conn-status-probe",
      )
    },
    request(method: string, params: Record<string, unknown>) {
      return daemon.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: `request-${method}`, method, params },
        `conn-${method}-probe`,
      )
    },
    dropClient(connId: string): void {
      const client = clients.get(connId)
      if (client) socketToClient.delete(client.socket)
      registry.removeTransport(connId)
    },
    addWatchTransport(connId: string, sessionId: string): TestSocket {
      const member = Array.from(clients.values()).find(
        (client) => client.role === "member" && client.ctx.sessionId === sessionId,
      )
      if (!member) throw new Error(`cannot attach watch transport: member session ${sessionId} is not connected`)
      const socket = createTestSocket()
      registry.attachTransport(connId, {
        ...member,
        socket,
        id: connId,
        role: "watch",
        conn: "test-watch",
        registeredAt: Date.now(),
        lastActivityAt: Date.now(),
      })
      socketToClient.set(socket, connId)
      return socket
    },
    cleanupDedup(cutoff: number): void {
      stmts.cleanupDedup.run({ $cutoff: cutoff })
    },
    /** Direct journal-row read — `event.session.superseded` rows written by logEvent(). */
    supersededEvents(name: string): Array<{ name: string; old_pid: number; new_pid: number; reason: string }> {
      const rows = db
        .prepare("SELECT content FROM messages WHERE type = 'event.session.superseded' ORDER BY ts ASC")
        .all() as Array<{ content: string }>
      return rows
        .map((r) => JSON.parse(r.content) as { name: string; old_pid: number; new_pid: number; reason: string })
        .filter((e) => e.name === name)
    },
    sessionLines(): string {
      const rows = db.prepare("SELECT content FROM messages WHERE type = 'session' ORDER BY ts ASC").all() as Array<{
        content: string
      }>
      return rows.map((row) => row.content).join("\n")
    },
    addPendingClient(connId: string): TestSocket {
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
        project: "/tmp/km-wt9",
        projectName: "km-wt9",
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
    db: db as Database,
    stmts,
    async dispose() {
      await scope[Symbol.asyncDispose]()
    },
  }
}

describe("inactive session role precedence", () => {
  // @failure an inactive token row overrides the current connection's role on an ordinary join
  // @level l2 @consumer daemon join acknowledgment and participating-member projection
  // Existing fan-in rows specify roles on live siblings; they miss omitted-role adoption in either direction.
  it.each([
    { currentRole: "member", priorRole: "watch" },
    { currentRole: "watch", priorRole: "member" },
  ] as const)("join keeps $currentRole over inactive $priorRole metadata", async ({ currentRole, priorRole }) => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("role-prior")
    parseResult<RegisterResult>(
      await harness.register("role-prior", {
        name: "role-prior-name",
        role: priorRole,
        pid: 0,
        project: "/tmp/role-prior",
        identityToken: "prior-role-token",
      }),
    )
    harness.dropClient("role-prior")
    harness.addPendingClient("role-current")
    const current = parseResult<RegisterResult>(
      await harness.register("role-current", {
        name: "role-current-name",
        role: currentRole,
        pid: 0,
        project: "/tmp/role-current",
        identityToken: "current-role-token",
      }),
    )
    const result = parseResult<{ content: Array<{ text: string }> }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "role-join",
          method: "tribe.join",
          params: { identity_token: "prior-role-token" },
        },
        "role-current",
      ),
    )
    const joined = JSON.parse(result.content[0]!.text) as { joined?: boolean; name?: string; role?: string }
    expect(joined).toMatchObject({ joined: true, name: "role-prior-name", role: currentRole })
    expect(harness.registry.clients.get("role-current")?.role).toBe(currentRole)
    expect(harness.registry.getActiveSessionIds().has(current.sessionId)).toBe(currentRole === "member")
    expect(harness.registry.getActiveSessionInfo().some((row) => row.id === current.sessionId)).toBe(
      currentRole === "member",
    )
    expect(harness.db.prepare("SELECT role FROM sessions WHERE id = ?").get(current.sessionId)).toEqual({
      role: currentRole,
    })
  })

  // @failure a role-omitted reconnect inherits inactive watch instead of the registration's member default
  // @level l2 @consumer daemon register acknowledgment, identity/state adoption and member projection
  // The harness register helper supplies member; the already-exposed dispatcher exercises a genuinely omitted role.
  it("register adopts inactive watch identity and state while resolving to member", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("role-prior")
    const prior = parseResult<RegisterResult>(
      await harness.register("role-prior", {
        name: "role-reconnect",
        role: "watch",
        pid: process.pid,
        project: "/tmp/role-reconnect",
        identityToken: "reconnect-token",
        filterMode: "focus",
      }),
    )
    harness.dropClient("role-prior")
    harness.addPendingClient("role-current")
    const current = parseResult<RegisterResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "role-register",
          method: "register",
          params: {
            pid: process.pid,
            project: "/tmp/role-reconnect",
            identityToken: "reconnect-token",
            protocolVersion: TRIBE_PROTOCOL_VERSION,
            delivery: "pull",
          },
        },
        "role-current",
      ),
    )
    expect(current).toMatchObject({ sessionId: prior.sessionId, name: "role-reconnect", role: "member" })
    expect(harness.registry.clients.get("role-current")?.role).toBe("member")
    expect(harness.registry.getActiveSessionIds().has(prior.sessionId)).toBe(true)
    expect(harness.registry.getActiveSessionInfo()).toEqual([
      expect.objectContaining({ id: prior.sessionId, role: "member" }),
    ])
    expect(
      harness.db.prepare("SELECT role, identity_token, filter_mode FROM sessions WHERE id = ?").get(prior.sessionId),
    ).toEqual({
      role: "member",
      identity_token: "reconnect-token",
      filter_mode: "focus",
    })
  })
})

// 25074 3b — the verifier seam on register (@cto 4a194bbf). The verifier is a stub keyed by token, so each case
// states exactly what the composing layer answered; hh's real module has its own test at the root.
describe("dispatcher identity verification on register (25074 3b)", () => {
  const verdicts: Record<string, IdentityVerdict | Error> = {
    "token-dev7": { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 },
    "token-dev8": { result: "verified", actor: "@dev/8", sid: "sid-dev8", gen: 1 },
    "token-watch": { result: "verified", actor: "coordination-watch", sid: "sid-watch", gen: 1 },
    "token-dead": { result: "contradicted", reason: "instance-is-live: @dev/7 is not live at generation 3" },
    "token-garbled": { result: "unreadable", reason: "malformed token" },
    "not-a-jws": { result: "unreadable", reason: "malformed token" },
    [TOKEN_WITH_UNREADABLE_SIGNATURE]: { result: "unreadable", reason: "signature key unavailable" },
    "token-absent": { result: "absent" },
    "token-fault": new Error("signing key unreadable"),
    "token-leaky": new Error("verifier failed on token-leaky"),
  }
  const identityVerifier = {
    path: "/stub/identity-verifier.ts",
    suppliesGen: false,
    verify: async (token: string): Promise<IdentityVerdict> => {
      const verdict = verdicts[token]
      if (verdict === undefined) throw new Error(`stub has no verdict for ${token}`)
      if (verdict instanceof Error) throw verdict
      return verdict
    },
  }
  const identitySid = (harness: ReturnType<typeof createDispatcherHarness>, name: string) =>
    (
      harness.db.prepare("SELECT identity_sid FROM sessions WHERE name = ?").get(name) as {
        identity_sid: string | null
      }
    ).identity_sid
  // Registers the seat through the PRODUCTION register path and returns the DURABLE ROW's id -- the key the refusal
  // store uses (29686), never `sessions.identity_sid`, which is the launch-side spelling ("sid-dev7").
  const registeredSeat = async (
    harness: ReturnType<typeof createDispatcherHarness>,
    connId: string,
    idToken: string,
  ) => {
    harness.addPendingClient(connId)
    parseResult<RegisterResult>(
      await harness.register(connId, {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken,
      }),
    )
    return (
      harness.db.prepare("SELECT id FROM sessions WHERE name = '@dev/7' ORDER BY updated_at DESC").get() as {
        id: string
      }
    ).id
  }
  // A gen-SUPPLYING verifier (@cto ruling 4a). A dropped gen is NOT why a refusal arm records `launch_id: null` (@cto
  // B1 of the combined REVISE: that null is by name for every kind that refuses before naming an instance), so this
  // verifier exists to show the arms that DO record the instance a verdict proved.
  const genVerifier = {
    path: "/stub/identity-verifier.ts",
    suppliesGen: true,
    verify: async (token: string): Promise<IdentityVerdict> => {
      const verdicts: Record<string, IdentityVerdict> = {
        "token-dev7": { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 },
        "token-dev8": { result: "verified", actor: "@dev/8", sid: "sid-dev8", gen: 1 },
      }
      const verdict = verdicts[token]
      if (verdict === undefined) throw new Error(`stub has no verdict for ${token}`)
      return verdict
    },
  }
  // A gen-supplying verifier keyed by the caller for the two sites whose STATE no neighbouring fixture builds: the
  // launch-authority site needs a service-principal row, and the persona-token site needs a persona reached with a
  // PROVEN instance.
  const siteVerifier = (verdicts: Record<string, IdentityVerdict>) => ({
    path: "/stub/identity-verifier.ts",
    suppliesGen: true,
    verify: async (token: string): Promise<IdentityVerdict> => {
      const verdict = verdicts[token]
      if (verdict === undefined) throw new Error(`stub has no verdict for ${token}`)
      return verdict
    },
  })
  const membersAuthority = async (harness: ReturnType<typeof createDispatcherHarness>) => {
    const result = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.members", {}))
    const sessions = (JSON.parse(result.content[0]!.text) as { sessions: Array<{ name: string; authority: string }> })
      .sessions
    return Object.fromEntries(sessions.map((session) => [session.name, session.authority]))
  }

  it("a verified token registers the session keyed by its sid, and members reads it as verified", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-verified")
    parseResult<RegisterResult>(
      await harness.register("conn-verified", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        launchParentPid: 4100,
        idToken: "token-dev7",
      }),
    )
    harness.addPendingClient("conn-claimed")
    parseResult<RegisterResult>(
      await harness.register("conn-claimed", { name: "hand-shell", pid: 4102, project: "/tmp/p" }),
    )

    expect(identitySid(harness, "@dev/7")).toBe("sid-dev7")
    expect(await membersAuthority(harness)).toMatchObject({ "@dev/7": "verified", "hand-shell": "claimed" })
  })

  /**
   * @failure A managed daemon accepts an addressable persona with no usable launch token as a claimed session.
   * @level l1
   * @consumer 26524: the register refusal precedes session creation and names the repair.
   */
  it.each([
    { label: "missing", idToken: undefined },
    { label: "verifier-absent", idToken: "token-absent" },
    { label: "malformed", idToken: "not-a-jws" },
  ])("refuses a managed explicit persona with a $label identity token", async ({ label, idToken }) => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient(`conn-${label}`)
    const refusal = parseError(
      await harness.register(`conn-${label}`, { name: "@dev/9", pid: 4102, project: "/tmp/p", idToken }),
    )
    expect(refusal).toMatchObject({ code: -32003, data: { kind: "identity-token-missing" } })
    expect(refusal.message).toContain("@dev/9")
    expect(refusal.message).toContain("HAB_ID_TOKEN")
    expect(refusal.message).toContain("launch through hab")
    expect(refusal.message).toContain("join without a persona name")
    // #38632: a seat name is not a participant, so the participant cure would be false advice here.
    expect(refusal.message).not.toContain("hab participant mint")
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@dev/9'").get()).toEqual({ n: 0 })
    expect(harness.healthLogs).toEqual([
      { type: "health:identity-token-missing", message: expect.stringContaining("@dev/9") },
    ])
  })

  // @failure An extra adapter missing launch credentials pages Wire while the authorized seat is still served.
  // @level l2 @consumer Hab service health reads the daemon's registration issues.
  it("pages on a missing identity only after the verified seat loses its transport", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-verified")
    const primary = parseResult<RegisterResult>(
      await harness.register("conn-verified", {
        name: "@dev/7",
        pid: process.pid,
        project: "/tmp/p",
        idToken: "token-dev7",
        launchParentPid: process.pid,
      }),
    )
    harness.addPendingClient("conn-extra")
    const refusal = parseError(await harness.register("conn-extra", { name: "@dev/7", pid: 10390, project: "/tmp/p" }))
    expect(refusal).toMatchObject({ code: -32003, data: { kind: "identity-token-missing", reason: "missing" } })
    expect(harness.registry.getActiveSessionInfo()).toEqual([
      expect.objectContaining({ id: primary.sessionId, name: "@dev/7", pid: process.pid }),
    ])
    expect(harness.healthLogs).toEqual([
      { type: "health:identity-token-missing", message: expect.stringContaining("@dev/7") },
    ])

    type RegistrationHealth = { registration_issues: string[]; registration_notes: string[] }
    const served = parseResult<RegistrationHealth>(await harness.cliStatus())
    harness.db
      .prepare("UPDATE sessions SET launch_parent_start_time = ? WHERE id = ?")
      .run("old-birth", primary.sessionId)
    const unprovedLaunch = parseResult<RegistrationHealth>(await harness.cliStatus())
    harness.dropClient("conn-verified")
    const disconnected = parseResult<RegistrationHealth>(await harness.cliStatus())

    expect(disconnected.registration_issues).toEqual([expect.stringContaining("no live transport holds the name")])
    expect(served.registration_issues).toEqual([])
    expect(served.registration_notes).toEqual([
      expect.stringMatching(
        new RegExp(
          `^1 refused tokenless registrations for @dev/7 since .+, latest .+; primary ${process.pid} verified$`,
        ),
      ),
    ])
    expect(unprovedLaunch.registration_issues).toHaveLength(1)
    expect(unprovedLaunch.registration_notes).toEqual([])
    expect(disconnected.registration_notes).toEqual([])
  })

  it("keeps a tokenless bare name and unnamed child claimed under a managed daemon", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-bare")
    parseResult<RegisterResult>(
      await harness.register("conn-bare", { name: "standalone", pid: 4102, project: "/tmp/p" }),
    )
    harness.addPendingClient("conn-unnamed")
    parseResult<RegisterResult>(await harness.register("conn-unnamed", { pid: 4103, project: "/tmp/p" }))
    expect(await membersAuthority(harness)).toMatchObject({ standalone: "claimed" })
    expect(harness.healthLogs).toEqual([])
  })

  /**
   * @failure A tokenless bare session registers successfully, then claims an explicit persona through join or rename.
   * @level l1
   * @consumer 26524: runtime identity changes obey the same managed-persona proof rule as register.
   */
  it.each([
    { method: "tribe.join", params: { name: "@dev/9" } },
    { method: "tribe.rename", params: { new_name: "@dev/9" } },
  ])(
    "refuses a tokenless runtime persona claim through $method while preserving the session",
    async ({ method, params }) => {
      const harness = createDispatcherHarness({ identityVerifier })
      cleanup = harness.dispose
      harness.addPendingClient("conn-bare")
      parseResult<RegisterResult>(
        await harness.register("conn-bare", { name: "standalone", pid: 4102, project: "/tmp/p" }),
      )
      const refusal = parseError(
        await harness.dispatcher.handleRequest(
          { jsonrpc: "2.0", id: `runtime-${method}`, method, params },
          "conn-bare",
        ),
      )
      expect(refusal).toMatchObject({ code: -32003, data: { kind: "identity-token-missing" } })
      expect(refusal.message).toContain("@dev/9")
      expect(refusal.message).toContain("HAB_ID_TOKEN")
      expect(harness.db.prepare("SELECT name FROM sessions WHERE name = 'standalone'").get()).toEqual({
        name: "standalone",
      })
      expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@dev/9'").get()).toEqual({ n: 0 })
      expect(await membersAuthority(harness)).toMatchObject({ standalone: "claimed" })
    },
  )

  /**
   * @failure A stale launch rename re-applies a persona to a tokenless bare register.
   * @level l1
   * @consumer 26524: persisted identity cannot bypass the managed register guard.
   */
  it("skips a persisted persona rename when the registering launch has no verified token", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    // #43635: the launch's own row carries the stale persona label (there is no second store any more).
    harness.db
      .prepare(
        "INSERT INTO sessions (id, name, role, pid, started_at, updated_at, launch_id, launch_parent_pid) VALUES (?, ?, 'member', 0, ?, ?, ?, ?)",
      )
      .run("seed-bare", "@dev/9", Date.now(), Date.now(), "bare-launch", 4101)
    harness.addPendingClient("conn-bare")
    const registered = parseResult<RegisterResult>(
      await harness.register("conn-bare", {
        name: "standalone",
        pid: 4102,
        project: "/tmp/p",
        launchId: "bare-launch",
        launchParentPid: 4101,
      }),
    )
    expect(registered.name).toBe("standalone")
    expect(await membersAuthority(harness)).toMatchObject({ standalone: "claimed" })
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).toContain('skipped persisted persona rename "@dev/9"')
  })

  it("refuses an implicit persona adoption through runtime join from a tokenless session", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-prior")
    parseResult<RegisterResult>(
      await harness.register("conn-prior", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        idToken: "token-dev7",
        identityToken: "adoption-token",
        launchId: "sid-dev7",
        launchParentPid: 4100,
      }),
    )
    harness.dropClient("conn-prior")
    harness.addPendingClient("conn-bare")
    parseResult<RegisterResult>(
      await harness.register("conn-bare", { name: "standalone", pid: 4102, project: "/tmp/p" }),
    )
    const refusal = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "implicit-runtime-join",
          method: "tribe.join",
          params: { identity_token: "adoption-token" },
        },
        "conn-bare",
      ),
    )
    expect(refusal).toMatchObject({ code: -32003, data: { kind: "identity-token-missing" } })
    expect(harness.db.prepare("SELECT name FROM sessions WHERE name = 'standalone'").get()).toEqual({
      name: "standalone",
    })
  })

  it("refuses a bare tokenless register that would adopt a prior explicit persona by pid and cwd", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-prior")
    parseResult<RegisterResult>(
      await harness.register("conn-prior", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        idToken: "token-dev7",
        launchId: "sid-dev7",
        launchParentPid: 4100,
      }),
    )
    harness.dropClient("conn-prior")
    harness.addPendingClient("conn-bare")
    const refusal = parseError(
      await harness.register("conn-bare", { name: "standalone", pid: 4101, project: "/tmp/p" }),
    )
    expect(refusal).toMatchObject({ code: -32003, data: { kind: "identity-token-missing" } })
    expect(refusal.message).toContain("@dev/7")
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = 'standalone'").get()).toEqual({ n: 0 })
    expect(identitySid(harness, "@dev/7")).toBe("sid-dev7")
    expect(harness.healthLogs).toEqual([
      { type: "health:identity-token-missing", message: expect.stringContaining("@dev/7") },
    ])
  })

  /**
   * @failure A bare register with an unusable token adopts a prior persona through pid/cwd and erases its verified sid.
   * @level l1
   * @consumer 26524: judge the effective name against the token verdict before reusing the prior session row.
   */
  it.each([
    { label: "malformed", idToken: "not-a-jws", reason: "malformed" },
    { label: "verifier-absent", idToken: "token-absent", reason: "absent" },
  ])("refuses a bare $label token adopting an explicit persona by pid and cwd", async ({ idToken, reason }) => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-prior")
    parseResult<RegisterResult>(
      await harness.register("conn-prior", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        idToken: "token-dev7",
        launchId: "sid-dev7",
        launchParentPid: 4100,
      }),
    )
    harness.dropClient("conn-prior")
    harness.addPendingClient("conn-bare")
    const refusal = parseError(
      await harness.register("conn-bare", { name: "standalone", pid: 4101, project: "/tmp/p", idToken }),
    )
    expect(refusal).toMatchObject({ code: -32003, data: { kind: "identity-token-missing", reason } })
    expect(refusal.message).toContain("@dev/7")
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = 'standalone'").get()).toEqual({ n: 0 })
    expect(identitySid(harness, "@dev/7")).toBe("sid-dev7")
    expect(harness.healthLogs).toEqual([
      { type: "health:identity-token-missing", message: expect.stringContaining("@dev/7") },
    ])
  })

  it("keeps a verified row intact on an unverified pid/cwd match", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-prior")
    parseResult<RegisterResult>(
      await harness.register("conn-prior", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        idToken: "token-dev7",
        launchId: "sid-dev7",
        launchParentPid: 4100,
      }),
    )
    harness.dropClient("conn-prior")
    harness.addPendingClient("conn-bare")
    const refusal = parseError(
      await harness.register("conn-bare", {
        name: "standalone",
        pid: 4101,
        project: "/tmp/p",
        idToken: TOKEN_WITH_UNREADABLE_SIGNATURE,
      }),
    )
    expect(refusal.code).toBe(-32003)
    expect(identitySid(harness, "@dev/7")).toBe("sid-dev7")
  })

  // 25074 step 3 went live at 2026-09-24 08:02 PDT and every verified seat's `tribe inbox-status` answered "resolved to
  // 0 sessions": the CLI asks by the seat's bare launch id (HAB_SESSION_LAUNCH_ID, which IS the token's sid), and a
  // verified session is keyed "<sid>@<gen>", which neither the exact nor the "<id>::" arm of the lookup matched.
  it("a verified seat's inbox status resolves by its bare launch id, the token's sid", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-verified")
    parseResult<RegisterResult>(
      await harness.register("conn-verified", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-dev7",
      }),
    )
    for (const params of [
      { launch_id: "sid-dev7", id_token: "token-dev7" },
      { launch_id: "sid-dev7", persona: "@dev/7", id_token: "token-dev7" },
    ]) {
      expect(
        parseResult<{ session: string }>(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: `verified-inbox-${params.persona ?? "bare"}`,
              method: "cli_inbox_status_by_launch_v1",
              params,
            },
            "conn-status",
          ),
        ),
      ).toMatchObject({ session: "@dev/7" })
    }
  })

  /**
   * @failure 25074 row 166: a persona-suffixed by-launch read could choose a derived session beside the verified
   * <sid>@<gen> holder instead of the session certified by the token (3d-3, @cto 657011c8).
   * @level l1
   * @consumer cli_inbox_status_by_launch_v1's token-context session filter.
   */
  it("a persona-suffixed inbox address selects its verified session beside a derived peer", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-verified")
    const verified = parseResult<RegisterResult>(
      await harness.register("conn-verified", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-dev7",
      }),
    )
    harness.addPendingClient("conn-derived")
    const derived = parseResult<RegisterResult>(
      await harness.register("conn-derived", {
        name: "dev8-peer",
        pid: 4102,
        project: "/tmp/p",
        launchId: "sid-dev7::dev8-peer",
        launchParentPid: process.pid,
      }),
    )
    expect(derived.sessionId).not.toBe(verified.sessionId)
    expect(harness.db.prepare("SELECT name, launch_id FROM sessions ORDER BY name").all()).toEqual([
      { name: "@dev/7", launch_id: "sid-dev7@1" },
      { name: "dev8-peer", launch_id: "sid-dev7::dev8-peer" },
    ])

    expect(
      parseResult<{ session: string; launch_id: string }>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "mixed-inbox",
            method: "cli_inbox_status_by_launch_v1",
            params: { launch_id: "sid-dev7::%40dev%2F7", persona: "@dev/7", id_token: "token-dev7" },
          },
          "conn-status",
        ),
      ),
    ).toMatchObject({ session: "@dev/7", launch_id: "sid-dev7@1" })
  })

  /** @failure 25074: a raw daemon by-launch call can read a seat by guessing its launch id. */
  it("refuses a by-launch inbox read without a verified token or with another sid", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-verified")
    parseResult<RegisterResult>(
      await harness.register("conn-verified", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-dev7",
      }),
    )
    harness.addPendingClient("conn-other")
    parseResult<RegisterResult>(
      await harness.register("conn-other", {
        name: "@dev/8",
        pid: 4201,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-dev8",
      }),
    )

    const refusalCount = async () => {
      const result = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.health", {}))
      return (
        JSON.parse(result.content[0]!.text) as {
          identity: {
            tokenless_by_launch_refusals: { count: number; last_at: string | null; last_launch_id: string | null }
          }
        }
      ).identity.tokenless_by_launch_refusals
    }
    expect(await refusalCount()).toEqual({ count: 0, last_at: null, last_launch_id: null })

    for (const [label, params, reason] of [
      ["missing", { launch_id: "sid-dev7" }, "session-authority-missing"],
      ["wrong-persona", { launch_id: "sid-dev7::%40dev%2F8", id_token: "token-dev7" }, "identity-sid-mismatch"],
      ["wrong-sid", { launch_id: "sid-dev7", id_token: "token-dev8" }, "identity-sid-mismatch"],
    ] as const) {
      const refusal = parseError(
        await harness.dispatcher.handleRequest(
          { jsonrpc: "2.0", id: label, method: "cli_inbox_status_by_launch_v1", params },
          "conn-status",
        ),
      )
      expect(refusal.message, label).toContain(label === "missing" ? "HAB_ID_TOKEN" : "sid")
      expect(refusal.data, label).toMatchObject({ reason })
      expect(JSON.stringify(refusal)).not.toContain("token-dev8")
    }
    expect(await refusalCount()).toMatchObject({ count: 1, last_launch_id: "sid-dev7" })
    expect(Date.parse((await refusalCount()).last_at ?? "")).not.toBeNaN()

    parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "untrusted-launch-id",
          method: "cli_inbox_status_by_launch_v1",
          params: { launch_id: "token-leaky" },
        },
        "conn-status",
      ),
    )
    expect(await refusalCount()).toMatchObject({ count: 2, last_launch_id: null })
    expect(JSON.stringify(await refusalCount())).not.toContain("token-leaky")
    const members = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.members", {}))
    const rows = (JSON.parse(members.content[0]!.text) as { sessions: Array<Record<string, unknown>> }).sessions
    expect(rows.find((row) => row.name === "@dev/7")?.foreign_transport).toMatchObject({
      name: "@dev/8",
      // 29686 (@cto ruling 4 of 43f630c5): the record carries the refused transport's unit INSTANCE id in its one
      // spelling, `<sid>@<gen>` -- never the bare sid this row published before. The token proves sid-dev8 at gen 1.
      launch_id: "sid-dev8@1",
    })
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const leaked = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "leaky-verifier",
          method: "cli_inbox_status_by_launch_v1",
          params: { launch_id: "sid-dev7", id_token: "token-leaky" },
        },
        "conn-status",
      ),
    )
    expect(leaked.data).toMatchObject({ reason: "identity-verifier-fault" })
    expect(JSON.stringify(leaked)).not.toContain("token-leaky")
    expect(JSON.stringify(errors.mock.calls)).not.toContain("token-leaky")
    errors.mockRestore()
    const journal = harness.db.prepare("SELECT content FROM messages").all() as Array<{ content: string }>
    expect(JSON.stringify(journal)).not.toContain("token-dev8")
    expect(JSON.stringify(journal)).not.toContain("token-leaky")
  })

  it("has no by-name turn receipt reader", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const result = await harness.request("cli_turn_start_receipt", { session: "@dev/7", id_token: "token-watch" })
    expect(parseError(result).code).toBe(-32601)
  })

  it("a token naming another actor, a contradicted token and a verifier fault each refuse register", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const refused = async (connId: string, idToken: string) => {
      harness.addPendingClient(connId)
      return parseError(await harness.register(connId, { name: "@dev/7", pid: 4201, project: "/tmp/p", idToken }))
    }

    expect(await refused("conn-mismatch", "token-dev8")).toMatchObject({
      code: -32003,
      message: "register refused: this transport claims @dev/7, but its identity token names @dev/8",
      data: { kind: "identity-name-mismatch" },
    })
    expect(await refused("conn-dead", "token-dead")).toMatchObject({
      code: -32003,
      message: expect.stringContaining("is contradicted: instance-is-live"),
      data: { kind: "identity-contradicted" },
    })
    // A throwing verifier is a fault, never "unreadable": serving the seat as claimed would hide a broken verifier.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(await refused("conn-fault", "token-fault")).toMatchObject({
      code: -32003,
      message: expect.stringContaining(
        "the identity verifier failed on the token @dev/7 presented: signing key unreadable",
      ),
      data: { kind: "identity-verifier-fault", verifier: "/stub/identity-verifier.ts" },
    })
    expect(String(errors.mock.calls.flat())).toContain("identity verifier /stub/identity-verifier.ts failed")
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@dev/7'").get()).toEqual({ n: 0 })
  })

  // @failure With no record of the LAST register refusal held per session, a refused seat reads on `tribe.members`
  // exactly like one whose transport merely dropped, and the reader cannot tell "the server said no" from "the bridge
  // fell down" (29686). The write, the wire effect and the two clears live in the registry's own store, so this drives
  // them through the PRODUCTION register path rather than by writing that store directly: a refusal for a seat with no
  // durable row is not recorded at all (recordRegisterRefusal returns silently with no target row), which is why the
  // seat registers once and then loses its transport — the exact state a refused reconnector leaves behind.
  it("29686 records a register refusal in the registry's own store and drops it through the production clearers", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-seat")
    parseResult<RegisterResult>(
      await harness.register("conn-seat", {
        name: "@dev/7",
        pid: 4101,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-dev7",
      }),
    )
    // The record is keyed by the durable ROW's `id` -- the key `newestDurableRowId` resolves and the one
    // `markTransportConnected`/`forgetTransportSessions` clear -- NOT by `sessions.identity_sid`, which is the
    // launch-side spelling ("sid-dev7") that the token proves. Two different id spaces, so the test reads the real key.
    const sessionId = (
      harness.db.prepare("SELECT id FROM sessions WHERE name = '@dev/7' ORDER BY updated_at DESC").get() as {
        id: string
      }
    ).id
    harness.dropClient("conn-seat")
    expect(harness.registry.getRegisterRefusal(sessionId), "no refusal before one is made").toBeUndefined()

    const refuseMismatch = async (connId: string) => {
      harness.addPendingClient(connId)
      return parseError(
        await harness.register(connId, { name: "@dev/7", pid: 4201, project: "/tmp/p", idToken: "token-dev8" }),
      )
    }

    expect(await refuseMismatch("conn-mismatch")).toMatchObject({
      code: -32003,
      data: { kind: "identity-name-mismatch" },
    })
    // The refusal is IN the store, keyed by the refused seat's durable row. Its `launch_id` is NULL BY NAME (@cto B1 of
    // the combined REVISE): the sid and gen a name-mismatch verdict carries belong to the seat its TOKEN names, while
    // this record lands on the PRESENTED seat's row, so publishing them would name another seat's instance as this
    // one's — and no kind reaching that arm carries either value at all. This stub's `suppliesGen: false` is not the
    // reason: before the ruling the arm read a pair no verdict in it carries, so it recorded null for the wrong reason.
    expect(harness.registry.getRegisterRefusal(sessionId)).toMatchObject({
      kind: "identity-name-mismatch",
      claimed: "@dev/8",
      launch_id: null,
      pid: 4201,
    })

    const roster = async () => {
      const members = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.members", {}))
      const payload = JSON.parse(members.content[0]!.text) as {
        sessions: Array<Record<string, unknown>>
        membership_discrepancy?: { missing?: Array<Record<string, unknown>> }
      }
      return [...payload.sessions, ...(payload.membership_discrepancy?.missing ?? [])].find(
        (row) => row.name === "@dev/7",
      )
    }
    // ... and the wire reads it from that same store, so the store is the source and not a second copy.
    expect((await roster())?.last_refusal).toMatchObject({ kind: "identity-name-mismatch" })

    // Clearer 1: a real transport connecting to the seat's row clears the record in place.
    harness.registry.markTransportConnected(sessionId)
    expect(harness.registry.getRegisterRefusal(sessionId), "cleared by markTransportConnected").toBeUndefined()
    expect((await roster())?.last_refusal ?? null).toBeNull()

    // Clearer 2: the reaper dropping a session whose durable row is gone.
    expect(await refuseMismatch("conn-mismatch-2")).toMatchObject({ data: { kind: "identity-name-mismatch" } })
    expect(harness.registry.getRegisterRefusal(sessionId)).toBeDefined()
    harness.registry.forgetTransportSessions([sessionId])
    expect(harness.registry.getRegisterRefusal(sessionId), "cleared by forgetTransportSessions").toBeUndefined()
    expect((await roster())?.last_refusal ?? null).toBeNull()
  })

  // 29686 slice 2, required item 1 (@cto cdeab187): the record must name what the register could PROVE. Each row here
  // fails on revert of the site it pins -- the four sites the earlier slice left without one.
  it("29686 records a verifier fault with NO launch id, never the launch id the register presented", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const sessionId = await registeredSeat(harness, "conn-fault-seat", "token-dev7")
    harness.dropClient("conn-fault-seat")
    harness.addPendingClient("conn-fault")
    // The fault path is LOUD by design and the harness globals refuse stray console output, so this row captures the
    // error channel it provokes (the sibling row above does the same) and asserts the fault was named.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(
      parseError(
        await harness.register("conn-fault", {
          name: "@dev/7",
          pid: 4201,
          project: "/tmp/p",
          launchParentPid: process.pid,
          launchId: "sid-dev7@1",
          idToken: "token-fault",
        }),
      ),
    ).toMatchObject({ code: -32003, data: { kind: "identity-verifier-fault" } })
    // The verifier faulted BEFORE it named a sid and a gen, so this register proves no instance at all: the record
    // carries NO launch rather than the client-sent string, which is exactly what `launch_id: null` says here.
    expect(harness.registry.getRegisterRefusal(sessionId)).toMatchObject({
      kind: "identity-verifier-fault",
      launch_id: null,
      pid: 4201,
    })
    expect(String(errors.mock.calls.flat())).toContain("signing key unreadable")
  })

  // 29686 (@cto B1 of c81bc71d): the identity-precedence arm records the ONE producer's answer, never
  // `launchIdentity.id`. A CLAIMED claimant — no token at all — presents a BARE sid as its launch id while a
  // VERIFIED holder owns the name, and no verdict proved a sid or a gen for the claimant, so the record holds NULL.
  // It must not echo the bare sid the transport presented: no instance id ever equals one (@cto ruling 4 of
  // 43f630c5). This row fails on revert, where `launchIdentity?.id` records "sid-peer".
  it("29686 records NO launch for a claimed claimant refused on identity precedence, never its bare sid", async () => {
    const harness = createDispatcherHarness({
      identityVerifier: siteVerifier({
        "token-peer": { result: "verified", actor: "peer-x", sid: "sid-peer", gen: 1 },
      }),
    })
    cleanup = harness.dispose
    harness.addPendingClient("conn-peer-holder")
    parseResult<RegisterResult>(
      await harness.register("conn-peer-holder", {
        name: "peer-x",
        pid: 4101,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-peer",
      }),
    )
    const holderRow = harness.db
      .prepare("SELECT id FROM sessions WHERE name = 'peer-x' ORDER BY updated_at DESC")
      .get() as { id: string }
    harness.addPendingClient("conn-peer-claimant")
    expect(
      parseError(
        await harness.register("conn-peer-claimant", {
          name: "peer-x",
          pid: 4199,
          project: "/tmp/p",
          launchParentPid: process.pid,
          launchId: "sid-peer",
          takeover: true,
        }),
      ),
    ).toMatchObject({
      code: -32003,
      data: { kind: "foreign-identity-transport", reason: "identity-precedence" },
    })
    expect(harness.registry.getRegisterRefusal(holderRow.id)).toMatchObject({
      kind: "foreign-identity-transport",
      launch_id: null,
    })
  })

  it("29686 records the instance the token PROVED, and keeps the presented launch id only in the refusal's data", async () => {
    const harness = createDispatcherHarness({ identityVerifier: genVerifier })
    cleanup = harness.dispose
    const sessionId = await registeredSeat(harness, "conn-mismatch-seat", "token-dev7")
    harness.dropClient("conn-mismatch-seat")
    harness.addPendingClient("conn-mismatch")
    expect(
      parseError(
        await harness.register("conn-mismatch", {
          name: "@dev/7",
          pid: 4202,
          project: "/tmp/p",
          launchParentPid: process.pid,
          launchId: "sid-dev9@1",
          idToken: "token-dev7",
        }),
      ),
    ).toMatchObject({
      code: -32003,
      data: { kind: "identity-mismatch", launch_id: "sid-dev9@1", sid: "sid-dev7" },
    })
    // The refusal's own `data` names what the transport CLAIMED (`sid-dev9@1`); the record names what the token
    // PROVED, in the one spelling the rest of the wire uses: `sid-dev7@1`, an instance id no bare sid can equal.
    expect(harness.registry.getRegisterRefusal(sessionId)).toMatchObject({
      kind: "identity-mismatch",
      launch_id: "sid-dev7@1",
    })
  })

  // 29686 B6 of the combined REVISE (@cto 937c40b4): the two fixtures that stood here (a launch-authority register and
  // a persona-token register) are REMOVED. Trace 1 claimed a persona is reached from a bare request "through pid/cwd
  // adoption, launch adoption, or a persisted runtime rename"; "launch adoption" is not a route — adoption-by-prior-state
  // was removed from the resolver in 2026-05-14 (resolve-name.ts:311-345) — and the launch-authority site is reachable
  // only from state no production register builds (a pre-existing service row plus a presented class that is neither
  // "service" nor "agent"). The two routes below are the ones the code actually runs.
  it("29686 refuses a persona an UNNAMED register reaches through claudeSessionName, recording no instance it never proved", async () => {
    const harness = createDispatcherHarness({
      identityVerifier: siteVerifier({
        "token-dev7": { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 },
      }),
    })
    cleanup = harness.dispose
    // A durable row for the persona has to exist first: the refusal keys on the PRESENTED name's newest row
    // (with-dispatcher.ts:1441-1448), and a refusal carrying no row is not recorded at all.
    harness.addPendingClient("conn-seat")
    parseResult<RegisterResult>(
      await harness.register("conn-seat", {
        name: "@dev/7",
        pid: 6501,
        project: "/tmp/p",
        launchId: "sid-dev7@1",
        launchParentPid: 6500,
        idToken: "token-dev7",
      }),
    )
    const sessionId = (
      harness.db.prepare("SELECT id FROM sessions WHERE name = '@dev/7' ORDER BY updated_at DESC").get() as {
        id: string
      }
    ).id
    harness.dropClient("conn-seat")

    harness.addPendingClient("conn-unnamed")
    // No `name` at all: the resolver's step 2 takes `claudeSessionName` VERBATIM (resolve-name.ts:335), so this request
    // is never a managed persona where the token is judged — its `claimed` is "(no name)" — and the EFFECTIVE name only
    // becomes a persona once resolveName has run (with-dispatcher.ts:2107-2115). The token is absent, so the register
    // proves no instance.
    expect(
      parseError(
        await harness.register("conn-unnamed", {
          claudeSessionName: "@dev/7",
          pid: 6502,
          project: "/tmp/p",
        }),
      ),
    ).toMatchObject({
      code: -32003,
      message: expect.stringContaining("@dev/7"),
      data: { kind: "identity-token-missing", claimed: "@dev/7", reason: "missing" },
    })
    // `launch_id: null` BY NAME (@cto B2 of the combined REVISE): nothing was proved here, and the pid is the one this
    // transport reported, never a default.
    expect(harness.registry.getRegisterRefusal(sessionId)).toMatchObject({
      kind: "identity-token-missing",
      claimed: "@dev/7",
      reason: "missing",
      launch_id: null,
      pid: 6502,
    })
  })

  // 29686 B6 (@cto 937c40b4), trace 1's second half: for an UNVERIFIED register the persisted-rename route is not open
  // to a persona either. The guard at with-dispatcher.ts:2075-2083 skips the rename and says so, so the seat keeps the
  // frozen spawn-time name it registered with and the persona is never reached.
  it("keeps the verified row and its persisted persona rename when the reconnect has no proof", async () => {
    const harness = createDispatcherHarness({
      identityVerifier: siteVerifier({
        "token-dev7": { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 },
        "token-standalone": { result: "verified", actor: "standalone", sid: "sid-dev7", gen: 1 },
      }),
    })
    cleanup = harness.dispose
    const ownerPid = 6601
    harness.addPendingClient("conn-standalone")
    expect(
      parseResult<RegisterResult>(
        await harness.register("conn-standalone", {
          name: "standalone",
          pid: ownerPid,
          project: "/tmp/p",
          launchId: "sid-dev7@1",
          launchParentPid: ownerPid,
          idToken: "token-standalone",
        }),
      ).name,
    ).toBe("standalone")
    // A stored persona label on this launch's row. No runtime call can write it any more: tribe.rename refuses a
    // persona while `sessions.identity_sid` is null, and a verified session may rename only to the name its token
    // proves (wire-rename-refuse). The label stands for one written before those rules.
    const launch = harness.db
      .prepare("SELECT launch_id, launch_parent_pid FROM sessions WHERE name = 'standalone'")
      .get() as { launch_id: string; launch_parent_pid: number }
    harness.db
      .prepare("UPDATE sessions SET name = '@dev/7' WHERE launch_id = ? AND launch_parent_pid = ?")
      .run(launch.launch_id, launch.launch_parent_pid)
    harness.dropClient("conn-standalone")

    harness.addPendingClient("conn-standalone-2")
    const refusal = parseError(
      await harness.register("conn-standalone-2", {
        name: "standalone",
        pid: 6602,
        project: "/tmp/p",
        launchId: "sid-dev7@1",
        launchParentPid: ownerPid,
      }),
    )
    expect(refusal.code).toBe(-32003)
    expect(identitySid(harness, "@dev/7")).toBe("sid-dev7")
  })

  // wire-rename-refuse (operator card wire-rename-refuse-1113, @cto 71cf50a5). Live fault 2026-11-13 08:00: the verified
  // seat @dev/luna5 sent tribe.join name "dev/luna5", the daemon accepted it, and sends to @dev/luna5 read offline for
  // 25 minutes. A verified session may join or rename only to the name its token proves; token-less sessions keep
  // free rename.
  describe("a verified session may not join or rename to another name (wire-rename-refuse)", () => {
    const lunaVerifier = () =>
      siteVerifier({
        "token-luna5": { result: "verified", actor: "@dev/luna5", sid: "sid-luna5", gen: 1 },
        "token-peer": { result: "verified", actor: "@dev/peer", sid: "sid-peer", gen: 1 },
      })
    const registerLuna = async (harness: ReturnType<typeof createDispatcherHarness>, connId: string, pid: number) => {
      harness.addPendingClient(connId)
      return parseResult<RegisterResult>(
        await harness.register(connId, {
          name: "@dev/luna5",
          pid,
          project: "/tmp/p",
          launchId: "sid-luna5@1",
          launchParentPid: 7100,
          idToken: "token-luna5",
        }),
      )
    }
    const toolText = <T>(line: string): T =>
      JSON.parse(parseResult<{ content: Array<{ text: string }> }>(line).content[0]!.text) as T
    const call = (
      harness: ReturnType<typeof createDispatcherHarness>,
      connId: string,
      method: string,
      params: Record<string, unknown>,
    ) => harness.dispatcher.handleRequest({ jsonrpc: "2.0", id: `${method}-${connId}`, method, params }, connId)
    const memberState = (harness: ReturnType<typeof createDispatcherHarness>) => ({
      rows: harness.db
        .prepare(
          `SELECT id, name, identity_sid, launch_id, launch_parent_pid, last_delivered_seq, last_inbox_pull_seq
           FROM sessions ORDER BY id`,
        )
        .all(),
      balls: harness.db.prepare("SELECT request_id, recipient, sender FROM pending_request ORDER BY request_id").all(),
      messages: harness.db.prepare("SELECT count(*) AS n FROM messages").get(),
    })

    /**
     * @failure A verified session's bare join or rename to a name other than its verified persona is accepted, so the
     *          seat stops answering to its persona and sends to it read offline.
     * @level l1
     * @consumer wire-rename-refuse: @cto 71cf50a5 conditions 1 and 2.
     */
    it.each([
      { method: "tribe.join", params: { name: "dev/other" }, claimed: "dev/other" },
      { method: "tribe.rename", params: { new_name: "@dev/other" }, claimed: "@dev/other" },
    ])(
      "refuses $method to a name the token does not prove, naming both names and the retry, and changes nothing",
      async ({ method, params, claimed }) => {
        const harness = createDispatcherHarness({ identityVerifier: lunaVerifier() })
        cleanup = harness.dispose
        await registerLuna(harness, "conn-luna", 7101)
        harness.addPendingClient("conn-peer")
        parseResult<RegisterResult>(
          await harness.register("conn-peer", {
            name: "@dev/peer",
            pid: 7201,
            project: "/tmp/p",
            launchId: "sid-peer@1",
            launchParentPid: 7200,
            idToken: "token-peer",
          }),
        )
        toolText(
          await call(harness, "conn-peer", "tribe.send", {
            to: "@dev/luna5",
            message: "open ball",
            type: "request",
          }),
        )
        const before = memberState(harness)
        expect(before.balls).toEqual([expect.objectContaining({ recipient: "@dev/luna5", sender: "@dev/peer" })])

        const refusal = parseError(await call(harness, "conn-luna", method, params))
        expect(refusal.code).toBe(-32003)
        expect(refusal.message).toContain(`requested "${claimed}"`)
        expect(refusal.message).toContain('verified "@dev/luna5"')
        expect(refusal.message).toContain("join as @dev/luna5 or omit the name")
        // @cto 5d2291ef item 4: the refusal names the two names this verified persona may hold.
        expect(refusal.message).toContain('allowed "@dev/luna5" or "@dev/luna5/prev"')
        expect(refusal.data).toMatchObject({
          kind: "identity-name-mismatch",
          claimed,
          actor: "@dev/luna5",
          allowed: ["@dev/luna5", "@dev/luna5/prev"],
        })

        expect(memberState(harness)).toEqual(before)
        expect(await membersAuthority(harness)).toMatchObject({ "@dev/luna5": "verified" })
        expect(
          parseResult<CliStatusResult>(await harness.cliStatus())
            .sessions.map((s) => s.name)
            .sort(),
        ).toEqual(["@dev/luna5", "@dev/peer"])
      },
    )

    /**
     * @failure A verified seat that types its own name without the sigil (`dev/luna5`) is refused, or (before the
     *          refusal) joined a second identity nobody addresses (30379); it must answer exactly as the sigiled call.
     * @level l1
     * @consumer tribe.join / tribe.rename typed by hand or by /up; @cto e820c238 (amends 71cf50a5 condition 2 for a
     *           missing `@` only): canonical name in every effective parameter, the answer and the stored row.
     */
    it.each([
      { method: "tribe.join", field: "name", bare: "dev/luna5" },
      { method: "tribe.rename", field: "new_name", bare: "dev/luna5" },
      { method: "tribe.rename", field: "new_name", bare: "dev/luna5/prev" },
    ])(
      "$method $bare answers and stores exactly what @$bare does: one identity, cursors and the open ball kept",
      async ({ method, field, bare }) => {
        const outcome = async (name: string) => {
          const harness = createDispatcherHarness({ identityVerifier: lunaVerifier() })
          cleanup = harness.dispose
          await registerLuna(harness, "conn-luna", 7101)
          harness.addPendingClient("conn-peer")
          parseResult<RegisterResult>(
            await harness.register("conn-peer", {
              name: "@dev/peer",
              pid: 7201,
              project: "/tmp/p",
              launchId: "sid-peer@1",
              launchParentPid: 7200,
              idToken: "token-peer",
            }),
          )
          toolText(
            await call(harness, "conn-peer", "tribe.send", { to: "@dev/luna5", message: "open ball", type: "request" }),
          )
          const answer = toolText<Record<string, unknown>>(await call(harness, "conn-luna", method, { [field]: name }))
          // Session and ball ids are random per daemon; compare what the fleet sees (names, cursors, holders).
          const raw = memberState(harness) as {
            rows: Record<string, unknown>[]
            balls: Record<string, unknown>[]
            saved: unknown[]
            messages: unknown
          }
          const state = {
            ...raw,
            rows: raw.rows
              .map(({ id: _id, ...row }) => row)
              .sort((a, b) => String(a.name).localeCompare(String(b.name))),
            balls: raw.balls.map(({ request_id: _rid, ...ball }) => ball),
          }
          const names = parseResult<CliStatusResult>(await harness.cliStatus())
            .sessions.map((s) => s.name)
            .sort()
          cleanup = null
          await harness.dispose()
          return { answer, state, names }
        }

        const canonical = await outcome(`@${bare}`)
        const spelled = await outcome(bare)
        expect(canonical.answer).not.toHaveProperty("error")
        expect(spelled).toEqual(canonical)
        if (field === "name") expect(spelled.answer).toMatchObject({ joined: true, name: `@${bare}` })
        expect(spelled.names).toEqual([`@${bare}`, "@dev/peer"].sort())
        expect(spelled.state.balls).toEqual([expect.objectContaining({ recipient: "@dev/luna5", sender: "@dev/peer" })])
      },
    )

    /**
     * @failure The refusal also blocks a verified session re-joining under its own verified name.
     * @level l1
     * @consumer wire-rename-refuse: /up re-joins every session start with the launch name.
     */
    it("still accepts a verified join with the exact verified name", async () => {
      const harness = createDispatcherHarness({ identityVerifier: lunaVerifier() })
      cleanup = harness.dispose
      await registerLuna(harness, "conn-luna", 7101)
      expect(
        toolText<{ joined: boolean; name: string }>(
          await call(harness, "conn-luna", "tribe.join", { name: "@dev/luna5" }),
        ),
      ).toMatchObject({ joined: true, name: "@dev/luna5" })
      expect(
        toolText<{ name?: string; error?: string }>(
          await call(harness, "conn-luna", "tribe.rename", { new_name: "@dev/luna5" }),
        ),
      ).not.toHaveProperty("error")
      expect(await membersAuthority(harness)).toMatchObject({ "@dev/luna5": "verified" })
    })

    /**
     * @failure The refusal blocks a verified session's nameless re-join, the second retry the refusal names.
     * @level l1
     * @consumer wire-rename-refuse: @cto 71cf50a5 condition 2 ("or omit the name").
     */
    it("still accepts a verified join that omits the name", async () => {
      const harness = createDispatcherHarness({ identityVerifier: lunaVerifier() })
      cleanup = harness.dispose
      await registerLuna(harness, "conn-luna", 7101)
      expect(
        toolText<{ joined: boolean; name: string }>(await call(harness, "conn-luna", "tribe.join", {})),
      ).toMatchObject({ joined: true, name: "@dev/luna5" })
      expect(await membersAuthority(harness)).toMatchObject({ "@dev/luna5": "verified" })
    })

    /**
     * @failure The verified-name rule leaks onto token-less ad hoc sessions and takes away their free rename.
     * @level l1
     * @consumer wire-rename-refuse: @cto 71cf50a5 condition 4.
     */
    it("leaves a token-less session free to rename and re-join under bare names", async () => {
      const harness = createDispatcherHarness({ identityVerifier: lunaVerifier() })
      cleanup = harness.dispose
      harness.addPendingClient("conn-adhoc")
      parseResult<RegisterResult>(
        await harness.register("conn-adhoc", { name: "standalone", pid: 7301, project: "/tmp/p" }),
      )
      expect(
        toolText<{ renamed: boolean; new_name: string }>(
          await call(harness, "conn-adhoc", "tribe.rename", { new_name: "dev/luna5" }),
        ),
      ).toMatchObject({ renamed: true, new_name: "dev/luna5" })
      expect(
        toolText<{ joined: boolean; name: string }>(
          await call(harness, "conn-adhoc", "tribe.join", { name: "probe-two" }),
        ),
      ).toMatchObject({ joined: true, name: "probe-two" })
      expect(await membersAuthority(harness)).toMatchObject({ "probe-two": "claimed" })
    })

    /**
     * @failure A verified session's reconnect re-applies a saved runtime rename that differs from its verified name,
     *          so the fault returns at the next reconnect even with the join/rename refusal in place.
     * @level l1
     * @consumer wire-rename-refuse: @cto 71cf50a5 condition 3 (skip with a warn naming both); #43635: the row takes the
     *           verified name, so no later reconnect reads the stale label.
     */
    it("skips a stored label that differs from the verified name on a verified register, and the row takes the verified name", async () => {
      const harness = createDispatcherHarness({ identityVerifier: lunaVerifier() })
      cleanup = harness.dispose
      await registerLuna(harness, "conn-luna", 7101)
      const launch = harness.db
        .prepare("SELECT launch_id, launch_parent_pid FROM sessions WHERE name = '@dev/luna5'")
        .get() as { launch_id: string; launch_parent_pid: number }
      // The stale label the live fault left behind: written by the accepted "dev/luna5" join before this rule existed.
      harness.db
        .prepare("UPDATE sessions SET name = 'dev/luna5' WHERE launch_id = ? AND launch_parent_pid = ?")
        .run(launch.launch_id, launch.launch_parent_pid)
      harness.dropClient("conn-luna")

      const warnings: string[] = []
      const previousLevel = getLogLevel()
      const output = vi.spyOn(console, "warn").mockImplementation(() => {})
      setLogLevel("warn")
      const unsubscribe = addWriter((_formatted, level, _namespace, event) => {
        if (level === "warn" && "message" in event) warnings.push(event.message)
      })
      try {
        const reconnected = await registerLuna(harness, "conn-luna-2", 7102)
        expect(reconnected.name).toBe("@dev/luna5")
      } finally {
        unsubscribe()
        setLogLevel(previousLevel)
        output.mockRestore()
      }
      const line = warnings.find((message) => message.includes("saved rename"))
      expect(line).toBeDefined()
      expect(line).toContain('"dev/luna5"')
      expect(line).toContain('"@dev/luna5"')
      expect(line).toContain("the row takes that name")
      expect(
        harness.db
          .prepare("SELECT name FROM sessions WHERE launch_id = ? AND launch_parent_pid = ?")
          .all(launch.launch_id, launch.launch_parent_pid),
      ).toEqual([{ name: "@dev/luna5" }])
      expect(await membersAuthority(harness)).toMatchObject({ "@dev/luna5": "verified" })
    })

    // @cto 5d2291ef: the role successor handoff (pm/@sop/artifacts/work.md § Role Handoffs) is the one managed flow
    // that renames verified sessions. Exactly two transitions are exempt, structurally: verified <base>/next may hold
    // <base>/next or <base>; verified <base> may hold <base> or <base>/prev. Nothing else, no chain.
    const handoffVerifier = () =>
      siteVerifier({
        "token-chief": { result: "verified", actor: "@chief", sid: "sid-chief", gen: 1 },
        "token-chief-next": { result: "verified", actor: "@chief/next", sid: "sid-chief-next", gen: 1 },
        // A second verified actor under the successor's sid. Production signs one token per launch, so this pairing
        // exists only in tests; it drives the one outside-the-pair test below.
        "token-oneshot": { result: "verified", actor: "oneshot-seat", sid: "sid-chief-next", gen: 1 },
      })
    const registerHandoffSeat = async (
      harness: ReturnType<typeof createDispatcherHarness>,
      connId: string,
      seat: "@chief" | "@chief/next",
      pid: number,
    ) => {
      harness.addPendingClient(connId)
      const key = seat === "@chief" ? "chief" : "chief-next"
      return parseResult<RegisterResult>(
        await harness.register(connId, {
          name: seat,
          pid,
          project: "/tmp/p",
          launchId: `sid-${key}@1`,
          launchParentPid: seat === "@chief" ? 7500 : 7600,
          idToken: `token-${key}`,
        }),
      )
    }

    /**
     * @failure The verified-name refusal blocks the role successor handoff: the predecessor cannot step aside to
     *          <base>/prev, or the successor cannot claim <base>.
     * @level l1
     * @consumer wire-rename-refuse: @cto 5d2291ef items 1, 2 and 5 (both exempt renames pass).
     */
    it("lets a verified predecessor take <base>/prev and then a verified successor claim <base>", async () => {
      const harness = createDispatcherHarness({ identityVerifier: handoffVerifier() })
      cleanup = harness.dispose
      await registerHandoffSeat(harness, "conn-chief", "@chief", 7501)
      await registerHandoffSeat(harness, "conn-next", "@chief/next", 7601)
      expect(
        toolText<{ renamed: boolean; new_name: string }>(
          await call(harness, "conn-chief", "tribe.rename", { new_name: "@chief/prev" }),
        ),
      ).toMatchObject({ renamed: true, new_name: "@chief/prev" })
      expect(
        toolText<{ renamed: boolean; new_name: string }>(
          await call(harness, "conn-next", "tribe.rename", { new_name: "@chief" }),
        ),
      ).toMatchObject({ renamed: true, new_name: "@chief" })
      expect(await membersAuthority(harness)).toMatchObject({ "@chief": "verified", "@chief/prev": "verified" })
    })

    /**
     * @failure The exemption is read as a family rule: a successor reaches <base>/prev, or a base reaches <base>/next.
     * @level l1
     * @consumer wire-rename-refuse: @cto 5d2291ef items 1, 2, 4 and 5 (no chain; refusal names the allowed pair).
     */
    it.each([
      { seat: "@chief/next" as const, target: "@chief/prev", allowed: ["@chief/next", "@chief"] },
      { seat: "@chief" as const, target: "@chief/next", allowed: ["@chief", "@chief/prev"] },
    ])("refuses verified $seat renaming to $target and names its allowed pair", async ({ seat, target, allowed }) => {
      const harness = createDispatcherHarness({ identityVerifier: handoffVerifier() })
      cleanup = harness.dispose
      await registerHandoffSeat(harness, "conn-seat", seat, 7701)
      const refusal = parseError(await call(harness, "conn-seat", "tribe.rename", { new_name: target }))
      expect(refusal.code).toBe(-32003)
      expect(refusal.message).toContain(`requested "${target}"`)
      expect(refusal.message).toContain(`verified "${seat}"`)
      expect(refusal.message).toContain(`allowed "${allowed[0]}" or "${allowed[1]}"`)
      expect(refusal.data).toMatchObject({ kind: "identity-name-mismatch", claimed: target, actor: seat, allowed })
      expect(await membersAuthority(harness)).toMatchObject({ [seat]: "verified" })
    })

    /**
     * @failure The exemption bypasses the name-taken rule, so a successor displaces a predecessor still holding <base>.
     * @level l1
     * @consumer wire-rename-refuse: @cto 5d2291ef item 1 (name-taken rule unchanged).
     */
    it("keeps the name-taken rule: a successor cannot claim <base> while the predecessor holds it", async () => {
      const harness = createDispatcherHarness({ identityVerifier: handoffVerifier() })
      cleanup = harness.dispose
      await registerHandoffSeat(harness, "conn-chief", "@chief", 7501)
      await registerHandoffSeat(harness, "conn-next", "@chief/next", 7601)
      expect(
        toolText<{ error?: string }>(await call(harness, "conn-next", "tribe.rename", { new_name: "@chief" })).error,
      ).toContain("already taken")
      expect(
        parseResult<CliStatusResult>(await harness.cliStatus())
          .sessions.map((s) => s.name)
          .sort(),
      ).toEqual(["@chief", "@chief/next"])
    })

    /**
     * @failure A successor that reconnects or compacts after its claim loses <base>: the saved-rename skip deletes the
     *          exempt row and the seat comes back as <base>/next.
     * @level l1
     * @consumer wire-rename-refuse: @cto 5d2291ef items 3 and 5 (successor rejoin after claim keeps <base>).
     */
    it("keeps <base> for a successor that reconnects after its claim, and a nameless join lands on it", async () => {
      const harness = createDispatcherHarness({ identityVerifier: handoffVerifier() })
      cleanup = harness.dispose
      await registerHandoffSeat(harness, "conn-next", "@chief/next", 7601)
      toolText(await call(harness, "conn-next", "tribe.rename", { new_name: "@chief" }))
      harness.dropClient("conn-next")

      const reconnected = await registerHandoffSeat(harness, "conn-next-2", "@chief/next", 7602)
      expect(reconnected.name).toBe("@chief")
      expect(harness.db.prepare("SELECT name FROM sessions WHERE launch_id = 'sid-chief-next@1'").all()).toEqual([
        { name: "@chief" },
      ])
      expect(
        toolText<{ joined: boolean; name: string }>(await call(harness, "conn-next-2", "tribe.join", {})),
      ).toMatchObject({ joined: true, name: "@chief" })
      expect(await membersAuthority(harness)).toMatchObject({ "@chief": "verified" })
    })

    /**
     * @failure A connection whose verified name is outside the pair takes a launch's saved exempt name, by register or
     *          by asking for it.
     * @level l1
     * @consumer wire-rename-refuse: @cto a0988d73 item 2 (the one test kept after the fan-in path was removed).
     *
     * Two verified actors under one launch key exist only in test fixtures: hab signs one token per launch
     * (ag/packages/hab-identity/src/index.ts:2), and a token-keyed register's launch key is the token's <sid>@<gen>.
     * Under the plain item-3 rule such a connection never takes the saved name: it registers under its own verified name
     * and its direct join is refused. Since #43635 the label lives on the successor's own row, which this register does
     * not adopt while the successor is connected, so the successor keeps <base>.
     */
    it("refuses an outside-the-pair connection the launch's saved name; the successor's row keeps it", async () => {
      const harness = createDispatcherHarness({ identityVerifier: handoffVerifier() })
      cleanup = harness.dispose
      await registerHandoffSeat(harness, "conn-next", "@chief/next", 7601)
      toolText(await call(harness, "conn-next", "tribe.rename", { new_name: "@chief" }))
      harness.addPendingClient("conn-other")
      const other = parseResult<RegisterResult>(
        await harness.register("conn-other", {
          name: "oneshot-seat",
          pid: 7801,
          project: "/tmp/p",
          launchId: "sid-chief-next@1",
          launchParentPid: 7600,
          idToken: "token-oneshot",
        }),
      )
      expect(other.name).toBe("oneshot-seat")
      expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@chief'").get()).toEqual({ n: 1 })
      const refusal = parseError(await call(harness, "conn-other", "tribe.join", { name: "@chief" }))
      expect(refusal.code).toBe(-32003)
      expect(refusal.message).toContain('requested "@chief", verified "oneshot-seat"')
      expect(refusal.message).toContain('allowed "oneshot-seat" or "oneshot-seat/prev"')
      expect(
        parseResult<CliStatusResult>(await harness.cliStatus())
          .sessions.map((s) => s.name)
          .sort(),
      ).toEqual(["@chief", "oneshot-seat"])
    })
  })

  it("reports and pages a post-boot verifier fault, then clears on repair without exposing the token", async () => {
    const token = "secret-token-must-stay-private"
    let broken = true
    const harness = createDispatcherHarness({
      identityVerifier: {
        path: "/stub/identity-verifier.ts",
        suppliesGen: true,
        verify: async (presented) => {
          if (presented === TOKEN_WITH_UNREADABLE_SIGNATURE) {
            return { result: "unreadable", reason: "signature key unavailable" }
          }
          if (broken) throw new Error(`signing key unreadable for ${token}`)
          return { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 }
        },
      },
    })
    cleanup = harness.dispose
    const health = async () => {
      const result = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.health", {}))
      return JSON.parse(result.content[0]!.text) as { issues: string[] }
    }
    expect((await health()).issues).not.toContainEqual(expect.stringContaining("identity verifier"))

    const observations: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
      return true
    })
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    harness.addPendingClient("conn-key-broken")
    const refusal = parseError(
      await harness.register("conn-key-broken", {
        name: "@dev/7",
        pid: 4201,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: token,
      }),
    )
    expect(refusal.data).toMatchObject({ kind: "identity-verifier-fault" })
    const degraded = await health()
    expect(degraded.issues).toContainEqual(expect.stringContaining("signing key unreadable"))
    expect(degraded.issues).toContainEqual(expect.stringContaining("/stub/identity-verifier.ts"))
    expect(observations).toEqual([
      expect.objectContaining({
        emitter: "wire",
        subject: "identity-verifier",
        condition: "fault",
        state: "firing",
        owner: "@chief",
        summary: expect.stringContaining("signing key unreadable"),
      }),
    ])
    expect(
      harness.db.prepare("SELECT count(*) AS n FROM pending_request WHERE request_kind = 'incident'").get(),
    ).toEqual({ n: 0 })
    expect(JSON.stringify({ refusal, degraded, observations, errors: errors.mock.calls })).not.toContain(token)

    // Parsing a malformed caller token does not prove the key is repaired.
    harness.addPendingClient("conn-malformed")
    parseError(
      await harness.register("conn-malformed", {
        name: "@dev/8",
        pid: 4203,
        project: "/tmp/p",
        idToken: TOKEN_WITH_UNREADABLE_SIGNATURE,
      }),
    )
    expect((await health()).issues).toContainEqual(expect.stringContaining("signing key unreadable"))

    broken = false
    harness.addPendingClient("conn-key-repaired")
    parseResult<RegisterResult>(
      await harness.register("conn-key-repaired", {
        name: "@dev/7",
        pid: 4202,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: token,
      }),
    )
    expect((await health()).issues).not.toContainEqual(expect.stringContaining("identity verifier"))
    expect(
      harness.db.prepare("SELECT count(*) AS n FROM pending_request WHERE request_kind = 'incident'").get(),
    ).toEqual({ n: 0 })
    expect(observations).toHaveLength(2)
    expect(observations[1]).toMatchObject({
      emitter: "wire",
      subject: "identity-verifier",
      condition: "fault",
      state: "resolved",
      owner: "@chief",
      summary: expect.stringContaining("repaired"),
    })
    expect(JSON.stringify(observations[1])).not.toContain(token)
  })

  it("after a daemon restart, the first verified register emits one identity-verifier resolved observation and suppresses repeats", async () => {
    const observations: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
      return true
    })
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const before = createDispatcherHarness({
      identityVerifier: {
        path: "/stub/identity-verifier.ts",
        suppliesGen: true,
        verify: async () => {
          throw new Error("signing key unreadable")
        },
      },
    })
    try {
      before.addPendingClient("conn-before-fault")
      parseError(
        await before.register("conn-before-fault", {
          name: "@dev/7",
          pid: 4201,
          project: "/tmp/p",
          launchParentPid: process.pid,
          idToken: "tok-before",
        }),
      )
    } finally {
      before.dispose()
    }
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({
      emitter: "wire",
      subject: "identity-verifier",
      condition: "fault",
      state: "firing",
      owner: "@chief",
    })

    // Fresh daemon after restart sees healthy verification: emits absent -> resolved once, then suppresses repeats.
    const after = createDispatcherHarness({
      identityVerifier: {
        path: "/stub/identity-verifier.ts",
        suppliesGen: true,
        verify: async () => ({ result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 }),
      },
    })
    cleanup = after.dispose
    after.addPendingClient("conn-after-1")
    parseResult<RegisterResult>(
      await after.register("conn-after-1", {
        name: "@dev/7",
        pid: 4202,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "tok-after-1",
      }),
    )
    after.addPendingClient("conn-after-2")
    parseResult<RegisterResult>(
      await after.register("conn-after-2", {
        name: "@dev/7",
        pid: 4203,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "tok-after-2",
        takeover: true,
      }),
    )
    expect(observations).toHaveLength(2)
    expect(observations[1]).toMatchObject({
      emitter: "wire",
      subject: "identity-verifier",
      condition: "fault",
      state: "resolved",
      owner: "@chief",
    })
    errors.mockRestore()
  })

  /** @failure A probe that outlives the bounded wait pages @chief as a broken verifier (28927).
   * @level l2 @consumer Registering callers (dispatcher identity checks). */
  it("refuses an undecided verdict retryably and records no verifier fault or incident", async () => {
    const token = "secret-token-must-stay-private"
    let undecided = true
    const harness = createDispatcherHarness({
      identityVerifier: {
        path: "/stub/identity-verifier.ts",
        suppliesGen: true,
        verify: async () =>
          undecided
            ? { result: "undecided", reason: "no verdict within 250ms" }
            : { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 },
      },
    })
    cleanup = harness.dispose
    harness.addPendingClient("conn-undecided")
    const refusal = parseError(
      await harness.register("conn-undecided", {
        name: "@dev/7",
        pid: 4207,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: token,
      }),
    )
    expect(refusal.data).toMatchObject({ kind: "identity-undecided" })
    expect(
      harness.db.prepare("SELECT count(*) AS n FROM messages WHERE type = 'health:identity-verifier-fault'").get(),
    ).toEqual({ n: 0 })
    expect(
      harness.db.prepare("SELECT count(*) AS n FROM pending_request WHERE request_kind = 'incident'").get(),
    ).toEqual({ n: 0 })
    const result = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.health", {}))
    const health = JSON.parse(result.content[0]!.text) as { issues: string[] }
    expect(health.issues).not.toContainEqual(expect.stringContaining("identity verifier"))
    expect(JSON.stringify(refusal)).not.toContain(token)

    // A verified verdict after an undecided one clears nothing: no fault was ever recorded, so no
    // "repaired" page follows it.
    undecided = false
    harness.addPendingClient("conn-after-undecided")
    parseResult<RegisterResult>(
      await harness.register("conn-after-undecided", {
        name: "@dev/7",
        pid: 4208,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: token,
      }),
    )
    expect(
      harness.db.prepare("SELECT count(*) AS n FROM messages WHERE type = 'health:identity-verifier-fault'").get(),
    ).toEqual({ n: 0 })
  })

  /** @failure The one-shot consumer of an undecided verdict pages @chief as a broken verifier (28927).
   * @level l2 @consumer One-shot callers (session authority by identity token). */
  it.each(["unregistered", "pending", "registered"] as const)(
    "logs the actual one-shot caller context without changing its undecided refusal: %s",
    async (caller) => {
      const token = "secret-token-must-stay-private"
      const connId = "conn-cli_self_inbox_v1-probe"
      let undecided = caller !== "registered"
      const harness = createDispatcherHarness({
        identityVerifier: {
          path: "/stub/identity-verifier.ts",
          suppliesGen: true,
          verify: async () =>
            undecided
              ? { result: "undecided", reason: "no verdict within 250ms", diagnostic: { probeId: "one-shot-probe" } }
              : { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 },
        },
      })
      cleanup = harness.dispose
      let member: RegisterResult | undefined
      if (caller !== "unregistered") harness.addPendingClient(connId)
      if (caller === "registered") {
        member = parseResult<RegisterResult>(
          await harness.register(connId, {
            name: "@dev/7",
            pid: 4208,
            project: "/tmp/p",
            launchId: "sid-dev7@1",
            launchParentPid: process.pid,
            idToken: token,
          }),
        )
        undecided = true
      }
      const events: unknown[] = []
      const previousLevel = getLogLevel()
      const output = vi.spyOn(console, "error").mockImplementation(() => {})
      setLogLevel("info")
      const unsubscribe = addWriter((_formatted, _level, _namespace, event) => {
        if ("message" in event && event.message.startsWith("identity verdict undecided on a one-shot")) {
          events.push(event)
        }
      })
      try {
        const refusal = parseError(
          await harness.request("cli_self_inbox_v1", { authority: null, idToken: token, limit: 5, peek: true }),
        )
        // The one-shot boundary wraps every authority refusal as unauthenticated; the site kind rides as
        // its reason, exactly as identity-contradicted does.
        expect(refusal).toMatchObject({ code: -32003, data: { kind: "unauthenticated", reason: "identity-undecided" } })
        expect(
          harness.db.prepare("SELECT count(*) AS n FROM messages WHERE type = 'health:identity-verifier-fault'").get(),
        ).toEqual({ n: 0 })
        expect(
          harness.db.prepare("SELECT count(*) AS n FROM pending_request WHERE request_kind = 'incident'").get(),
        ).toEqual({ n: 0 })
        expect(events).toEqual([
          expect.objectContaining({
            props: {
              connection_id: connId,
              ...(member === undefined
                ? {}
                : {
                    member_id: member.sessionId,
                    name: "@dev/7",
                    role: "member",
                    pid: 4208,
                    launch_id: "sid-dev7@1",
                    launch_parent_pid: process.pid,
                  }),
              caller_identity: caller === "registered" ? "registered" : "unobserved",
              probe_id: "one-shot-probe",
            },
          }),
        ])
        expect(JSON.stringify({ refusal, events })).not.toContain(token)
      } finally {
        unsubscribe()
        setLogLevel(previousLevel)
        output.mockRestore()
      }
    },
  )

  it("does not seed verifier fault state from legacy pending_request rows on fresh boot", async () => {
    const issue = "identity verifier /stub/identity-verifier.ts failed: signing key unreadable"
    const harness = createDispatcherHarness(
      {
        identityVerifier: {
          path: "/stub/identity-verifier.ts",
          suppliesGen: true,
          verify: async () => ({ result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 }),
        },
      },
      (ctx) => {
        const sent = sendMessage(
          ctx,
          "@chief",
          issue,
          "health:identity-verifier-fault",
          undefined,
          undefined,
          "direct",
          {
            summary: issue,
          },
        )
        ctx.db
          .prepare(
            "INSERT INTO pending_request (request_id, recipient, sender, opened_at, expires_at, message_id, fanout, request_kind) VALUES (?, ?, ?, ?, NULL, ?, 'first', 'incident')",
          )
          .run("wire:identity-verifier:fault", "@chief", ctx.getName(), sent.ts, sent.id)
      },
    )
    cleanup = harness.dispose
    const readIssues = async () => {
      const result = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.health", {}))
      return (JSON.parse(result.content[0]!.text) as { issues: string[] }).issues
    }
    expect(await readIssues()).not.toContain(issue)
  })

  it("keeps an unreadable managed seat unidentified until its own verification succeeds", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const socket = harness.addPendingClient("retry")
    const seat = { name: "@dev/7", pid: 4301, project: "/tmp/p", launchParentPid: process.pid, launchId: "sid-dev7" }
    const refusal = parseError(await harness.register("retry", { ...seat, idToken: TOKEN_WITH_UNREADABLE_SIGNATURE }))
    expect(refusal).toMatchObject({ code: -32003, data: { kind: "identity-undecided" } })
    expect(refusal.message).toMatch(/unreadable.*retry/i)
    expect(socket.destroyedByDispatcher).toBe(false)
    expect(harness.registry.clients.get("retry")?.role).toBe("pending")
    expect(harness.db.prepare("SELECT id FROM sessions WHERE name = '@dev/7'").get()).toBeNull()
    parseResult<RegisterResult>(await harness.register("retry", { ...seat, idToken: "token-dev7" }))
    expect(await membersAuthority(harness)).toMatchObject({ "@dev/7": "verified" })
  })

  it("keeps an unverified bare name claimed and refuses a move to a managed name", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("bare")
    parseResult<RegisterResult>(
      await harness.register("bare", {
        name: "standalone",
        pid: 4302,
        project: "/tmp/p",
        idToken: TOKEN_WITH_UNREADABLE_SIGNATURE,
      }),
    )
    const refused = await harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "rename",
        method: "tribe.rename",
        params: { new_name: "@dev/7" },
      },
      "bare",
    )
    expect(parseError(refused).code).toBe(-32003)
    expect(await membersAuthority(harness)).toMatchObject({ standalone: "claimed" })
  })

  it("also retries unreadable proof when the resolved name is a managed seat", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("unnamed")
    const result = await harness.register("unnamed", {
      claudeSessionName: "@dev/7",
      pid: 4303,
      project: "/tmp/p",
      idToken: TOKEN_WITH_UNREADABLE_SIGNATURE,
    })
    expect(parseError(result)).toMatchObject({ code: -32003, data: { kind: "identity-undecided" } })
  })

  it("with no verifier configured a token verifies nothing: the session is served on its claimed name", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("conn-standalone")
    parseResult<RegisterResult>(
      await harness.register("conn-standalone", {
        name: "@dev/7",
        pid: 4302,
        project: "/tmp/p",
        idToken: "token-dev7",
      }),
    )
    expect(identitySid(harness, "@dev/7")).toBeNull()
    expect(await membersAuthority(harness)).toMatchObject({ "@dev/7": "claimed" })
  })

  it("a tokenless takeover of a live verified persona is refused before displacement", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const seatSocket = harness.addPendingClient("conn-seat")
    const seat = parseResult<RegisterResult>(
      await harness.register("conn-seat", {
        name: "@dev/7",
        pid: 4401,
        project: "/tmp/p",
        launchParentPid: 4400,
        idToken: "token-dev7",
      }),
    )
    harness.addPendingClient("conn-squatter")
    const refusal = parseError(
      await harness.register("conn-squatter", { name: "@dev/7", pid: 4402, project: "/tmp/p", takeover: true }),
    )

    expect(refusal).toMatchObject({
      code: -32003,
      message: expect.stringContaining("explicit persona @dev/7 has a missing HAB_ID_TOKEN"),
      data: { kind: "identity-token-missing" },
    })
    expect(seatSocket.destroyedByDispatcher).toBe(false)
    expect(harness.supersededEvents("@dev/7")).toEqual([])
    const status = parseResult<CliStatusResult>(await harness.cliStatus())
    expect(status.sessions.filter((session) => session.name === "@dev/7")).toEqual([
      expect.objectContaining({ pid: 4401 }),
    ])
    expect(identitySid(harness, "@dev/7")).toBe("sid-dev7")
    expect(seat.name).toBe("@dev/7")
  })

  it("a verified registration displaces a holder with an unreadable token, and the holder's journal says why", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const claimedSocket = harness.addPendingClient("conn-claimed")
    await seedLegacyClaim(harness, "conn-claimed", { name: "@dev/7", pid: 4501, project: "/tmp/p" })
    harness.addPendingClient("conn-verified")
    parseResult<RegisterResult>(
      await harness.register("conn-verified", {
        name: "@dev/7",
        pid: 4502,
        project: "/tmp/p",
        launchParentPid: 4500,
        idToken: "token-dev7",
      }),
    )

    expect(claimedSocket.destroyedByDispatcher).toBe(true)
    expect(harness.supersededEvents("@dev/7")).toEqual([
      expect.objectContaining({
        old_pid: 4501,
        new_pid: 4502,
        reason: "a verified identity displaced a claimed holder (25074)",
      }),
    ])
    expect(await membersAuthority(harness)).toMatchObject({ "@dev/7": "verified" })
  })
})

// 25074 3c-2a (@cto aa2918fd): a verified register that sends no launch id takes its launch identity from the token,
// `<sid>@<gen>`, so fan-in, the takeover fence and the launch-declared filter key on it unchanged. A verdict without
// gen cannot key such a session and refuses by name; a sender that still sends a launch id keeps that path.
describe("token-keyed launch identity (25074 3c-2a)", () => {
  const verdicts: Record<string, IdentityVerdict> = {
    "token-g3": { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 3 },
    "token-g4": { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 4 },
    "token-g2": { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 2 },
    "token-nogen": { result: "verified", actor: "@dev/7", sid: "sid-dev7" },
    "token-dead": { result: "contradicted", reason: "instance-is-live: @dev/7 is not live at generation 3" },
    [TOKEN_WITH_UNREADABLE_SIGNATURE]: { result: "unreadable", reason: "signature key unavailable" },
    "token-job": { result: "verified", actor: "state-checkout-sync", sid: "state-checkout-sync:1790263588867", gen: 0 },
  }
  const identityVerifier = {
    path: "/stub/identity-verifier.ts",
    suppliesGen: true,
    verify: async (token: string): Promise<IdentityVerdict> => {
      const verdict = verdicts[token]
      if (verdict === undefined) throw new Error(`stub has no verdict for ${token}`)
      return verdict
    },
  }
  // @failure Cheap health must report authority faults without scanning retained sessions or
  // mistaking an in-flight registration for a missing authority row (33946, CTO conditions 3–5).
  // @level l2 @consumer one-shot cli_status health reader; the real journey misses query cost and cached faults.
  it("projects cheap health from committed connected authority rows and the cached verifier fault", async () => {
    let verifierFault = false
    const harness = createDispatcherHarness({
      identityVerifier: {
        ...identityVerifier,
        verify: async (token: string): Promise<IdentityVerdict> => {
          if (verifierFault) throw new Error("signing key unreadable at /private/verifier-key")
          return identityVerifier.verify(token)
        },
      },
    })
    cleanup = harness.dispose
    harness.addPendingClient("retained-health-row")
    const retained = parseResult<RegisterResult>(
      await harness.register("retained-health-row", { name: "retained-health-row", pid: 0, project: "/tmp/p" }),
    )
    harness.dropClient("retained-health-row")
    harness.addPendingClient("connected-health-row")
    const registered = parseResult<RegisterResult>(
      await harness.register("connected-health-row", {
        name: "@dev/7",
        pid: process.pid,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-g3",
      }),
    )
    expect(harness.db.prepare("SELECT identity_sid FROM sessions WHERE id = ?").get(registered.sessionId)).toEqual({
      identity_sid: "sid-dev7",
    })
    expect(harness.db.prepare("SELECT id FROM sessions WHERE id = ?").get(retained.sessionId)).not.toBeNull()
    const authorityRead = vi.spyOn(harness.stmts.selectSessionAuthority, "get")
    const fullScan = vi.spyOn(harness.stmts.allSessions, "all").mockImplementation(() => {
      throw new Error("cheap health must not scan retained sessions")
    })
    try {
      expect(parseResult<{ authority_issues: string[] }>(await harness.cliStatus()).authority_issues).toEqual([])
      expect(authorityRead.mock.calls).toEqual([[{ $id: registered.sessionId }]])
      authorityRead.mockReturnValueOnce(null)
      expect(parseResult<{ authority_issues: string[] }>(await harness.cliStatus()).authority_issues).toEqual([
        "mailbox read unavailable for @dev/7: its connected registration has no stored authority record",
      ])
      verifierFault = true
      const output = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        parseError(await harness.request("cli_self_inbox_v1", { idToken: fixtureToken("token-g3"), peek: true }))
      } finally {
        output.mockRestore()
      }
      expect(harness.db.prepare("SELECT identity_sid FROM sessions WHERE id = ?").get(registered.sessionId)).toEqual({
        identity_sid: "sid-dev7",
      })
      const issues = parseResult<{ authority_issues: string[] }>(await harness.cliStatus()).authority_issues
      expect(issues).toEqual(["wire: the configured identity verifier reports an authority fault"])
      expect(JSON.stringify(issues)).not.toMatch(/sid-dev7|private\/verifier-key|token-g3/)
      expect(fullScan).not.toHaveBeenCalled()
      expect(authorityRead.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ $id: registered.sessionId }]))
    } finally {
      authorityRead.mockRestore()
      fullScan.mockRestore()
    }
  })
  // @failure Fanning a watch and a member into one launch gives both transports
  // the first registrant's role, so an outcome arrives on a member or mailbox
  // delivery is consumed by the watch.
  // @level l2 @consumer #29262 exact-launch successor watch
  it.each(["member-first", "watch-first"] as const)("keeps each fan-in transport's role (%s)", async (order) => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const firstRole = order === "member-first" ? "member" : "watch"
    const secondRole = firstRole === "member" ? "watch" : "member"
    const registrations = [firstRole, secondRole] as const
    const ids: string[] = []
    for (const [index, role] of registrations.entries()) {
      const connId = `fan-in-${index}`
      harness.addPendingClient(connId)
      const registered = parseResult<RegisterResult>(
        await harness.register(connId, {
          name: "@dev/7",
          role,
          pid: process.pid,
          project: "/tmp/p",
          launchParentPid: process.pid,
          idToken: "token-g3",
          delivery: role === "member" ? "pull" : "push",
          takeover: role === "member",
        }),
      )
      ids.push(registered.sessionId)
      expect(harness.registry.clients.get(connId)?.role).toBe(role)
    }
    expect(ids[1]).toBe(ids[0])
    expect(harness.registry.clients.get("fan-in-0")?.role).toBe(firstRole)
    expect(harness.registry.clients.get("fan-in-1")?.role).toBe(secondRole)
    expect(harness.db.prepare("SELECT role FROM sessions WHERE id = ?").get(ids[0]!)).toEqual({ role: "member" })
    expect(harness.registry.getActiveSessionIds().has(ids[0]!)).toBe(true)
    expect(harness.registry.getActiveSessionInfo()).toEqual([
      expect.objectContaining({ id: ids[0], name: "@dev/7", role: "member" }),
    ])
  })

  // @failure After a daemon restart or adapter re-exec gap where attachWatch registers first as watch,
  // an untyped participant registration or subsequent role-omitted tribe.join inherits watch and drops
  // the live seat from getActiveSessionIds / getActiveSessionInfo / cli_inbox_status_by_launch_v1.
  // @level l2 @consumer #33946 / #26665 managed seat participant projection after attachWatch-first reconnect
  it("preserves member participant role and active snapshot when attachWatch registers first or same-pid untyped participant replaces watch (#33946)", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose

    // 1. Daemon-gap / attachWatch-first: watch transport connects first for the launch.
    harness.addPendingClient("watch-conn")
    const watchReg = parseResult<RegisterResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "reg-watch-first",
          method: "register",
          params: {
            name: "@dev/7",
            role: "watch",
            pid: process.pid,
            project: "/tmp/p",
            launchParentPid: process.pid,
            idToken: fixtureToken("token-g3"),
            delivery: "push",
            protocolVersion: TRIBE_PROTOCOL_VERSION,
          },
        },
        "watch-conn",
      ),
    )
    expect(watchReg.role).toBe("watch")
    expect(harness.registry.clients.get("watch-conn")?.role).toBe("watch")
    // Explicit watch alone is not a participant member.
    expect(harness.registry.getActiveSessionIds().has(watchReg.sessionId)).toBe(false)

    // 2. Untyped participant adapter fans in on the same launch after re-exec/reconnect jitter.
    harness.addPendingClient("member-conn")
    const memberReg = parseResult<RegisterResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "reg-member-second",
          method: "register",
          params: {
            name: "@dev/7",
            pid: process.pid + 1,
            project: "/tmp/p",
            launchParentPid: process.pid,
            idToken: fixtureToken("token-g3"),
            delivery: "push",
            protocolVersion: TRIBE_PROTOCOL_VERSION,
          },
        },
        "member-conn",
      ),
    )
    expect(memberReg.sessionId).toBe(watchReg.sessionId)
    expect(memberReg.role).toBe("member")
    expect(harness.registry.clients.get("watch-conn")?.role).toBe("watch")
    expect(harness.registry.clients.get("member-conn")?.role).toBe("member")

    // 3. Ordinary role-omitted tribe.join on the participant adapter must keep member, never downgrade to watch.
    const joined = parseResult<{ content: Array<{ text: string }> }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "join-member-conn",
          method: "tribe.join",
          params: {
            name: "@dev/7",
            delivery: "push",
          },
        },
        "member-conn",
      ),
    )
    expect(JSON.parse(joined.content[0]!.text)).toMatchObject({ joined: true, name: "@dev/7", role: "member" })
    expect(harness.registry.clients.get("watch-conn")?.role).toBe("watch")
    expect(harness.registry.clients.get("member-conn")?.role).toBe("member")
    expect(harness.db.prepare("SELECT role FROM sessions WHERE id = ?").get(watchReg.sessionId)).toEqual({
      role: "member",
    })
    expect(harness.registry.getActiveSessionIds().has(watchReg.sessionId)).toBe(true)
    expect(harness.registry.getActiveSessionInfo()).toEqual([
      expect.objectContaining({ id: watchReg.sessionId, name: "@dev/7", role: "member" }),
    ])

    // 4. Same-pid untyped participant replacement after a legacy watch holder must resolve to member, never watch.
    harness.addPendingClient("same-pid-watch")
    const samePidWatch = parseResult<RegisterResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "reg-same-pid-watch",
          method: "register",
          params: {
            name: "legacy-same-pid",
            role: "watch",
            pid: process.pid,
            project: "/tmp/legacy",
            delivery: "push",
            protocolVersion: TRIBE_PROTOCOL_VERSION,
          },
        },
        "same-pid-watch",
      ),
    )
    expect(samePidWatch.role).toBe("watch")

    harness.addPendingClient("same-pid-untyped")
    const samePidMember = parseResult<RegisterResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "reg-same-pid-untyped",
          method: "register",
          params: {
            name: "legacy-same-pid",
            pid: process.pid,
            project: "/tmp/legacy",
            delivery: "pull",
            protocolVersion: TRIBE_PROTOCOL_VERSION,
          },
        },
        "same-pid-untyped",
      ),
    )
    expect(samePidMember.sessionId).toBe(samePidWatch.sessionId)
    expect(samePidMember.role).toBe("member")
    expect(harness.registry.clients.get("same-pid-untyped")?.role).toBe("member")
    expect(harness.registry.getActiveSessionIds().has(samePidMember.sessionId)).toBe(true)
  })

  // @failure A verified successor closes the incumbent before its exact process incarnation is proved, or a
  // watch registration replaces the pull bootstrap instead of fanning into that launch.
  // @level l2 @consumer Managed Ag duplicate-join observation and its native yield listener.
  it.each(["observe", "act"] as const)(
    "refuses a verified newer duplicate, pages the configured owner and preserves the pull bootstrap (%s)",
    async (mode) => {
      const oldPid = process.ppid
      const newPid = process.pid
      const oldBirth = readProcessStartTime(oldPid)
      const newBirth = readProcessStartTime(newPid)
      expect(typeof oldBirth).toBe("string")
      expect(typeof newBirth).toBe("string")
      const verifier = {
        ...identityVerifier,
        verify: async (token: string): Promise<IdentityVerdict> =>
          token === "token-g4"
            ? {
                result: "verified",
                actor: "@dev/7",
                sid: "sid-dev7",
                gen: 4,
                habitatRoot: "/test/habitat",
                observedAgPid: newPid,
                observedAgStartTime: newBirth as string,
              }
            : token === "token-g5"
              ? {
                  result: "verified",
                  actor: "@dev/7",
                  sid: "sid-dev7",
                  gen: 5,
                  habitatRoot: "/test/habitat",
                  observedAgPid: newPid,
                  observedAgStartTime: newBirth as string,
                }
              : token === "token-g3"
                ? { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 3, habitatRoot: "/test/habitat" }
                : identityVerifier.verify(token),
      }
      const harness = createDispatcherHarness({ identityVerifier: verifier }, undefined, {
        duplicateIncidentOwner: "@chief",
        duplicateYieldMode: mode,
      })
      cleanup = harness.dispose
      const pullSocket = harness.addPendingClient("old-pull")
      const pull = parseResult<RegisterResult>(
        await harness.register("old-pull", {
          name: "@dev/7",
          pid: oldPid,
          project: "/tmp/p",
          launchParentPid: oldPid,
          idToken: "token-g3",
          delivery: "pull",
          takeover: true,
        }),
      )
      const watchSocket = harness.addPendingClient("old-watch")
      const watch = parseResult<RegisterResult>(
        await harness.register("old-watch", {
          name: "@dev/7",
          role: "watch",
          pid: oldPid,
          project: "/tmp/p",
          launchParentPid: oldPid,
          idToken: "token-g3",
          delivery: "push",
          takeover: false,
        }),
      )
      expect(watch.sessionId).toBe(pull.sessionId)
      expect(harness.registry.clients.get("old-watch")?.role).toBe("watch")
      harness.addPendingClient("sibling-watch")
      const siblingWatch = parseResult<RegisterResult>(
        await harness.register("sibling-watch", {
          name: "@dev/7",
          role: "watch",
          pid: oldPid,
          project: "/tmp/p",
          launchParentPid: oldPid,
          idToken: "token-g3",
          delivery: "push",
          takeover: false,
        }),
      )
      expect(siblingWatch.sessionId).toBe(pull.sessionId)
      if (mode === "act") {
        const premature = parseError(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: "premature-yield-outcome",
              method: "successor_yield_outcome",
              params: {
                outcome: "refused",
                reason: "stop expected child incarnation does not match",
                incumbentGeneration: 3,
                successorGeneration: 4,
              },
            },
            "old-watch",
          ),
        )
        expect(premature.message).toContain("notified generation pair")
      }
      const observations: Array<Record<string, unknown>> = []
      vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
        return true
      })
      harness.addPendingClient("new-pull")
      const refusal = parseError(
        await harness.register("new-pull", {
          name: "@dev/7",
          pid: newPid,
          project: "/tmp/p",
          launchParentPid: newPid,
          idToken: "token-g4",
          delivery: "pull",
          takeover: true,
        }),
      )
      expect(refusal).toMatchObject({
        data: { kind: "verified-duplicate-join", incumbentGeneration: 3, successorGeneration: 4 },
      })
      expect(pullSocket.destroyedByDispatcher).toBe(false)
      expect(watchSocket.destroyedByDispatcher).toBe(false)
      expect(harness.db.prepare("SELECT identity_gen FROM sessions WHERE id = ?").get(pull.sessionId)).toEqual({
        identity_gen: 3,
      })
      expect(observations).toEqual([
        expect.objectContaining({
          emitter: "wire",
          subject: "duplicate-join-%40dev%2F7",
          condition: "conflict",
          state: "firing",
          owner: "@chief",
          summary: expect.stringContaining(mode === "act" ? "yield notice armed" : "would request yield"),
        }),
      ])
      expect(
        harness.db.prepare("SELECT count(*) AS n FROM messages WHERE type = 'health:duplicate-join'").get(),
      ).toEqual({ n: 0 })
      expect(watchSocket.writes.filter((line) => line.includes("successor_yield"))).toHaveLength(mode === "act" ? 1 : 0)
      if (mode === "act") {
        // @failure A second verified duplicate arrives while old Ag's first
        // exact-child stop is pending, and the first notice's outcome loses its
        // incident route when the later notice replaces its generation pair.
        harness.addPendingClient("new-pull-5")
        const laterRefusal = parseError(
          await harness.register("new-pull-5", {
            name: "@dev/7",
            pid: newPid,
            project: "/tmp/p",
            launchParentPid: newPid,
            idToken: "token-g5",
            delivery: "pull",
            takeover: true,
          }),
        )
        expect(laterRefusal).toMatchObject({ data: { kind: "verified-duplicate-join", successorGeneration: 5 } })
        expect(watchSocket.writes.filter((line) => line.includes("successor_yield"))).toHaveLength(2)
        const wrongSuccessor = parseError(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: "wrong-successor-yield-outcome",
              method: "successor_yield_outcome",
              params: {
                outcome: "refused",
                reason: "wrong successor",
                incumbentGeneration: 3,
                successorGeneration: 999,
              },
            },
            "old-watch",
          ),
        )
        expect(wrongSuccessor.message).toContain("notified generation pair")
        const siblingOutcome = parseError(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: "unnotified-watch-yield-outcome",
              method: "successor_yield_outcome",
              params: {
                outcome: "refused",
                reason: "unnotified watch",
                incumbentGeneration: 3,
                successorGeneration: 4,
              },
            },
            "sibling-watch",
          ),
        )
        expect(siblingOutcome.message).toContain("notified generation pair")
        // @failure A wrong-PID expectedChild refusal is printed only in old Ag's
        // terminal, leaving Chief's existing duplicate incident saying "armed".
        const forbidden = parseError(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: "forged-yield-outcome",
              method: "successor_yield_outcome",
              params: {
                outcome: "refused",
                reason: "forged",
                incumbentGeneration: 3,
                successorGeneration: 4,
                subject: "another-seat",
              },
            },
            "old-watch",
          ),
        )
        expect(forbidden.message).toContain("accepts only")
        const member = parseError(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: "member-yield-outcome",
              method: "successor_yield_outcome",
              params: {
                outcome: "refused",
                reason: "wrong transport",
                incumbentGeneration: 3,
                successorGeneration: 4,
              },
            },
            "old-pull",
          ),
        )
        expect(member.message).toContain("authenticated managed launch watch")
        const outcome = parseResult<{ updated: boolean }>(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: "wrong-pid-yield-outcome",
              method: "successor_yield_outcome",
              params: {
                outcome: "refused",
                reason: "stop expected child incarnation 401/birth-old does not match 402/birth-new",
                incumbentGeneration: 3,
                successorGeneration: 4,
              },
            },
            "old-watch",
          ),
        )
        expect(outcome.updated).toBe(true)
        expect(observations).toHaveLength(1)
        const holdings = harness.db
          .prepare("SELECT request_id FROM pending_request WHERE request_kind = 'incident' AND recipient = '@chief'")
          .all() as Array<{ request_id: string }>
        expect(holdings).toEqual([])
      }
    },
  )
  // @failure An unobserved or recycled PID is mistaken for the verified contender and a stop notice reaches old Ag.
  // @level l2 @consumer The incumbent's process must survive uncertainty in Wire's incarnation comparison.
  it.each(["absent", "candidate-birth", "incumbent-birth", "parent-mismatch"] as const)(
    "refuses the duplicate without a yield notice when %s proof fails",
    async (gap) => {
      const oldPid = process.ppid
      const newPid = process.pid
      const newBirth = readProcessStartTime(newPid)
      expect(typeof newBirth).toBe("string")
      const verifier = {
        ...identityVerifier,
        verify: async (token: string): Promise<IdentityVerdict> =>
          token === "token-g4"
            ? {
                result: "verified",
                actor: "@dev/7",
                sid: "sid-dev7",
                gen: 4,
                habitatRoot: "/test/habitat",
                ...(gap === "absent"
                  ? {}
                  : {
                      observedAgPid: gap === "parent-mismatch" ? oldPid : newPid,
                      observedAgStartTime: gap === "candidate-birth" ? "recycled-birth" : (newBirth as string),
                    }),
              }
            : token === "token-g3"
              ? { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 3, habitatRoot: "/test/habitat" }
              : identityVerifier.verify(token),
      }
      const harness = createDispatcherHarness({ identityVerifier: verifier }, undefined, {
        duplicateIncidentOwner: "@chief",
        duplicateYieldMode: "act",
      })
      cleanup = harness.dispose
      const oldSocket = harness.addPendingClient("old-pull")
      const old = parseResult<RegisterResult>(
        await harness.register("old-pull", {
          name: "@dev/7",
          pid: oldPid,
          project: "/tmp/p",
          launchParentPid: oldPid,
          idToken: "token-g3",
          delivery: "pull",
          takeover: true,
        }),
      )
      const watchSocket = harness.addPendingClient("old-watch")
      parseResult<RegisterResult>(
        await harness.register("old-watch", {
          name: "@dev/7",
          role: "watch",
          pid: oldPid,
          project: "/tmp/p",
          launchParentPid: oldPid,
          idToken: "token-g3",
          delivery: "push",
          takeover: false,
        }),
      )
      if (gap === "incumbent-birth") {
        harness.db
          .prepare("UPDATE sessions SET launch_parent_start_time = ? WHERE id = ?")
          .run("recycled-birth", old.sessionId)
      }
      const observations: Array<Record<string, unknown>> = []
      vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
        return true
      })
      harness.addPendingClient("new-pull")
      // 29686 (@cto B1 of c81bc71d): the duplicate-join refusal records the instance the VERIFIER proved for the
      // successor (token-g4 proves sid-dev7 at gen 4), taken from the one producer rather than a literal. Dropping the
      // identity argument at the site leaves the record null and fails this assertion.
      const refusalTarget = harness.db
        .prepare("SELECT id FROM sessions WHERE name = '@dev/7' ORDER BY updated_at DESC")
        .get() as { id: string }
      const refusal = parseError(
        await harness.register("new-pull", {
          name: "@dev/7",
          pid: newPid,
          project: "/tmp/p",
          launchParentPid: newPid,
          idToken: "token-g4",
          delivery: "pull",
          takeover: true,
        }),
      )
      expect(refusal).toMatchObject({ code: -32003, data: { kind: "verified-duplicate-join" } })
      expect(harness.registry.getRegisterRefusal(refusalTarget.id)).toMatchObject({
        kind: "verified-duplicate-join",
        launch_id: "sid-dev7@4",
      })
      expect(refusal.message).toContain("no yield notice")
      expect(oldSocket.destroyedByDispatcher).toBe(false)
      expect(watchSocket.writes.filter((line) => line.includes("successor_yield"))).toEqual([])
      expect(observations).toEqual([
        expect.objectContaining({
          emitter: "wire",
          subject: "duplicate-join-%40dev%2F7",
          condition: "conflict",
          state: "firing",
          owner: "@chief",
          summary: expect.stringContaining("exact incarnation proof is unavailable"),
        }),
      ])
    },
  )
  // @failure 34667: a refused newer generation leaves an incident nobody can act on (no pids, births, proof branch
  // or incumbent socket state), and nothing ever clears it once the conflict ends, so the owner holds a stale ball.
  // @level l2 @consumer The incident owner deciding whether the incumbent is a dead record or a second live process.
  it("a duplicate-join incident carries both incarnations and clears when one generation holds the seat alone", async () => {
    const oldPid = process.ppid
    const newPid = process.pid
    const oldBirth = readProcessStartTime(oldPid)
    expect(typeof oldBirth).toBe("string")
    const verifier = {
      ...identityVerifier,
      verify: async (token: string): Promise<IdentityVerdict> =>
        token === "token-g4"
          ? { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 4, habitatRoot: "/test/habitat" }
          : token === "token-g3"
            ? { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 3, habitatRoot: "/test/habitat" }
            : identityVerifier.verify(token),
    }
    const harness = createDispatcherHarness({ identityVerifier: verifier }, undefined, {
      duplicateIncidentOwner: "@chief",
      duplicateYieldMode: "observe",
    })
    cleanup = harness.dispose
    harness.addPendingClient("old-pull")
    parseResult<RegisterResult>(
      await harness.register("old-pull", {
        name: "@dev/7",
        pid: oldPid,
        project: "/tmp/p",
        launchParentPid: oldPid,
        idToken: "token-g3",
        delivery: "pull",
        takeover: true,
      }),
    )
    const successor = (connId: string) => {
      harness.addPendingClient(connId)
      return harness.register(connId, {
        name: "@dev/7",
        pid: newPid,
        project: "/tmp/p",
        launchParentPid: newPid,
        idToken: "token-g4",
        delivery: "pull",
        takeover: true,
      })
    }
    const observations: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
      return true
    })
    // The live shape (2026-11-17 @dev/hallo): the successor's Ag pid/birth is absent, so no yield notice is armed.
    const refusal = parseError(await successor("new-pull-1")) as { data?: Record<string, unknown> }
    const reason = "successor Ag PID/birth is absent, unreadable or differs from its launch parent"
    const incumbent = {
      generation: 3,
      agPid: oldPid,
      agBirth: oldBirth,
      agObservedBirth: oldBirth,
      transportPid: oldPid,
      transportAlive: true,
      socketDestroyed: false,
      socketWritable: true,
    }
    const successorFacts = {
      generation: 4,
      agPid: null,
      agBirth: null,
      agObservedBirth: null,
      launchParentPid: newPid,
      transportPid: newPid,
    }
    expect(refusal.data).toMatchObject({
      kind: "verified-duplicate-join",
      reason,
      incumbent,
      successor: successorFacts,
    })
    expect((refusal.data?.incumbent as { connectedForMs?: unknown }).connectedForMs).toEqual(expect.any(Number))
    parseError(await successor("new-pull-2"))
    // Edge-only: two conflicting joins produce exactly one firing observation with both incarnations and zero legacy balls.
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({
      emitter: "wire",
      subject: "duplicate-join-%40dev%2F7",
      condition: "conflict",
      state: "firing",
      owner: "@chief",
      reason,
      incumbent,
      successor: successorFacts,
    })
    const open = () =>
      harness.db
        .prepare(
          "SELECT COUNT(*) AS n FROM pending_request WHERE request_kind = 'incident' AND recipient = '@chief' AND request_id LIKE '%duplicate-join-%'",
        )
        .get() as { n: number }
    expect(open().n).toBe(0)
    // The incumbent leaves (a dead record finally closes, or a restart drops it); the successor's retry now holds the
    // seat alone, so the conflict ends and emits one resolved observation.
    harness.dropClient("old-pull")
    parseResult<RegisterResult>(await successor("new-pull-3"))
    expect(open().n).toBe(0)
    expect(observations).toHaveLength(2)
    expect(observations[1]).toMatchObject({
      emitter: "wire",
      subject: "duplicate-join-%40dev%2F7",
      condition: "conflict",
      state: "resolved",
      owner: "@chief",
      summary: expect.stringContaining("generation 4 holds @dev/7 alone"),
    })
  })

  it("after a daemon restart, a sole-holder register emits one duplicate-join resolved observation and suppresses repeats", async () => {
    const oldPid = process.ppid
    const newPid = process.pid
    const verifier = {
      ...identityVerifier,
      verify: async (token: string): Promise<IdentityVerdict> =>
        token === "token-g4"
          ? { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 4, habitatRoot: "/test/habitat" }
          : token === "token-g3"
            ? { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 3, habitatRoot: "/test/habitat" }
            : identityVerifier.verify(token),
    }
    const observations: Array<Record<string, unknown>> = []
    const before = createDispatcherHarness({ identityVerifier: verifier }, undefined, {
      duplicateIncidentOwner: "@chief",
      duplicateYieldMode: "observe",
    })
    try {
      before.addPendingClient("old-pull")
      parseResult<RegisterResult>(
        await before.register("old-pull", {
          name: "@dev/7",
          pid: oldPid,
          project: "/tmp/p",
          launchParentPid: oldPid,
          idToken: "token-g3",
          delivery: "pull",
          takeover: true,
        }),
      )
      vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
        return true
      })
      before.addPendingClient("new-pull")
      parseError(
        await before.register("new-pull", {
          name: "@dev/7",
          pid: newPid,
          project: "/tmp/p",
          launchParentPid: newPid,
          idToken: "token-g4",
          delivery: "pull",
          takeover: true,
        }),
      )
    } finally {
      before.dispose()
    }
    expect(observations.filter((o) => o.subject === "duplicate-join-%40dev%2F7")).toEqual([
      expect.objectContaining({
        emitter: "wire",
        subject: "duplicate-join-%40dev%2F7",
        condition: "conflict",
        state: "firing",
        owner: "@chief",
      }),
    ])

    // Fresh daemon after restart: generation 4 holds the seat alone -> emits absent -> resolved once, then stays silent.
    const after = createDispatcherHarness({ identityVerifier: verifier }, undefined, {
      duplicateIncidentOwner: "@chief",
      duplicateYieldMode: "observe",
    })
    cleanup = after.dispose
    after.addPendingClient("sole-1")
    parseResult<RegisterResult>(
      await after.register("sole-1", {
        name: "@dev/7",
        pid: newPid,
        project: "/tmp/p",
        launchParentPid: newPid,
        idToken: "token-g4",
        delivery: "pull",
        takeover: true,
      }),
    )
    after.addPendingClient("sole-2")
    parseResult<RegisterResult>(
      await after.register("sole-2", {
        name: "@dev/7",
        pid: newPid,
        project: "/tmp/p",
        launchParentPid: newPid,
        idToken: "token-g4",
        delivery: "pull",
        takeover: true,
      }),
    )
    expect(observations.filter((o) => o.subject === "duplicate-join-%40dev%2F7").map((o) => o.state)).toEqual([
      "firing",
      "resolved",
    ])
  })

  const sessionRow = (harness: ReturnType<typeof createDispatcherHarness>, sessionId: string) =>
    harness.db
      .prepare(
        "SELECT launch_id, launch_parent_pid, identity_sid, identity_gen, verified_id_token, filter_mode FROM sessions WHERE id = ?",
      )
      .get(sessionId) as {
      launch_id: string | null
      launch_parent_pid: number | null
      identity_sid: string | null
      identity_gen: number | null
      verified_id_token: string | null
      filter_mode: string | null
    }

  // 24604 (a), @cto 5b98b2a1: a verified successor generation replaces a predecessor that is between connections,
  // even while the predecessor's launch parent lives; the same generation from another parent stays refused.
  const departures = (harness: ReturnType<typeof createDispatcherHarness>) =>
    (
      harness.db.prepare("SELECT content, ref FROM messages WHERE type = 'event.session.left'").all() as Array<{
        content: string
        ref: string
      }>
    ).map((row) => ({ ref: row.ref, ...(JSON.parse(row.content) as Record<string, unknown>) }))

  it("a successor generation displaces a predecessor between connections with a live parent, naming both gens", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-g3")
    const predecessor = parseResult<RegisterResult>(
      await harness.register("conn-g3", {
        name: "@dev/7",
        pid: 5201,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-g3",
      }),
    )
    harness.dropClient("conn-g3")
    harness.addPendingClient("conn-g4")
    const successor = parseResult<RegisterResult>(
      await harness.register("conn-g4", {
        name: "@dev/7",
        pid: 5202,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-g4",
      }),
    )
    expect(successor.sessionId).not.toBe(predecessor.sessionId)
    expect(sessionRow(harness, successor.sessionId)).toMatchObject({ launch_id: "sid-dev7@4" })
    expect(harness.db.prepare("SELECT id FROM sessions WHERE id = ?").get(predecessor.sessionId)).toBeNull()
    expect(departures(harness)).toContainEqual(
      expect.objectContaining({
        ref: predecessor.sessionId,
        reason: "replaced-by-successor-generation",
        holder_gen: 3,
        successor_gen: 4,
      }),
    )
  })

  it("the same generation from another parent is refused while the holder's parent lives", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-g3")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-g3", {
        name: "@dev/7",
        pid: 5301,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-g3",
      }),
    )
    harness.dropClient("conn-g3")
    harness.addPendingClient("conn-g3-other")
    const refused = parseError(
      await harness.register("conn-g3-other", {
        name: "@dev/7",
        pid: 5302,
        project: "/tmp/p",
        launchParentPid: process.ppid,
        idToken: "token-g3",
      }),
    )
    expect(refused.message).toBe(
      `Name "@dev/7" belongs to launch sid-dev7@3, whose parent process ${process.pid} is alive (same start time). ` +
        "Its session is between connections, not gone. Stop that process or wait for it to exit, then register again.",
    )
    expect(harness.db.prepare("SELECT id FROM sessions WHERE id = ?").get(holder.sessionId)).toEqual({
      id: holder.sessionId,
    })
  })

  it.each(["connected", "disconnected", "same pid"] as const)(
    "requires proof for each connection to a verified session (%s)",
    async (state) => {
      const harness = createDispatcherHarness({ identityVerifier })
      cleanup = harness.dispose
      const seat = { name: "state-checkout-sync", project: "/tmp/p", launchParentPid: process.pid }
      const holder = harness.addPendingClient("owner")
      const { sessionId } = parseResult<RegisterResult>(
        await harness.register("owner", { ...seat, pid: 5401, idToken: "token-job" }),
      )
      const original = sessionRow(harness, sessionId)
      if (state === "disconnected") harness.dropClient("owner")
      harness.addPendingClient("joining")
      const result = await harness.register(
        "joining",
        state === "same pid"
          ? { name: seat.name, project: seat.project, pid: 5401 }
          : { ...seat, pid: 5402, launchId: original.launch_id ?? "", idToken: TOKEN_WITH_UNREADABLE_SIGNATURE },
      )
      expect(parseError(result).code).toBe(-32003)
      expect(sessionRow(harness, sessionId)).toEqual(original)
      expect(holder.destroyedByDispatcher).toBe(false)
      expect(harness.registry.clients.get("joining")?.role).toBe("pending")
      expect(
        parseResult<RegisterResult>(await harness.register("joining", { ...seat, pid: 5402, idToken: "token-job" }))
          .sessionId,
      ).toBe(sessionId)
    },
  )

  it("reserves a stored verified name even without a matching launch", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const seat = { name: "state-checkout-sync", project: "/tmp/p" }
    harness.addPendingClient("owner")
    const { sessionId } = parseResult<RegisterResult>(
      await harness.register("owner", { ...seat, pid: 5401, launchParentPid: 5400, idToken: "token-job" }),
    )
    harness.dropClient("owner")
    const joining = harness.addPendingClient("joining")
    expect(parseError(await harness.register("joining", { ...seat, pid: 5402 })).code).toBe(-32003)
    expect(joining.destroyedByDispatcher).toBe(false)
    expect(harness.registry.clients.get("joining")?.role).toBe("pending")
    expect(sessionRow(harness, sessionId)?.identity_gen).toBe(0)
  })

  it("respects a stored verification on rename even if the verifier is no longer configured", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("previous")
    const seat = { name: "previous", pid: 5401, project: "/tmp/p" }
    const { sessionId } = parseResult<RegisterResult>(await harness.register("previous", seat))
    harness.dropClient("previous")
    harness.db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run("old", sessionId)
    harness.addPendingClient("standalone")
    parseResult(await harness.register("standalone", { ...seat, name: "standalone", pid: 5402 }))
    const result = await harness.dispatcher.handleRequest(
      { jsonrpc: "2.0", id: "rename", method: "tribe.rename", params: { new_name: seat.name } },
      "standalone",
    )
    expect(parseError(result).code).toBe(-32003)
    expect(sessionRow(harness, sessionId)?.identity_sid).toBe("old")
  })

  it("ends a promoted bootstrap's wait and preserves its unread message for the verified adapter", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const name = "state-checkout-sync"
    const seat = { name, project: "/tmp/p", launchParentPid: process.pid }
    const bootstrap = harness.addPendingClient("bootstrap")
    const close = vi.spyOn(bootstrap, "end")
    const initial = { ...seat, pid: process.pid, launchId: "state-checkout-sync:1790263588867" }
    const owner = parseResult<RegisterResult>(await harness.register("bootstrap", initial))
    const call = (conn: string, method: string, params: Record<string, unknown> = {}) =>
      harness.dispatcher.handleRequest({ jsonrpc: "2.0", id: method, method, params }, conn)
    const waiting = call("bootstrap", "tribe.inbox.wait", { timeout_ms: 1000 })
    const pushed = sendMessage(harness.daemonCtx, name, "in flight", "response", undefined, undefined, "direct", {
      summary: "in flight",
      attentionRequired: true,
    })
    harness.stmts.updateLastDelivered.run({ $id: owner.sessionId, $ts: pushed.ts, $seq: pushed.rowid, $at: Date.now() })
    harness.stmts.markMessageDelivered.run({ $rowid: pushed.rowid, $at: Date.now() })
    harness.addPendingClient("adapter")
    const adapter = parseResult<RegisterResult>(
      await harness.register("adapter", { ...seat, pid: 5402, idToken: "token-job" }),
    )
    expect(adapter.sessionId).toBe(owner.sessionId)
    expect(bootstrap.destroyedByDispatcher).toBe(false)
    expect(parseError(await waiting)).toMatchObject({
      code: -32003,
      message: expect.stringMatching(/verify.*register/i),
    })
    const sent = sendMessage(harness.daemonCtx, name, "seat message", "response", undefined, undefined, "direct", {
      summary: "seat message",
      attentionRequired: true,
    })
    for (const method of ["cli_inbox_status", "tribe.fetch", "tribe.pending", "tribe.inbox.wait", "tribe.send"]) {
      const refusal = parseError(await call("bootstrap", method, { timeout_ms: 1 }))
      expect(refusal.code).toBe(-32003)
      expect(refusal.message).toMatch(/register/i)
    }
    const read = async () =>
      parseResult<{ structuredContent: { attention: { actionable_unread: { id: string }[] } } }>(
        await call("adapter", "tribe.fetch"),
      ).structuredContent.attention.actionable_unread.map((row) => row.id)
    expect(await read()).toEqual([pushed.id, sent.id])
    expect(await read()).toEqual([])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(close).toHaveBeenCalledTimes(1)
    harness.dropClient("bootstrap")
    const reconnect = harness.addPendingClient("bootstrap")
    const repeat = vi.spyOn(reconnect, "end")
    expect(parseError(await harness.register("bootstrap", initial)).code).toBe(-32003)
    expect(parseError(await call("bootstrap", "tribe.fetch")).message).toMatch(/register/i)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(repeat).not.toHaveBeenCalled()
    expect(reconnect.destroyedByDispatcher).toBe(false)
    const restored = parseResult<RegisterResult>(
      await harness.register("bootstrap", { ...seat, pid: process.pid, idToken: "token-job" }),
    )
    expect(restored.sessionId).toBe(adapter.sessionId)
    expect(parseResult(await call("bootstrap", "tribe.fetch"))).toHaveProperty("structuredContent")
  })

  const verifiedHolderBetweenConnections = async (harness: ReturnType<typeof createDispatcherHarness>) => {
    harness.addPendingClient("conn-g3")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-g3", {
        name: "@dev/7",
        pid: 5401,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-g3",
      }),
    )
    harness.dropClient("conn-g3")
    return holder
  }

  it("an unverified claim of a verified holder's launch id from another live parent is refused, and the row stays", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const holder = await verifiedHolderBetweenConnections(harness)
    harness.addPendingClient("conn-unverified")
    const refused = parseError(
      await harness.register("conn-unverified", {
        name: "@dev/7",
        pid: 5402,
        project: "/tmp/p",
        idToken: TOKEN_WITH_UNREADABLE_SIGNATURE,
        launchId: "sid-dev7@3",
        launchParentPid: process.ppid,
      }),
    )
    expect(refused.data).toMatchObject({ kind: "identity-undecided" })
    expect(sessionRow(harness, holder.sessionId)).toMatchObject({ launch_id: "sid-dev7@3", identity_sid: "sid-dev7" })
    expect(departures(harness)).not.toContainEqual(expect.objectContaining({ ref: holder.sessionId }))
  })

  it("an unverified claim of a CONNECTED verified holder's launch id is refused too, and the holder stays", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-g3")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-g3", {
        name: "@dev/7",
        pid: 5501,
        project: "/tmp/p",
        launchParentPid: process.pid,
        idToken: "token-g3",
      }),
    )
    harness.addPendingClient("conn-unverified")
    const refused = parseError(
      await harness.register("conn-unverified", {
        name: "@dev/7",
        pid: 5502,
        project: "/tmp/p",
        idToken: TOKEN_WITH_UNREADABLE_SIGNATURE,
        launchId: "sid-dev7@3",
        launchParentPid: process.ppid,
      }),
    )
    expect(refused.data).toMatchObject({ kind: "identity-undecided" })
    expect(sessionRow(harness, holder.sessionId)).toMatchObject({ launch_id: "sid-dev7@3", identity_sid: "sid-dev7" })
  })

  it("the verified launch's own parent cannot reconnect its persona without its token", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const holder = await verifiedHolderBetweenConnections(harness)
    harness.addPendingClient("conn-own-parent")
    const refused = parseError(
      await harness.register("conn-own-parent", {
        name: "@dev/7",
        pid: 5403,
        project: "/tmp/p",
        launchId: "sid-dev7@3",
        launchParentPid: process.pid,
      }),
    )
    expect(refused.data).toMatchObject({ kind: "identity-token-missing" })
    expect(sessionRow(harness, holder.sessionId)).toMatchObject({ identity_sid: "sid-dev7", identity_gen: 3 })
    expect(departures(harness)).toEqual([])
  })

  // 25688: the own-parent reconnect formerly restated the row with identity_sid null. The new refusal must leave it
  // verified, so an unreadable-token claim from another parent still cannot take it.
  it("a refused tokenless own-parent reconnect preserves verified identity and the foreign-parent fence", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const holder = await verifiedHolderBetweenConnections(harness)
    const verified = sessionRow(harness, holder.sessionId)
    expect(verified).toMatchObject({ identity_sid: "sid-dev7", identity_gen: 3 })
    harness.addPendingClient("conn-own-parent")
    const ownRefusal = parseError(
      await harness.register("conn-own-parent", {
        name: "@dev/7",
        pid: 5403,
        project: "/tmp/p",
        launchId: "sid-dev7@3",
        launchParentPid: process.pid,
      }),
    )
    expect(ownRefusal.data).toMatchObject({ kind: "identity-token-missing" })
    expect(sessionRow(harness, holder.sessionId)).toMatchObject({
      identity_sid: "sid-dev7",
      identity_gen: 3,
      verified_id_token: verified.verified_id_token,
    })
    harness.dropClient("conn-own-parent")

    harness.addPendingClient("conn-unverified")
    const refused = parseError(
      await harness.register("conn-unverified", {
        name: "@dev/7",
        pid: 5404,
        project: "/tmp/p",
        idToken: TOKEN_WITH_UNREADABLE_SIGNATURE,
        launchId: "sid-dev7@3",
        launchParentPid: process.ppid,
      }),
    )
    expect(refused.data).toMatchObject({ kind: "identity-undecided" })
    expect(sessionRow(harness, holder.sessionId)).toMatchObject({ launch_id: "sid-dev7@3", identity_sid: "sid-dev7" })
  })

  // 25688 P4: a tokenless persona cannot adopt the row even if it names the same launch id from another parent.
  it("a tokenless persona claiming the same launch id from another parent is refused", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    // The holder's parent has exited; the missing token still prevents a claimed replacement.
    const deadParent = spawnSync("true").pid as number
    harness.addPendingClient("conn-dead-parent")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-dead-parent", {
        name: "@dev/7",
        pid: 5401,
        project: "/tmp/p",
        launchParentPid: deadParent,
        idToken: "token-g3",
      }),
    )
    harness.dropClient("conn-dead-parent")
    harness.addPendingClient("conn-other-parent")
    const refusal = parseError(
      await harness.register("conn-other-parent", {
        name: "@dev/7",
        pid: 5401,
        project: "/tmp/p",
        launchId: "sid-dev7@3",
        launchParentPid: process.pid,
      }),
    )
    expect(refusal.data).toMatchObject({ kind: "identity-token-missing" })
    expect(sessionRow(harness, holder.sessionId)).toMatchObject({
      identity_sid: "sid-dev7",
      identity_gen: 3,
      verified_id_token: fixtureToken("token-g3"),
    })
  })

  it("a tokenless persona claiming another launch id from the same parent is refused", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const holder = await verifiedHolderBetweenConnections(harness)
    harness.addPendingClient("conn-other-launch")
    const refusal = parseError(
      await harness.register("conn-other-launch", {
        name: "@dev/7",
        pid: 5401,
        project: "/tmp/p",
        launchId: "sid-dev7@2",
        launchParentPid: process.pid,
      }),
    )
    expect(refusal.data).toMatchObject({ kind: "identity-token-missing" })
    expect(sessionRow(harness, holder.sessionId)).toMatchObject({
      identity_sid: "sid-dev7",
      identity_gen: 3,
      verified_id_token: fixtureToken("token-g3"),
    })
  })

  // #41595: an ahpd restart started each codex seat once without its identity env. Its adapter sent the codex default
  // name with no token and no launch identity, but the same weak identity token (cwd + role) as the seat; the daemon
  // adopted the seat's verified row by that token, renamed it codex6 and restated it claimed, so the seat's MCP send was
  // refused and its relaunch got a fresh row (journal 3160591 → 3160712, member b5f4c963).
  it("a bare tokenless join whose weak identity token matches a verified seat is refused, and the seat's row stays", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-seat")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-seat", {
        name: "@dev/7",
        pid: 5401,
        project: "/tmp/p",
        identityToken: "weak-cwd-role",
        launchParentPid: process.pid,
        idToken: "token-g3",
      }),
    )
    harness.dropClient("conn-seat")
    harness.addPendingClient("conn-codex-default")
    const refusal = parseError(
      await harness.register("conn-codex-default", {
        name: "codex-5402-5403",
        pid: 5403,
        project: "/tmp/p",
        identityToken: "weak-cwd-role",
      }),
    )
    expect(refusal.data).toMatchObject({ kind: "identity-token-missing", seat: "@dev/7" })
    expect(refusal.message).toContain("@dev/7")
    expect(refusal.message).toContain("HAB_ID_TOKEN")
    expect(harness.db.prepare("SELECT name FROM sessions WHERE id = ?").get(holder.sessionId)).toEqual({
      name: "@dev/7",
    })
    expect(sessionRow(harness, holder.sessionId)).toMatchObject({
      launch_id: "sid-dev7@3",
      identity_sid: "sid-dev7",
      identity_gen: 3,
      verified_id_token: fixtureToken("token-g3"),
    })
  })

  // #41597 (@cto ruling: refuse at the source): a join that presents the launcher fabricated default
  // (codex-<ppid>-<pid>) has no seat identity. The daemon used to number it codexN, which is what made an ahpd
  // restart look like a healthy member; it must refuse by name, carrying launch id, cwd and pid, and write no row.
  it("refuses a nameless durable-launch join that presents the codex default, and registers no row", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-codex-default-nameless")
    const refusal = parseError(
      await harness.register("conn-codex-default-nameless", {
        name: "codex-5402-5403",
        pid: 5403,
        project: "/tmp/p-nameless",
        launchId: "sid-dev7@4",
        launchParentPid: process.pid,
      }),
    )
    expect(refusal.data).toMatchObject({
      kind: "identity-name-missing",
      presented: "codex-5402-5403",
      launch_id: "sid-dev7@4",
      cwd: "/tmp/p-nameless",
      pid: 5403,
    })
    expect(refusal.message).toContain("codex-5402-5403")
    expect(refusal.message).toContain("sid-dev7@4")
    expect(refusal.message).toContain("/tmp/p-nameless")
    expect(harness.db.prepare("SELECT name FROM sessions WHERE pid = ?").all(5403)).toEqual([])
    expect(harness.db.prepare("SELECT name FROM sessions WHERE name LIKE ?").all("codex%")).toEqual([])
  })

  // @cto ruling 2cc9671d on #41597: a bare flavor name is a launcher default, not a seat. Both joins refuse as
  // identity-name-missing (even with takeover:true), write no row, and the takeover path is never reached.
  it("refuses a bare launcher default at join, with no row, and refuses takeover too", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-codex-bare-1")
    const firstRefusal = parseError(
      await harness.register("conn-codex-bare-1", {
        name: "codex",
        pid: 6101,
        project: "/tmp/p-bare",
      }),
    )
    expect(firstRefusal.data).toMatchObject({
      kind: "identity-name-missing",
      presented: "codex",
      cwd: "/tmp/p-bare",
      pid: 6101,
    })
    harness.addPendingClient("conn-codex-bare-2")
    const secondRefusal = parseError(
      await harness.register("conn-codex-bare-2", {
        name: "codex",
        pid: 6202,
        project: "/tmp/p-bare",
        takeover: true,
      }),
    )
    expect(secondRefusal.data).toMatchObject({ kind: "identity-name-missing", presented: "codex" })
    expect(harness.db.prepare("SELECT name FROM sessions WHERE pid IN (6101, 6202)").all()).toEqual([])
    expect(harness.db.prepare("SELECT name FROM sessions WHERE name = ?").all("codex")).toEqual([])
  })

  // @failure A later pull bootstrap demotes push, or a push adapter fans in without updating delivery.
  // @level l2
  // @consumer Fresh managed Claude launches with both bootstrap and adapter (26564).
  it.each([
    ["pull", "push"],
    ["push", "pull"],
  ] as const)(
    "keeps a mixed verified launch push in attachment order %s then %s",
    async (firstDelivery, secondDelivery) => {
      const harness = createDispatcherHarness({ identityVerifier })
      cleanup = harness.dispose
      const exitRecord = "/tmp/tribe-test-adapter-exit.json"
      const eligibleExitRecords: unknown[] = []
      const stopObservation = harness.registry.onTransportsChanged((sessionId) => {
        if (harness.registry.getSessionDelivery(sessionId) === "push") {
          eligibleExitRecords.push(
            harness.db.prepare("SELECT adapter_exit_record FROM sessions WHERE id = ?").get(sessionId),
          )
        }
      })
      harness.addPendingClient("conn-first-delivery")
      const first = parseResult<RegisterResult>(
        await harness.register("conn-first-delivery", {
          name: "@dev/7",
          pid: 5101,
          project: "/tmp/p",
          takeover: true,
          launchParentPid: 5100,
          idToken: "token-g3",
          delivery: firstDelivery,
          ...(firstDelivery === "push" ? { adapterExitRecord: exitRecord } : {}),
        }),
      )
      harness.addPendingClient("conn-second-delivery")
      const second = parseResult<RegisterResult>(
        await harness.register("conn-second-delivery", {
          name: "@dev/7",
          pid: 5102,
          project: "/tmp/p",
          takeover: true,
          launchParentPid: 5100,
          idToken: "token-g3",
          delivery: secondDelivery,
          ...(secondDelivery === "push" ? { adapterExitRecord: exitRecord } : {}),
        }),
      )
      expect(second.sessionId).toBe(first.sessionId)
      expect(harness.db.prepare("SELECT adapter_exit_record FROM sessions WHERE id = ?").get(first.sessionId)).toEqual({
        adapter_exit_record: exitRecord,
      })
      expect(harness.db.prepare("SELECT delivery FROM sessions WHERE id = ?").get(first.sessionId)).toEqual({
        delivery: "push",
      })
      expect(first).toMatchObject({ transportDelivery: firstDelivery, delivery: firstDelivery })
      expect(second).toMatchObject({ transportDelivery: secondDelivery, delivery: "push" })
      expect(eligibleExitRecords.length).toBeGreaterThan(0)
      for (const row of eligibleExitRecords) expect(row).toEqual({ adapter_exit_record: exitRecord })
      stopObservation()
      // A refresh by the pull transport cannot demote its still-connected push sibling.
      const pullConn = firstDelivery === "pull" ? "conn-first-delivery" : "conn-second-delivery"
      const pushConn = firstDelivery === "push" ? "conn-first-delivery" : "conn-second-delivery"
      const joined = parseResult<{ content: Array<{ text: string }> }>(
        await harness.dispatcher.handleRequest(
          { jsonrpc: "2.0", id: "pull-refresh", method: "tribe.join", params: { name: "@dev/7", delivery: "pull" } },
          pullConn,
        ),
      )
      expect(JSON.parse(joined.content[0]!.text)).toMatchObject({
        joined: true,
        transportDelivery: "pull",
        delivery: "push",
      })
      expect(harness.db.prepare("SELECT delivery FROM sessions WHERE id = ?").get(first.sessionId)).toEqual({
        delivery: "push",
      })
      expect(harness.db.prepare("SELECT adapter_exit_record FROM sessions WHERE id = ?").get(first.sessionId)).toEqual({
        adapter_exit_record: exitRecord,
      })
      harness.dropClient(pushConn)
      expect(harness.db.prepare("SELECT delivery FROM sessions WHERE id = ?").get(first.sessionId)).toEqual({
        delivery: "pull",
      })
    },
  )

  // @failure 26564: an old daemon's persisted push mode must not certify a consumer after startup.
  // @level l2 @consumer restarted daemon session delivery projection
  it("resets a stale disconnected push projection before accepting registrations", () => {
    const harness = createDispatcherHarness({}, (ctx) => {
      const stale = createTribeContext({
        ...ctx,
        sessionId: "stale-push-session",
        sessionRole: "member",
        initialName: "stale-push-member",
      })
      registerSession(stale, "test-project", undefined, undefined, 0, "push")
      expect(ctx.db.prepare("SELECT delivery FROM sessions WHERE id = ?").get(stale.sessionId)).toEqual({
        delivery: "push",
      })
    })
    cleanup = harness.dispose
    expect(harness.db.prepare("SELECT delivery FROM sessions WHERE id = ?").get("stale-push-session")).toEqual({
      delivery: "pull",
    })
    expect(harness.registry.getSessionDelivery("stale-push-session")).toBe("pull")
  })

  // @failure 26564: a fan-in cannot accept unusable exit metadata and then expose the push transport.
  // @level l2 @consumer adapter registration refusal and the surviving bootstrap
  it.each(["relative-exit.json", null, 42])("refuses fan-in with invalid adapterExitRecord %s", async (badPath) => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("exit-bootstrap")
    const bootstrap = parseResult<RegisterResult>(
      await harness.register("exit-bootstrap", {
        name: "@dev/7",
        pid: 5101,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5100,
        idToken: "token-g3",
        delivery: "pull",
      }),
    )
    harness.addPendingClient("bad-exit-adapter")
    const refusal = parseError(
      await harness.register("bad-exit-adapter", {
        name: "@dev/7",
        pid: 5102,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5100,
        idToken: "token-g3",
        delivery: "push",
        adapterExitRecord: badPath,
      }),
    )
    expect(refusal.code).toBe(-32602)
    expect(refusal.message).toContain("adapterExitRecord must be an absolute file path")
    expect(harness.registry.isPushTransport("bad-exit-adapter")).toBe(false)
    expect(
      harness.db.prepare("SELECT delivery, adapter_exit_record FROM sessions WHERE id = ?").get(bootstrap.sessionId),
    ).toEqual({
      delivery: "pull",
      adapter_exit_record: null,
    })
  })

  it("the bootstrap and the adapter of one generation fan into ONE session keyed sid@gen, and the filter applies", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const bootstrapSocket = harness.addPendingClient("conn-bootstrap")
    const bootstrap = parseResult<RegisterResult>(
      await harness.register("conn-bootstrap", {
        name: "@dev/7",
        pid: 5101,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5100,
        idToken: "token-g3",
      }),
    )
    const adapterSocket = harness.addPendingClient("conn-adapter")
    const adapter = parseResult<RegisterResult>(
      await harness.register("conn-adapter", {
        name: "@dev/7",
        pid: 5102,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5100,
        idToken: "token-g3",
        filterMode: "focus",
      }),
    )

    expect(adapter.sessionId).toBe(bootstrap.sessionId)
    expect(bootstrapSocket.destroyedByDispatcher).toBe(false)
    expect(adapterSocket.destroyedByDispatcher).toBe(false)
    expect(harness.supersededEvents("@dev/7")).toEqual([])
    expect(sessionRow(harness, bootstrap.sessionId)).toEqual({
      launch_id: "sid-dev7@3",
      launch_parent_pid: 5100,
      identity_sid: "sid-dev7",
      filter_mode: "focus",
      identity_gen: 3,
      verified_id_token: fixtureToken("token-g3"),
    })
  })

  it("a verified verdict without gen, from a sender that sent no launch id, refuses by name", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-nogen")
    expect(
      parseError(
        await harness.register("conn-nogen", {
          name: "@dev/7",
          pid: 5201,
          project: "/tmp/p",
          launchParentPid: 5200,
          idToken: "token-nogen",
        }),
      ),
    ).toMatchObject({
      code: -32003,
      message: expect.stringContaining(
        "proves no usable instance — carries no usable gen (gen=null); the daemon cannot key this session",
      ),
      data: { kind: "identity-verdict-without-gen" },
    })
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@dev/7'").get()).toEqual({ n: 0 })
  })

  // 29686 generation half (@cto ruling 4 of 43f630c5, his cdeab187 item 2): this token keyed the session, so the
  // client was never allowed to send a launch id. A gen the daemon cannot USE must refuse by name: with only the
  // `verifiedGen === null` test the daemon composed `sid-dev7@-1` and registered a session on it.
  it("an unusable gen from a verified token refuses by name, and registers nothing", async () => {
    const harness = createDispatcherHarness({
      identityVerifier: {
        ...identityVerifier,
        verify: async (): Promise<IdentityVerdict> => ({
          result: "verified",
          actor: "@dev/7",
          sid: "sid-dev7",
          gen: -1,
        }),
      },
    })
    cleanup = harness.dispose
    harness.addPendingClient("conn-badgen")
    expect(
      parseError(
        await harness.register("conn-badgen", {
          name: "@dev/7",
          pid: 5301,
          project: "/tmp/p",
          launchParentPid: 5300,
          idToken: "token-g3",
        }),
      ),
    ).toMatchObject({
      code: -32003,
      message: expect.stringContaining(
        "proves no usable instance — Tribe instance generation -1 must be a non-negative safe integer",
      ),
      data: { kind: "identity-verdict-without-gen" },
    })
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@dev/7'").get()).toEqual({ n: 0 })
  })

  // 29686 B3 (@cto, combined REVISE): the defect must be `formatInstanceId`'s OWN cause. The predicate it replaces
  // asked only whether the sid contained `@`, so a sid the one spelling refuses for WHITESPACE or `#` was reported as
  // a bad GENERATION — a diagnostic lying about its own cause, and sending a reader to the verifier's gen.
  it("a sid the one spelling refuses is named by its own cause, never as a bad generation", async () => {
    const harness = createDispatcherHarness({
      identityVerifier: {
        ...identityVerifier,
        verify: async (): Promise<IdentityVerdict> => ({
          result: "verified",
          actor: "@dev/7",
          sid: "sid dev7",
          gen: 3,
        }),
      },
    })
    cleanup = harness.dispose
    harness.addPendingClient("conn-badsid")
    const refusal = parseError(
      await harness.register("conn-badsid", {
        name: "@dev/7",
        pid: 5401,
        project: "/tmp/p",
        launchParentPid: 5400,
        idToken: "token-g3",
      }),
    )

    expect(refusal).toMatchObject({
      code: -32003,
      message: expect.stringContaining(
        "proves no usable instance — Tribe instance session id must be a non-empty string without whitespace or #",
      ),
      data: { kind: "identity-verdict-without-gen" },
    })
    expect(refusal.message).not.toContain("carries no usable gen")
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@dev/7'").get()).toEqual({ n: 0 })
  })

  // 29686 B3 (@cto, combined REVISE): `provenInstanceId` also CATCHES that throw, on the arms that record the instance
  // a verdict proved. A verified verdict is constrained only to a non-empty sid (`checkedVerdict`), so a sid carrying
  // `@` reaches the join; the record must then carry NO launch, and the caller must still get a refusal it can read
  // rather than a throw out of the register path.
  it("a sid the one spelling refuses still refuses by name and records no launch", async () => {
    const verdictsByToken: Record<string, IdentityVerdict> = {
      "token-dev7": { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 },
      "token-at-sid": { result: "verified", actor: "@dev/7", sid: "sid@dev7", gen: 3 },
    }
    const harness = createDispatcherHarness({
      identityVerifier: {
        path: "/stub/identity-verifier.ts",
        suppliesGen: true,
        verify: async (token: string): Promise<IdentityVerdict> => {
          const verdict = verdictsByToken[token]
          if (verdict === undefined) throw new Error(`stub has no verdict for ${token}`)
          return verdict
        },
      },
    })
    cleanup = harness.dispose
    harness.addPendingClient("conn-seat")
    parseResult<RegisterResult>(
      await harness.register("conn-seat", {
        name: "@dev/7",
        pid: 5501,
        project: "/tmp/p",
        launchParentPid: 5500,
        idToken: "token-dev7",
      }),
    )
    const seatRow = (
      harness.db.prepare("SELECT id FROM sessions WHERE name = '@dev/7' ORDER BY updated_at DESC").get() as {
        id: string
      }
    ).id

    harness.addPendingClient("conn-at-sid")
    const refusal = parseError(
      await harness.register("conn-at-sid", {
        name: "@dev/7",
        pid: 5502,
        project: "/tmp/p",
        launchId: "other-launch",
        launchParentPid: 5500,
        idToken: "token-at-sid",
      }),
    )

    // Reverting the catch in `provenInstanceId` makes `formatInstanceId` throw out of this register instead.
    expect(refusal).toMatchObject({ code: -32003, data: { kind: "identity-mismatch" } })
    expect(harness.registry.getRegisterRefusal(seatRow)).toMatchObject({
      kind: "identity-mismatch",
      launch_id: null,
      pid: 5502,
    })
  })

  // 25074 3c-2b forward fix (@cto 95c2be2d): the client never omits a launch id it was given, and the daemon decides
  // the keying from the one register that carries both.
  it("(a) a verified token with gen keys sid@gen even beside a launch id whose provider part is its sid", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-both")
    const registered = parseResult<RegisterResult & { launchId?: string }>(
      await harness.register("conn-both", {
        name: "@dev/7",
        pid: 5301,
        project: "/tmp/p",
        launchId: "sid-dev7::%40dev%2F7",
        launchParentPid: 5300,
        idToken: "token-g3",
      }),
    )
    expect(registered.launchId).toBe("sid-dev7@3")
    expect(sessionRow(harness, registered.sessionId)).toMatchObject({
      launch_id: "sid-dev7@3",
      identity_sid: "sid-dev7",
    })
  })

  // 25074 P1 (@chief 2e492d1c): a hab job's environment carries its persona launch id `<svc>:<occurrence>::<svc>`,
  // while its verified session is keyed `<svc>:<occurrence>@<gen>`. The one-shot send resolves its caller by that
  // launch id, so the verified range is over the provider part, or every scheduled job's page is refused.
  it("a hab job's verified session resolves by the persona launch id its environment carries", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const launchId = "state-checkout-sync:1790263588867::state-checkout-sync"
    harness.addPendingClient("conn-job")
    const registered = parseResult<RegisterResult & { launchId?: string }>(
      await harness.register("conn-job", {
        name: "state-checkout-sync",
        pid: 5351,
        project: "/tmp/p",
        launchId,
        launchParentPid: 5350,
        idToken: "token-job",
      }),
    )
    expect(registered.launchId).toBe("state-checkout-sync:1790263588867@0")
    for (const params of [
      { launch_id: launchId, id_token: "token-job" },
      { launch_id: launchId, persona: "state-checkout-sync", id_token: "token-job" },
    ]) {
      expect(
        parseResult<{ session: string; launch_id: string }>(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: `job-inbox-${params.persona ?? "bare"}`,
              method: "cli_inbox_status_by_launch_v1",
              params,
            },
            "conn-status",
          ),
        ),
      ).toMatchObject({ session: "state-checkout-sync", launch_id: "state-checkout-sync:1790263588867@0" })
    }
  })

  it("(a) a verified token beside a launch id of another sid is refused by name, and nothing registers", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-mismatch")
    const refused = parseError(
      await harness.register("conn-mismatch", {
        name: "@dev/7",
        pid: 5311,
        project: "/tmp/p",
        launchId: "sid-other::%40dev%2F7",
        launchParentPid: 5310,
        idToken: "token-g3",
      }),
    )
    expect(refused).toMatchObject({
      code: -32003,
      data: { kind: "identity-mismatch", launch_id: "sid-other::%40dev%2F7", sid: "sid-dev7" },
    })
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@dev/7'").get()).toEqual({ n: 0 })
  })

  it("a verified token without gen beside its own launch id keeps that launch identity", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-legacy")
    const registered = parseResult<RegisterResult>(
      await harness.register("conn-legacy", {
        name: "@dev/7",
        pid: 5301,
        project: "/tmp/p",
        launchId: "sid-dev7::%40dev%2F7",
        launchParentPid: 5300,
        idToken: "token-nogen",
      }),
    )
    expect(sessionRow(harness, registered.sessionId)).toMatchObject({
      launch_id: "sid-dev7::%40dev%2F7",
      identity_sid: "sid-dev7",
    })
  })

  // @cto ab05bc5c dropped 95c2be2d's (b): hab's job and controller tokens verify to no sid (they were refused -32602,
  // after verification), so the launch id the client now always sends is their whole cure. A fault stays a refusal,
  // so an adapter keeps retrying until its token verifies (P2-A).
  it("an undecided token is refused as a verifier fault even beside a launch id; nothing registers", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    vi.spyOn(console, "error").mockImplementation(() => {})
    harness.addPendingClient("conn-undecided")
    expect(
      parseError(
        await harness.register("conn-undecided", {
          name: "@dev/7",
          pid: 5321,
          project: "/tmp/p",
          launchId: "sid-dev7::%40dev%2F7",
          launchParentPid: 5320,
          idToken: "token-undecided",
        }),
      ),
    ).toMatchObject({ code: -32003, data: { kind: "identity-verifier-fault" } })
    expect(harness.db.prepare("SELECT count(*) AS n FROM sessions WHERE name = '@dev/7'").get()).toEqual({ n: 0 })
  })

  it("a token that verifies to no sid beside a launch id registers on that launch id: hab's jobs and controller", async () => {
    const harness = createDispatcherHarness({
      identityVerifier: { ...identityVerifier, verify: async () => ({ result: "absent" }) as IdentityVerdict },
    })
    cleanup = harness.dispose
    harness.addPendingClient("conn-job")
    const registered = parseResult<RegisterResult & { launchId?: string }>(
      await harness.register("conn-job", {
        name: "state-checkout-sync",
        pid: 5351,
        project: "/tmp/p",
        launchId: "job-launch-7",
        launchParentPid: 5350,
        idToken: "hab-job-token",
      }),
    )
    expect(registered.launchId).toBe("job-launch-7")
    expect(sessionRow(harness, registered.sessionId)).toMatchObject({ launch_id: "job-launch-7", identity_sid: null })
  })

  it("(c) a contradicted token is refused whatever launch id it carries", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-dead")
    expect(
      parseError(
        await harness.register("conn-dead", {
          name: "@dev/7",
          pid: 5331,
          project: "/tmp/p",
          launchId: "sid-dev7::%40dev%2F7",
          launchParentPid: 5330,
          idToken: "token-dead",
        }),
      ),
    ).toMatchObject({ code: -32003, data: { kind: "identity-contradicted" } })
  })

  it("(d) an undecided token with no launch id is still refused as a verifier fault", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    vi.spyOn(console, "error").mockImplementation(() => {})
    harness.addPendingClient("conn-nolaunch")
    expect(
      parseError(
        await harness.register("conn-nolaunch", {
          name: "@dev/7",
          pid: 5341,
          project: "/tmp/p",
          launchParentPid: 5340,
          idToken: "token-hab-job",
        }),
      ),
    ).toMatchObject({ code: -32003, data: { kind: "identity-verifier-fault" } })
  })

  it("a higher generation of the same seat is the successor takeover, and the holder is told", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const holderSocket = harness.addPendingClient("conn-g3")
    parseResult<RegisterResult>(
      await harness.register("conn-g3", {
        name: "@dev/7",
        pid: 5401,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5400,
        idToken: "token-g3",
      }),
    )
    harness.addPendingClient("conn-g4")
    const successor = parseResult<RegisterResult>(
      await harness.register("conn-g4", {
        name: "@dev/7",
        pid: 5411,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5410,
        idToken: "token-g4",
      }),
    )

    expect(holderSocket.destroyedByDispatcher).toBe(true)
    expect(harness.supersededEvents("@dev/7")).toEqual([expect.objectContaining({ old_pid: 5401, new_pid: 5411 })])
    expect(sessionRow(harness, successor.sessionId)).toMatchObject({ launch_id: "sid-dev7@4" })
  })

  it("a lower generation of the same seat is refused as stale by name, and the holder is untouched", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const holderSocket = harness.addPendingClient("conn-g3")
    parseResult<RegisterResult>(
      await harness.register("conn-g3", {
        name: "@dev/7",
        pid: 5501,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5500,
        idToken: "token-g3",
      }),
    )
    harness.addPendingClient("conn-g2")
    expect(
      parseError(
        await harness.register("conn-g2", {
          name: "@dev/7",
          pid: 5491,
          project: "/tmp/p",
          takeover: true,
          launchParentPid: 5490,
          idToken: "token-g2",
        }),
      ),
    ).toMatchObject({
      code: -32003,
      message: expect.stringContaining("generation 2 is older than the live holder's generation 3"),
      data: { kind: "foreign-identity-transport", reason: "identity-generation-stale" },
    })
    expect(holderSocket.destroyedByDispatcher).toBe(false)
    expect(harness.supersededEvents("@dev/7")).toEqual([])
  })

  // 25074 3c-2b (@cto def441bf): a bootstrap with a syntactically readable token that the verifier could not read
  // registered on its claimed name under its launch
  // id, which is the Hab session id, `<sid>::<persona>`. The same seat's token-only adapter (keyed `<sid>@<gen>`) promotes that
  // session in place: the token's sid IS that launch's provider part and both carry the launcher pid.
  const fallbackBootstrap = async (
    harness: ReturnType<typeof createDispatcherHarness>,
    launchId: string,
    launchParentPid: number,
  ) => {
    const socket = harness.addPendingClient("conn-bootstrap")
    const registered = await seedLegacyClaim(harness, "conn-bootstrap", {
      name: "@dev/7",
      pid: launchParentPid,
      project: "/tmp/p",
      takeover: true,
      launchId,
      launchParentPid,
    })
    return { socket, registered }
  }
  const promotions = (harness: ReturnType<typeof createDispatcherHarness>) =>
    (
      harness.db
        .prepare("SELECT content FROM messages WHERE type = 'event.session.identity-promoted' ORDER BY ts ASC")
        .all() as Array<{ content: string }>
    ).map((row) => JSON.parse(row.content) as Record<string, unknown>)

  it.each(["live", "inactive", "inactive-old-row"] as const)(
    "a token-only adapter promotes its own fallback bootstrap in place (%s)",
    async (state) => {
      const harness = createDispatcherHarness({ identityVerifier })
      cleanup = harness.dispose
      const parent = state === "live" ? 5600 : process.pid
      const bootstrap = await fallbackBootstrap(harness, "sid-dev7::%40dev%2F7", parent)
      if (state !== "live") harness.dropClient("conn-bootstrap")
      if (state === "inactive-old-row") {
        harness.db
          .prepare("UPDATE sessions SET launch_parent_start_time = NULL WHERE id = ?")
          .run(bootstrap.registered.sessionId)
      }
      harness.addPendingClient("conn-adapter")
      const adapter = parseResult<RegisterResult>(
        await harness.register("conn-adapter", {
          name: "@dev/7",
          pid: 5602,
          project: "/tmp/p",
          takeover: true,
          launchParentPid: parent,
          idToken: "token-g3",
        }),
      )

      expect(adapter.sessionId).toBe(bootstrap.registered.sessionId)
      expect(bootstrap.socket.destroyedByDispatcher).toBe(false)
      expect(harness.supersededEvents("@dev/7")).toEqual([])
      expect(sessionRow(harness, adapter.sessionId)).toMatchObject({
        launch_id: "sid-dev7@3",
        launch_parent_pid: parent,
        identity_sid: "sid-dev7",
      })
      expect(promotions(harness)).toEqual([
        expect.objectContaining({
          name: "@dev/7",
          sid: "sid-dev7",
          gen: 3,
          parent_pid: parent,
          from_launch_id: "sid-dev7::%40dev%2F7",
          transport_class: "bootstrap-fallback-promoted",
        }),
      ])
    },
  )

  // @failure An inactive claimed row is promoted without its own verified SID/name/parent, or a verified row is adopted as claimed.
  // @level l2 @consumer Reboot promotion retains the original authority fences (33946).
  it.each(["tokenless", "contradicted", "undecided", "foreign-sid", "foreign-parent", "verified-holder"] as const)(
    "does not promote a persisted bootstrap for %s",
    async (mode) => {
      const verifier = {
        ...identityVerifier,
        verify: async (token: string): Promise<IdentityVerdict> => {
          if (token === "token-wait") return { result: "undecided", reason: "bounded probe still running" }
          if (token === "token-other") return { result: "verified", actor: "@dev/7", sid: "sid-other", gen: 3 }
          return identityVerifier.verify(token)
        },
      }
      const harness = createDispatcherHarness({ identityVerifier: verifier })
      cleanup = harness.dispose
      const bootstrap = await fallbackBootstrap(harness, "sid-dev7::%40dev%2F7", process.pid)
      harness.dropClient("conn-bootstrap")
      if (mode === "verified-holder") {
        harness.db
          .prepare("UPDATE sessions SET identity_sid = 'sid-dev7', identity_gen = 3 WHERE id = ?")
          .run(bootstrap.registered.sessionId)
      }
      const before = sessionRow(harness, bootstrap.registered.sessionId)
      harness.addPendingClient("conn-refused")
      const token =
        mode === "tokenless"
          ? undefined
          : mode === "contradicted"
            ? "token-dead"
            : mode === "undecided"
              ? "token-wait"
              : mode === "foreign-sid"
                ? "token-other"
                : "token-g3"
      const refusal = parseError(
        await harness.register("conn-refused", {
          name: "@dev/7",
          pid: process.pid,
          project: "/tmp/p",
          launchId: mode === "foreign-sid" ? undefined : "sid-dev7::%40dev%2F7",
          launchParentPid: mode === "foreign-parent" ? process.ppid : process.pid,
          idToken: token,
        }),
      )
      if (mode === "tokenless") expect(refusal).toMatchObject({ data: { kind: "identity-token-missing" } })
      else if (mode === "contradicted") expect(refusal).toMatchObject({ data: { kind: "identity-contradicted" } })
      else if (mode === "undecided") expect(refusal).toMatchObject({ data: { kind: "identity-undecided" } })
      else {
        expect(refusal).toMatchObject({
          code: -32000,
          message: expect.stringContaining("belongs to launch sid-dev7::%40dev%2F7"),
        })
      }
      expect(sessionRow(harness, bootstrap.registered.sessionId)).toEqual(before)
      expect(promotions(harness)).toEqual([])
    },
  )

  // @failure A recycled parent PID promotes the old context instead of taking the existing parent-gone path.
  // @level l2 @consumer The stored kernel birth fences both live and inactive claimed promotion (33946).
  it.skipIf(readProcessStartTime(process.pid) === "unsupported").each(["live", "inactive"] as const)(
    "does not adopt a claimed row with a mismatched parent birth (%s)",
    async (state) => {
      const harness = createDispatcherHarness({ identityVerifier })
      cleanup = harness.dispose
      const bootstrap = await fallbackBootstrap(harness, "sid-dev7::%40dev%2F7", process.pid)
      harness.db
        .prepare("UPDATE sessions SET launch_parent_start_time = 'another-birth' WHERE id = ?")
        .run(bootstrap.registered.sessionId)
      if (state === "inactive") harness.dropClient("conn-bootstrap")
      harness.addPendingClient("conn-birth")
      const registered = parseResult<RegisterResult>(
        await harness.register("conn-birth", {
          name: "@dev/7",
          pid: process.pid + 1,
          project: "/tmp/p",
          launchParentPid: process.pid,
          idToken: "token-g3",
        }),
      )
      expect(registered.sessionId).not.toBe(bootstrap.registered.sessionId)
      expect(promotions(harness)).toEqual([])
    },
  )

  // 25074 08:06 PDT outage: a daemon restarted WITHOUT the verifier inherits authority rows a verifier daemon keyed
  // `<sid>@<gen>`. The seat's tokenless re-register presents `<sid>::<persona>`; it must read as the same provider
  // launch and reuse its row, or a flag-off restart refuses the whole fleet as foreign identities.
  it("a flag-off daemon re-registers a seat whose authority row a verifier daemon keyed sid@gen", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const previous = await fallbackBootstrap(harness, "sid-dev7::%40dev%2F7", 5670)
    harness.db
      .prepare("UPDATE sessions SET launch_id = ? WHERE id = ?")
      .run("sid-dev7@3", previous.registered.sessionId)
    harness.dropClient("conn-bootstrap")

    const again = await fallbackBootstrap(harness, "sid-dev7::%40dev%2F7", 5670)
    expect(again.registered.sessionId).toBe(previous.registered.sessionId)
  })

  it("(e) an adapter sending its token AND its projected launch id still promotes its own fallback bootstrap", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const bootstrap = await fallbackBootstrap(harness, "sid-dev7::%40dev%2F7", 5660)
    harness.addPendingClient("conn-adapter")
    const adapter = parseResult<RegisterResult>(
      await harness.register("conn-adapter", {
        name: "@dev/7",
        pid: 5662,
        project: "/tmp/p",
        takeover: true,
        launchId: "sid-dev7::%40dev%2F7",
        launchParentPid: 5660,
        idToken: "token-g3",
      }),
    )

    expect(adapter.sessionId).toBe(bootstrap.registered.sessionId)
    expect(harness.supersededEvents("@dev/7")).toEqual([])
    expect(sessionRow(harness, adapter.sessionId)).toMatchObject({ launch_id: "sid-dev7@3", identity_sid: "sid-dev7" })
    expect(promotions(harness)).toEqual([expect.objectContaining({ transport_class: "bootstrap-fallback-promoted" })])
  })

  it("a same-sid holder under another launcher pid is a previous generation: displaced and told, not promoted", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const previous = await fallbackBootstrap(harness, "sid-dev7::%40dev%2F7", 5700)
    harness.addPendingClient("conn-adapter")
    const adapter = parseResult<RegisterResult>(
      await harness.register("conn-adapter", {
        name: "@dev/7",
        pid: 5712,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5710,
        idToken: "token-g3",
      }),
    )

    expect(adapter.sessionId).not.toBe(previous.registered.sessionId)
    expect(previous.socket.destroyedByDispatcher).toBe(true)
    expect(harness.supersededEvents("@dev/7")).toEqual([expect.objectContaining({ old_pid: 5700, new_pid: 5712 })])
    expect(promotions(harness)).toEqual([])
  })

  it("a token-only adapter whose sid is not the fallback holder's launch takes over as before", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const other = await fallbackBootstrap(harness, "sid-other::%40dev%2F7", 5800)
    harness.addPendingClient("conn-adapter")
    parseResult<RegisterResult>(
      await harness.register("conn-adapter", {
        name: "@dev/7",
        pid: 5802,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5800,
        idToken: "token-g3",
      }),
    )

    expect(other.socket.destroyedByDispatcher).toBe(true)
    expect(harness.supersededEvents("@dev/7")).toHaveLength(1)
    expect(promotions(harness)).toEqual([])
  })

  // 25074 P3 (review-adhoc5 8fdd03db, Arm F3): a verified holder is judged by 3c-2a's fence, never promoted
  // in place like a fallback bootstrap.
  it("a verified holder at gen N, then a register at gen N or lower under the same launcher, is refused, not promoted", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const holderSocket = harness.addPendingClient("conn-holder")
    parseResult<RegisterResult>(
      await harness.register("conn-holder", {
        name: "@dev/7",
        pid: 5901,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5900,
        idToken: "token-g3",
      }),
    )
    harness.addPendingClient("conn-lower")
    const refused = parseError(
      await harness.register("conn-lower", {
        name: "@dev/7",
        pid: 5902,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5900,
        idToken: "token-g2",
      }),
    )
    expect(refused).toMatchObject({
      code: -32003,
      data: { kind: "foreign-identity-transport", reason: "identity-generation-stale" },
    })
    expect(holderSocket.destroyedByDispatcher).toBe(false)
    expect(promotions(harness)).toEqual([])

    // Arm F3 witness: a verified holder under its launch id is never promoted by a token register
    // from the same launcher PID, even when its provider launch matches the token sid.
    const legacyHolderSocket = harness.addPendingClient("conn-legacy-holder")
    const legacy = parseResult<RegisterResult>(
      await harness.register("conn-legacy-holder", {
        name: "@dev/7",
        pid: 5911,
        project: "/tmp/p",
        takeover: true,
        launchId: "sid-dev7::%40dev%2F7",
        launchParentPid: 5910,
        idToken: "token-nogen",
      }),
    )
    harness.addPendingClient("conn-legacy-token")
    const tokenClient = parseResult<RegisterResult>(
      await harness.register("conn-legacy-token", {
        name: "@dev/7",
        pid: 5912,
        project: "/tmp/p",
        takeover: true,
        launchParentPid: 5910,
        idToken: "token-g3",
      }),
    )
    expect(tokenClient.sessionId).not.toBe(legacy.sessionId)
    expect(legacyHolderSocket.destroyedByDispatcher).toBe(true)
    expect(promotions(harness)).toEqual([])
  })

  it("health's identity facet says whether the loaded verifier supplies gen", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const result = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.health", {}))
    const health = JSON.parse(result.content[0]!.text) as { identity: { verifier: string; supplies_gen: boolean } }
    expect(health.identity).toMatchObject({ verifier: "/stub/identity-verifier.ts", supplies_gen: true })
  })
})

// 25074 3b — a one-shot caller's authority is its launch's identity token. The capability projection and the
// resolution move together, so a verified seat reads its own canonical inbox by token.
// Launch registration separately certifies the register exchange and its delivery acknowledgement.
describe("one-shot session authority by identity token (25074 3b)", () => {
  const identityVerifier = {
    path: "/stub/identity-verifier.ts",
    suppliesGen: false,
    verify: async (token: string): Promise<IdentityVerdict> => {
      if (token === "token-dev7") return { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 }
      if (token === "token-dev8") return { result: "verified", actor: "@dev/8", sid: "sid-dev8", gen: 1 }
      if (token === "token-dead") return { result: "contradicted", reason: "instance-is-live: not live" }
      if (token === "token-undecided") {
        throw new Error("the liveness of @dev/9 sid-dev9@2 is undecided (seat-starting: no transport yet); retry")
      }
      return { result: "unreadable", reason: "malformed token" }
    },
  }
  const selfInbox = (harness: ReturnType<typeof createDispatcherHarness>, credentials: Record<string, unknown>) =>
    harness.request("cli_self_inbox_v1", { ...credentials, limit: 5, peek: true })

  it("a verified seat reads its own inbox and pending by token alone, and members says so", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-seat")
    parseResult<RegisterResult>(
      await harness.register("conn-seat", {
        name: "@dev/7",
        pid: 4601,
        project: "/tmp/p",
        launchParentPid: 4600,
        idToken: "token-dev7",
      }),
    )

    parseResult(await selfInbox(harness, { authority: null, idToken: "token-dev7" }))
    parseResult(await harness.request("cli_session_pending_read_v1", { authority: null, idToken: "token-dev7" }))
    const members = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.members", {}))
    const row = (
      JSON.parse(members.content[0]!.text) as {
        sessions: Array<{ name: string; mailbox_read_capability: { state: string; reason: string } }>
      }
    ).sessions.find((session) => session.name === "@dev/7")
    expect(row?.mailbox_read_capability).toMatchObject({ state: "available", reason: "self-mailbox-authority-token" })
  })

  // 27519 (@cto 1c688dbc) — `tribe fetch` is the MCP fetch handler's SNAPSHOT
  // lookups behind a one-shot CLI. The token resolves the caller's session; the
  // boundary forbids identity self-assertion, refuses the selector-less default
  // drain (the live read is `tribe inbox`), refuses advance, and never moves the
  // mailbox cursor.
  it("a verified seat runs read-only snapshot lookups, and the RPC refuses identity, default, and advance", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-fetch-seat")
    parseResult<RegisterResult>(
      await harness.register("conn-fetch-seat", {
        name: "@dev/7",
        pid: 4701,
        project: "/tmp/p",
        launchParentPid: 4700,
        idToken: "token-dev7",
      }),
    )
    const cursor = (): number =>
      (
        harness.db.prepare("SELECT last_inbox_pull_seq FROM sessions WHERE name = '@dev/7'").get() as {
          last_inbox_pull_seq: number
        } | null
      )?.last_inbox_pull_seq ?? 0

    const before = cursor()
    const fetched = parseResult<{ content: Array<{ text: string }> }>(
      await harness.request("cli_session_fetch_read_v1", { authority: null, idToken: "token-dev7", since: 0 }),
    )
    const payload = JSON.parse(fetched.content[0]!.text) as { events?: unknown[]; cursor?: number }
    expect(Array.isArray(payload.events)).toBe(true)
    expect(typeof payload.cursor).toBe("number")
    expect(cursor()).toBe(before)

    // Condition 1 (@cto 1c688dbc): a topics-only read is the one snapshot
    // selector whose read-only behaviour lives in the DEFAULT branch
    // (topicsAreSnapshot builds no attention projection and leaves
    // shouldAdvance false). Assert BOTH cursors stay put and no attention is
    // returned, so a topics scan can never be mistaken for checking the inbox.
    const mailboxCursor = (): number =>
      (
        harness.db.prepare("SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = '@dev/7'").get() as {
          last_actionable_seq: number
        } | null
      )?.last_actionable_seq ?? 0
    const mailboxBefore = mailboxCursor()
    const ambientBefore = cursor()
    const topicsRead = parseResult<{ content: Array<{ text: string }> }>(
      await harness.request("cli_session_fetch_read_v1", {
        authority: null,
        idToken: "token-dev7",
        topics: ["github:*"],
      }),
    )
    const topicsPayload = JSON.parse(topicsRead.content[0]!.text) as { attention?: unknown; events?: unknown[] }
    expect(topicsPayload.attention).toBeUndefined()
    expect(Array.isArray(topicsPayload.events)).toBe(true)
    expect(mailboxCursor()).toBe(mailboxBefore)
    expect(cursor()).toBe(ambientBefore)

    // The default drain is refused by name, not run against a placeholder.
    expect(
      parseError(await harness.request("cli_session_fetch_read_v1", { authority: null, idToken: "token-dev7" })),
    ).toMatchObject({ code: -32602, message: expect.stringContaining("snapshot selector") })

    // No cursor-moving or acknowledgement knob crosses the RPC boundary.
    expect(
      parseError(
        await harness.request("cli_session_fetch_read_v1", {
          authority: null,
          idToken: "token-dev7",
          since: 0,
          advance: true,
        }),
      ),
    ).toMatchObject({ code: -32602, message: expect.stringContaining("snapshot-only") })

    // Identity self-assertion cannot pick another seat's mailbox.
    expect(
      parseError(
        await harness.request("cli_session_fetch_read_v1", {
          authority: null,
          idToken: "token-dev7",
          with: "@dev/8",
          session: "@dev/8",
        }),
      ),
    ).toMatchObject({ code: -32602, message: expect.stringContaining("identity and owner overrides are forbidden") })
  })

  // 29947 — the older bound must survive the AUTHENTICATED path. The handler
  // fixture and the canned CLI fixture both bypass this adapter, so the
  // regression lives here: before-only is a selector on its own, and beside a
  // sibling selector it must still bound the read rather than silently drop.
  it("a before-bounded snapshot read reaches older rows through the authenticated RPC (29947)", async () => {
    const seeded: number[] = []
    const harness = createDispatcherHarness({ identityVerifier }, (ctx) => {
      for (let n = 1; n <= 5; n += 1) {
        const sent = sendMessage(
          ctx,
          "@dev/7",
          `OLDER-${n}`,
          "notify",
          undefined,
          undefined,
          "direct",
          {},
          {},
          { sender: "@chief" },
        )
        seeded.push(sent.rowid)
      }
    })
    cleanup = harness.dispose
    harness.addPendingClient("conn-fetch-before")
    parseResult<RegisterResult>(
      await harness.register("conn-fetch-before", {
        name: "@dev/7",
        pid: 4801,
        project: "/tmp/p",
        launchParentPid: 4800,
        idToken: "token-dev7",
      }),
    )
    const cursor = (): number =>
      (
        harness.db.prepare("SELECT last_inbox_pull_seq FROM sessions WHERE name = '@dev/7'").get() as {
          last_inbox_pull_seq: number
        } | null
      )?.last_inbox_pull_seq ?? 0
    const cursorBefore = cursor()
    const readPage = async (params: Record<string, unknown>) => {
      const reply = parseResult<{ content: Array<{ text: string }> }>(
        await harness.request("cli_session_fetch_read_v1", { authority: null, idToken: "token-dev7", ...params }),
      )
      return JSON.parse(reply.content[0]!.text) as {
        events: Array<{ rowid: number }>
        has_more?: boolean
        next?: { before: number } | { since: number } | null
      }
    }
    const rowids = async (params: Record<string, unknown>) =>
      (await readPage(params)).events.map((event) => event.rowid)

    expect(seeded).toHaveLength(5)
    const [a, b, c, d, e] = seeded

    // before-only is a selector: it must not be refused as selectorless.
    expect(await rowids({ before: c, limit: 10 })).toEqual([a, b])

    // Beside a sibling selector the bound must still apply. Without forwarding,
    // this call answered the newest page and silently ignored `before`.
    expect(await rowids({ from: "@chief", limit: 10, before: c })).toEqual([a, b])
    expect(await rowids({ from: "@chief", limit: 2 })).toEqual([d, e])
    expect(await rowids({ from: "@chief", limit: 2, before: d })).toEqual([b, c])

    // 30865: pin actual CLI-dispatcher/MCP parity. A canned CLI response
    // cannot catch this adapter dropping canonical continuation metadata.
    const params = { from: "@chief", limit: 2 }
    const page = await readPage(params)
    expect(page).toMatchObject({ has_more: true, next: { before: d } })
    const mcp = parseResult<{ content: Array<{ text: string }> }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "mcp-history", method: "tribe.fetch", params },
        "conn-fetch-before",
      ),
    )
    expect(JSON.parse(mcp.content[0]!.text)).toEqual(page)
    expect(await readPage({ from: "@chief", before: c, limit: 2 })).toMatchObject({ has_more: false, next: null })
    expect(await readPage({ from: "@chief", since: a, before: e, limit: 1 })).toMatchObject({
      has_more: true,
      next: { since: b },
    })

    // Still snapshot-only: no cursor moved.
    expect(cursor()).toBe(cursorBefore)
  })

  // 28402 — a PRESENT but EMPTY selector is not an absent one. `topics: []`,
  // `ids: []`, `from: ""`, `to: ""` and `with: ""` used to fall through to the
  // DEFAULT drain branch, which ACKNOWLEDGES: it advanced the mailbox cursor and
  // touched the attention-read stamp, so a fresh unread verdict disappeared from
  // the seat's unread view. Every empty shape is refused by name and leaves the
  // session cursor, the mailbox cursor and the attention stamp where they were.
  it("refuses an empty snapshot selector by name and leaves unread state intact (#28402)", async () => {
    const harness = createDispatcherHarness({ identityVerifier }, (ctx) => {
      sendMessage(
        ctx,
        "@dev/7",
        "EMPTY-SELECTOR-VERDICT",
        "verdict",
        undefined,
        undefined,
        "direct",
        {},
        {},
        { sender: "@chief" },
      )
    })
    cleanup = harness.dispose
    harness.addPendingClient("conn-empty-selector")
    parseResult<RegisterResult>(
      await harness.register("conn-empty-selector", {
        name: "@dev/7",
        pid: 4811,
        project: "/tmp/p",
        launchParentPid: 4810,
        idToken: "token-dev7",
      }),
    )
    const readState = (): { session: number; mailbox: number; attention: number | null } => ({
      session:
        (
          harness.db.prepare("SELECT last_inbox_pull_seq FROM sessions WHERE name = '@dev/7'").get() as {
            last_inbox_pull_seq: number
          } | null
        )?.last_inbox_pull_seq ?? 0,
      mailbox:
        (
          harness.db.prepare("SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = '@dev/7'").get() as {
            last_actionable_seq: number
          } | null
        )?.last_actionable_seq ?? 0,
      attention:
        (
          harness.db.prepare("SELECT last_attention_read_at FROM mailbox_cursors WHERE recipient = '@dev/7'").get() as {
            last_attention_read_at: number | null
          } | null
        )?.last_attention_read_at ?? null,
    })

    let refused = 0
    for (const selector of [{ topics: [] }, { ids: [] }, { from: "" }, { to: "" }, { with: "" }]) {
      const before = readState()
      expect(
        parseError(
          await harness.request("cli_session_fetch_read_v1", { authority: null, idToken: "token-dev7", ...selector }),
        ),
      ).toMatchObject({ code: -32602, message: expect.stringContaining("empty selector") })
      refused++
      expect(readState()).toEqual(before)
    }
    expect(refused).toBe(5)

    // The CANONICAL MCP read keeps its existing semantics (review 2026-10-09):
    // a registered seat's own model read is not the snapshot-only CLI/RPC
    // capability, so an empty unused field there is inert, not a refusal.
    // `{since: 0, topics: []}` is a valid read-only history call: it returns the
    // window and leaves the session cursor, the mailbox cursor and the attention
    // stamp untouched.
    const mcpFetch = (params: Record<string, unknown>): Promise<string> =>
      harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "mcp-fetch-empty-selector", method: "tribe.fetch", params },
        "conn-empty-selector",
      )

    const historyBefore = readState()
    const history = parseResult<{ content: Array<{ text: string }> }>(await mcpFetch({ since: 0, topics: [] }))
    expect(history.content[0]!.text).toContain("EMPTY-SELECTOR-VERDICT")
    expect((JSON.parse(history.content[0]!.text) as { attention?: unknown }).attention).toBeUndefined()
    expect(readState()).toEqual(historyBefore)

    // Nothing acknowledged yet: the fresh verdict is still the seat's unread row.
    const inbox = parseResult<{ content: Array<{ text: string }> }>(
      await harness.request("cli_self_inbox_v1", { authority: null, idToken: "token-dev7", limit: 5, peek: true }),
    )
    expect(inbox.content[0]!.text).toContain("EMPTY-SELECTOR-VERDICT")
    expect(readState().mailbox).toBe(0)

    // And `{topics: []}` on the canonical MCP read is still the ordinary default
    // drain: it returns the unread verdict under attention and advances the
    // mailbox — the shape a registered seat's own model read relies on.
    const drained = parseResult<{ content: Array<{ text: string }> }>(await mcpFetch({ topics: [] }))
    const drainedPayload = JSON.parse(drained.content[0]!.text) as { attention?: unknown }
    expect(drainedPayload.attention).toBeDefined()
    expect(drained.content[0]!.text).toContain("EMPTY-SELECTOR-VERDICT")
    expect(readState().mailbox).toBeGreaterThan(0)
  })

  it("#39021: authenticated cli_session_fetch_read_v1 with ids retires both direct and attention-broadcast rows for that reader only", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-dev7")
    parseResult<RegisterResult>(
      await harness.register("conn-dev7", {
        name: "@dev/7",
        pid: 4701,
        project: "/tmp/p",
        launchParentPid: 4700,
        delivery: "push",
        idToken: "token-dev7",
      }),
    )
    harness.addPendingClient("conn-dev8")
    parseResult<RegisterResult>(
      await harness.register("conn-dev8", {
        name: "@dev/8",
        pid: 4702,
        project: "/tmp/p",
        launchParentPid: 4700,
        delivery: "push",
        idToken: "token-dev8",
      }),
    )

    const now = Date.now()
    const olderDirectId = "44444444-0000-4000-8000-000000000001"
    const directId = "44444444-0000-4000-8000-000000000002"
    const bcastId = "44444444-0000-4000-8000-000000000003"
    for (const [id, recipient, kind, type] of [
      [olderDirectId, "@dev/7", "direct", "verdict"],
      [directId, "@dev/7", "direct", "response"],
      [bcastId, "*", "broadcast", "notify"],
    ] as const) {
      harness.stmts.insertMessage.run({
        $id: id,
        $type: type,
        $sender: "@chief",
        $recipient: recipient,
        $kind: kind,
        $content: `body ${id}`,
        $bead_id: null,
        $ref: null,
        $ts: now,
        $delivery: "pull",
        $topic: null,
        $room_id: null,
        $request: null,
        $reply: null,
        $summary: `summary ${id}`,
        $attention_required: 1,
      })
    }

    const statusOf = async (session: string) =>
      parseResult<{ unread_count: number; unread_ids: string[] }>(
        await harness.request("cli_inbox_status", { session }),
      )

    expect(await statusOf("@dev/7")).toMatchObject({ unread_count: 3, unread_ids: [olderDirectId, directId, bcastId] })
    expect(await statusOf("@dev/8")).toMatchObject({ unread_count: 1, unread_ids: [bcastId] })

    // CLI `tribe fetch --ids <directId>,<bcastId>` (via cli_session_fetch_read_v1) retires both for @dev/7 alone
    // without advancing @dev/7's high-water mailbox cursor (olderDirectId stays unread) or touching @dev/8.
    const fetched = parseResult<{ content: Array<{ text: string }> }>(
      await harness.request("cli_session_fetch_read_v1", {
        authority: null,
        idToken: "token-dev7",
        ids: [directId, bcastId],
      }),
    )
    expect(fetched.content[0]!.text).toContain(directId)
    expect(fetched.content[0]!.text).toContain(bcastId)

    expect(await statusOf("@dev/7")).toMatchObject({ unread_count: 1, unread_ids: [olderDirectId] })
    expect(await statusOf("@dev/8")).toMatchObject({ unread_count: 1, unread_ids: [bcastId] })
    const cursorRow = harness.db
      .prepare("SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = '@dev/7'")
      .get() as { last_actionable_seq: number } | null
    expect(cursorRow).toBeNull()
  })

  it("refuses a verified token no session registered under, and a contradicted token", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-claimed")
    parseResult<RegisterResult>(
      await harness.register("conn-claimed", { name: "dev9-hand", pid: 4701, project: "/tmp/p" }),
    )

    expect(parseError(await selfInbox(harness, { authority: null, idToken: "token-dev8" }))).toMatchObject({
      code: -32003,
      message: expect.stringContaining(
        "@dev/8's token is verified, but no session is registered under its sid sid-dev8",
      ),
      data: { kind: "unauthenticated", reason: "identity-not-registered" },
    })
    expect(parseError(await selfInbox(harness, { authority: null, idToken: "token-dead" }))).toMatchObject({
      code: -32003,
      data: { kind: "unauthenticated", reason: "identity-contradicted" },
    })
  })
})

describe("one-shot session authority P3 rows (25074, @cto 03cff4b5 and 975a22e2, review-adhoc5 4293dae2)", () => {
  const identityVerifier = {
    path: "/stub/identity-verifier.ts",
    suppliesGen: true,
    verify: async (token: string): Promise<IdentityVerdict> => {
      if (token === "token-dead") return { result: "contradicted", reason: "instance-is-live: not live" }
      throw new Error("the liveness of @dev/9 sid-dev9@2 is undecided (seat-starting: no transport yet); retry")
    },
  }
  beforeEach(() => {
    // A verifier fault is logged at error; the refusal it produces is what these rows assert.
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  const selfInbox = (harness: ReturnType<typeof createDispatcherHarness>, credentials: Record<string, unknown>) =>
    harness.request("cli_self_inbox_v1", { ...credentials, limit: 5, peek: true })

  it("a faulting token refuses as a verifier fault, and a contradicted token refuses", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-4911")
    parseResult<RegisterResult>(
      await harness.register("conn-4911", { name: "dev9-hand", pid: 4911, project: "/tmp/p" }),
    )

    expect(parseError(await selfInbox(harness, { authority: null, idToken: "token-undecided" }))).toMatchObject({
      code: -32003,
      data: { kind: "unauthenticated", reason: "identity-verifier-fault" },
    })
    expect(parseError(await selfInbox(harness, { authority: null, idToken: "token-dead" }))).toMatchObject({
      code: -32003,
      data: { kind: "unauthenticated", reason: "identity-contradicted" },
    })
    expect(parseError(await selfInbox(harness, { authority: "stale-bearer", idToken: "token-dead" }))).toMatchObject({
      code: -32003,
      message: expect.stringContaining("no longer accepted"),
      data: { kind: "unauthenticated", reason: "identity-contradicted", stray_authority: true },
    })
  })
})

// 25074 3d-3 (@cto 657011c8): the launcher-minted bearer is gone. Each row names one refusal a pre-3d-3 daemon did not
// give, because the bearer served the call. The bearer here is a live seat's own: its hash sits on its session row the
// way a pre-cut register left it, so only the deleted bearer path could have served these calls.
describe("one-shot session authority is the identity token alone (25074 3d-3)", () => {
  const identityVerifier = {
    path: "/stub/identity-verifier.ts",
    suppliesGen: true,
    verify: async (token: string): Promise<IdentityVerdict> => {
      if (token === "token-dev7") return { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 }
      if (token === "token-dev8") return { result: "verified", actor: "@dev/8", sid: "sid-dev8", gen: 1 }
      if (token === "token-garbled") return { result: "unreadable", reason: "malformed token" }
      if (token === TOKEN_WITH_UNREADABLE_SIGNATURE) {
        return { result: "unreadable", reason: "signature key unavailable" }
      }
      throw new Error("the verifier's signing key is unreadable")
    },
  }
  beforeEach(() => {
    // A verifier fault is logged at error; the refusal it produces is what these rows assert.
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  const bearer = `${"F".repeat(42)}0`
  const selfInbox = (harness: ReturnType<typeof createDispatcherHarness>, credentials: Record<string, unknown>) =>
    harness.request("cli_self_inbox_v1", { ...credentials, limit: 5, peek: true })
  const pendingOwner = async (
    harness: ReturnType<typeof createDispatcherHarness>,
    credentials: Record<string, unknown>,
  ) => {
    const result = parseResult<{ content: Array<{ text: string }> }>(
      await harness.request("cli_session_pending_read_v1", credentials),
    )
    return (JSON.parse(result.content[0]!.text) as { owner: string }).owner
  }
  /** @dev/8, claimed after a readable token got an unreadable verifier verdict, with its pre-cut bearer hash. */
  const preCutBearerSeat = async (harness: ReturnType<typeof createDispatcherHarness>) => {
    harness.addPendingClient("conn-dev8")
    await seedLegacyClaim(harness, "conn-dev8", { name: "@dev/8", pid: 4801, project: "/tmp/p" })
    harness.db
      .prepare("UPDATE sessions SET mailbox_authority_hash = ? WHERE name = '@dev/8'")
      .run(createHash("sha256").update(bearer).digest("hex"))
  }
  const strayRefusal = (reason: string) => ({
    code: -32003,
    message: expect.stringMatching(/; the bearer authority it also carried is no longer accepted$/u),
    data: { kind: "unauthenticated", reason, stray_authority: true },
  })

  it("(a) no token and no authority is missing authority, naming the token and the hand-session flags", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    await preCutBearerSeat(harness)

    const refusal = parseError(await selfInbox(harness, { authority: null }))
    expect(refusal).toMatchObject({
      code: -32004,
      data: { kind: "could-not-evaluate", reason: "session-authority-missing" },
    })
    expect(refusal.data).not.toHaveProperty("stray_authority")
    expect(refusal.message).toContain("HAB_ID_TOKEN")
    expect(refusal.message).toContain("--session")
    expect(refusal.message).toContain("--anonymous")
    expect(refusal.message).not.toContain("AG_SESSION_AUTH")
  })

  it("(b) no token beside a live seat's valid bearer is refused, and names the bearer as no longer accepted", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    await preCutBearerSeat(harness)

    const refusal = parseError(await selfInbox(harness, { authority: bearer }))
    expect(refusal).toMatchObject({
      code: -32004,
      data: { kind: "could-not-evaluate", reason: "session-authority-missing", stray_authority: true },
    })
    expect(refusal.message).toContain("no longer accepted")
    expect(parseError(await harness.request("cli_session_pending_read_v1", { authority: bearer }))).toMatchObject({
      code: -32004,
      data: { reason: "session-authority-missing", stray_authority: true },
    })
  })

  it("(c) a verifier fault beside that bearer refuses as a fault to retry, never served by the bearer", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    await preCutBearerSeat(harness)

    const refusal = parseError(await selfInbox(harness, { authority: bearer, idToken: "token-undecided" }))
    expect(refusal).toMatchObject(strayRefusal("identity-verifier-fault"))
    expect(refusal.message).toContain(
      "the identity verifier failed: the verifier's signing key is unreadable; retry; the bearer authority",
    )
    const result = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.health", {}))
    const health = JSON.parse(result.content[0]!.text) as { issues: string[] }
    expect(health.issues).toContainEqual(expect.stringContaining("the verifier's signing key is unreadable"))
  })

  it("(d) a verified token whose sid has no session beside its own seat's bearer is not registered yet", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    await preCutBearerSeat(harness)

    const refusal = parseError(await selfInbox(harness, { authority: bearer, idToken: "token-dev8" }))
    expect(refusal).toMatchObject({
      code: -32003,
      data: { kind: "unauthenticated", reason: "identity-not-registered" },
    })
    expect(refusal.message).toContain("the adapter registers with the token on its next connect")
    // The token verified, so the bearer beside it is ignored, not named: the refusal is the token's alone.
    expect(refusal.data).not.toHaveProperty("stray_authority")
  })

  it("(e) an unreadable token beside that bearer is refused as unreadable, never served by the bearer", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    await preCutBearerSeat(harness)

    expect(parseError(await selfInbox(harness, { authority: bearer, idToken: "token-garbled" }))).toMatchObject(
      strayRefusal("identity-token-unreadable"),
    )
    expect(parseError(await selfInbox(harness, { authority: null, idToken: "token-garbled" }))).toMatchObject({
      code: -32003,
      data: { kind: "unauthenticated", reason: "identity-token-unreadable" },
    })
  })

  it("(f) a registered verified token is served as its own seat; a stray authority beside it is ignored", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    await preCutBearerSeat(harness)
    harness.addPendingClient("conn-dev7")
    parseResult<RegisterResult>(
      await harness.register("conn-dev7", {
        name: "@dev/7",
        pid: 4701,
        project: "/tmp/p",
        idToken: "token-dev7",
        launchParentPid: 4701,
      }),
    )

    expect(await pendingOwner(harness, { authority: bearer, idToken: "token-dev7" })).toBe("@dev/7")
    expect(await pendingOwner(harness, { authority: "not-any-bearer", idToken: "token-dev7" })).toBe("@dev/7")
    parseResult(await selfInbox(harness, { authority: bearer, idToken: "token-dev7" }))
    // Another seat's bearer beside the token is no longer a foreign transport on that seat's session.
    const members = parseResult<{ content: Array<{ text: string }> }>(await harness.request("tribe.members", {}))
    const sessions = (JSON.parse(members.content[0]!.text) as { sessions: Array<Record<string, unknown>> }).sessions
    expect(sessions.find((session) => session.name === "@dev/8")).not.toHaveProperty("foreign_transport")
  })

  it("(g) a register carrying mailboxAuthorityHash, well-formed or not, registers and stores no hash", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-hex")
    harness.addPendingClient("conn-malformed")

    parseResult<RegisterResult>(
      await harness.register("conn-hex", {
        name: "dev5-hand",
        pid: 4501,
        project: "/tmp/p",
        mailboxAuthorityHash: "a".repeat(64),
      }),
    )
    parseResult<RegisterResult>(
      await harness.register("conn-malformed", {
        name: "dev6-hand",
        pid: 4601,
        project: "/tmp/p",
        mailboxAuthorityHash: "zz",
      }),
    )
    expect(
      harness.db
        .prepare(
          "SELECT name, mailbox_authority_hash FROM sessions WHERE name IN ('dev5-hand', 'dev6-hand') ORDER BY name",
        )
        .all(),
    ).toEqual([
      { name: "dev5-hand", mailbox_authority_hash: null },
      { name: "dev6-hand", mailbox_authority_hash: null },
    ])
  })

  /** @dev/7 registered on its verified token (sid-dev7), then renamed at runtime to @dev/7b; the sid stays. */
  const renamedVerifiedSeat = async (harness: ReturnType<typeof createDispatcherHarness>) => {
    harness.addPendingClient("conn-dev7")
    parseResult<RegisterResult>(
      await harness.register("conn-dev7", {
        name: "@dev/7",
        pid: 4701,
        project: "/tmp/p",
        idToken: "token-dev7",
        launchParentPid: 4701,
      }),
    )
    harness.db.prepare("UPDATE sessions SET name = '@dev/7b' WHERE name = '@dev/7'").run()
  }

  it("(h) a seat renamed at runtime still reads its own mailbox by its token: the sole session under its sid", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    await renamedVerifiedSeat(harness)

    expect(await pendingOwner(harness, { idToken: "token-dev7" })).toBe("@dev/7b")
    parseResult(await selfInbox(harness, { idToken: "token-dev7" }))
  })

  it("(i) two sessions under one sid, neither the token's actor, is refused by name, never guessed", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    await renamedVerifiedSeat(harness)
    await preCutBearerSeat(harness)
    harness.db.prepare("UPDATE sessions SET identity_sid = 'sid-dev7' WHERE name = '@dev/8'").run()

    const refusal = parseError(await selfInbox(harness, { idToken: "token-dev7" }))
    expect(refusal).toMatchObject({ code: -32003, data: { kind: "unauthenticated", reason: "identity-ambiguous" } })
    expect(refusal.message).toContain("2 sessions are registered under its sid sid-dev7")
    expect(refusal.message).toContain("--session")
  })

  // @cto eabd0565: tribe members documents foreign_transport as the roster's answer to "why is this seat's transport
  // refused" (24767). With the bearer gone, the token path's name mismatch is what records it.
  it("(j) seat B's token registering as seat A is refused naming both, and A's roster row names B", async () => {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    harness.addPendingClient("conn-dev7")
    parseResult<RegisterResult>(
      await harness.register("conn-dev7", {
        name: "@dev/7",
        pid: 4701,
        project: "/tmp/p",
        idToken: "token-dev7",
        launchParentPid: 4701,
      }),
    )
    harness.dropClient("conn-dev7")

    harness.addPendingClient("conn-foreign")
    expect(
      parseError(
        await harness.register("conn-foreign", { name: "@dev/7", pid: 4801, project: "/tmp/p", idToken: "token-dev8" }),
      ),
    ).toMatchObject({
      code: -32003,
      message: "register refused: this transport claims @dev/7, but its identity token names @dev/8",
      data: { kind: "identity-name-mismatch", claimed: "@dev/7", actor: "@dev/8" },
    })

    // A's transport is gone, so its row is disconnected: `all` shows it.
    const members = parseResult<{ content: Array<{ text: string }> }>(
      await harness.request("tribe.members", { all: true }),
    )
    const sessions = (JSON.parse(members.content[0]!.text) as { sessions: Array<Record<string, unknown>> }).sessions
    expect(sessions.find((session) => session.name === "@dev/7")).toMatchObject({
      transport_reason: "transport-carries-another-seats-identity",
      foreign_transport: { name: "@dev/8", pid: 4801, refused_at: expect.any(String) },
    })
  })
})

async function seedLegacyClaim(
  harness: ReturnType<typeof createDispatcherHarness>,
  connId: string,
  params: RegisterParams & { name: string },
) {
  const registered = parseResult<RegisterResult>(await harness.register(connId, { ...params, name: "legacy-seat" }))
  const client = harness.registry.clients.get(connId)
  if (!client) throw new Error("Missing legacy transport")
  harness.db.prepare("UPDATE sessions SET name = ? WHERE id = ?").run(params.name, registered.sessionId)
  client.name = params.name
  client.ctx.setName(params.name)
  return { ...registered, name: params.name }
}

function parseResult<T>(line: string): T {
  const response = JSON.parse(line) as JsonRpcResponse<T>
  expect(response.error).toBeUndefined()
  expect(response.result).toBeDefined()
  return response.result as T
}

function parseError(line: string): { code: number; message: string; data?: { holder_pid?: number | null } } {
  const response = JSON.parse(line) as JsonRpcResponse<unknown>
  expect(response.result).toBeUndefined()
  expect(response.error).toBeDefined()
  return response.error!
}

function createTestSocket(): TestSocket {
  const socket = {
    destroyedByDispatcher: false,
    destroyed: false,
    writable: true,
    writes: [] as string[],
    write(payload: string | Uint8Array) {
      this.writes.push(String(payload))
      return true
    },
    destroy() {
      this.destroyedByDispatcher = true
      this.destroyed = true
      this.writable = false
      return this
    },
    end() {
      return this
    },
    on() {
      return this
    },
    once() {
      return this
    },
  }
  return socket as unknown as TestSocket
}

function createFakeServer(): Server {
  const server = {
    on() {
      return server
    },
    removeListener() {
      return server
    },
  }
  return server as unknown as Server
}

/**
 * #42100 (@cto 18d07792): a second instance of one verified generation, under another launch parent, is refused while
 * the holder lives and registers once it leaves. Its client retries the refusal until then, so the daemon says it once
 * per run (then every 10 min), never once per retry, and names the holder's pid and launch parent so the second
 * process can be found.
 */
describe("a live duplicate of one generation (#42100)", () => {
  it("is refused naming the holder, said once for a run of retries, and registers once the holder leaves", async () => {
    // The holder is a stand-in that exits (12-08 09:08Z): a process that has already exited, so once its transport is
    // gone the daemon has no live launch to hold the name for.
    const holderPid = spawnSync("true").pid
    expect(holderPid).toBeGreaterThan(0)
    const claimantPid = process.pid
    const verifier = {
      path: "/stub/identity-verifier.ts",
      suppliesGen: true,
      verify: async (token: string): Promise<IdentityVerdict> => {
        if (token !== "token-g3") throw new Error(`stub has no verdict for ${token}`)
        return { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 3, habitatRoot: "/test/habitat" }
      },
    }
    const harness = createDispatcherHarness({ identityVerifier: verifier })
    cleanup = harness.dispose
    const join = (connId: string, pid: number) => {
      harness.addPendingClient(connId)
      return harness.register(connId, {
        name: "@dev/7",
        pid,
        project: "/tmp/p",
        launchParentPid: pid,
        idToken: "token-g3",
        delivery: "pull",
        takeover: true,
      })
    }
    parseResult<RegisterResult>(await join("holder", holderPid))

    const warnings: string[] = []
    const infos: string[] = []
    const previousLevel = getLogLevel()
    // loggily routes info lines to console.error under the harness, as the #42100 one-shot test above also silences;
    // the writer below is how this test reads them (#43606).
    const quiet = [
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ]
    setLogLevel("info")
    const unsubscribe = addWriter((_formatted, level, _namespace, event) => {
      if (!("message" in event)) return
      if (level === "warn") warnings.push(String(event.message))
      if (level === "info") infos.push(String(event.message))
    })
    try {
      for (const attempt of [1, 2, 3]) {
        const refusal = parseError(await join(`claimant-${attempt}`, claimantPid)) as {
          message: string
          data?: Record<string, unknown>
        }
        expect(refusal.data).toMatchObject({
          kind: "foreign-identity-transport",
          reason: "identity-generation-duplicate",
          holder: { name: "@dev/7", gen: 3, pid: holderPid, launchParentPid: holderPid },
        })
        expect(refusal.message).toContain(`(pid ${holderPid}, launch parent ${holderPid})`)
        // The client closes a refused candidate before it retries (client.ts connectAndRegister).
        harness.dropClient(`claimant-${attempt}`)
      }
      expect(warnings.filter((line) => line.includes("is already held by a live instance"))).toHaveLength(1)

      harness.dropClient("holder")
      const joined = parseResult<RegisterResult>(await join("claimant-4", claimantPid))
      expect(joined.name).toBe("@dev/7")
      expect(
        infos.filter((line) =>
          line.includes("@dev/7: registered after 3 refused attempts (foreign-identity-transport)"),
        ),
      ).toHaveLength(1)
    } finally {
      unsubscribe()
      setLogLevel(previousLevel)
      for (const spy of quiet) spy.mockRestore()
    }
  })
})
