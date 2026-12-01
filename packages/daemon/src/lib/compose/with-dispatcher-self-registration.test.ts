import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createConnection, createServer, type Server, type Socket as NetSocket } from "node:net"
import { addWriter, getLogLevel, setLogLevel, setSuppressConsole, type LogEvent } from "loggily"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let stdoutSpy: ReturnType<typeof vi.spyOn> | undefined
beforeEach(() => {
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
})
afterEach(() => {
  stdoutSpy?.mockRestore()
  stdoutSpy = undefined
})
import { connectToDaemon, createScope, type DaemonClient, type InboxWaitResult } from "tribe-wire"
import { TRIBE_PROTOCOL_VERSION, type JsonRpcRequest } from "tribe-wire/lib/socket"
import type { TribeRole } from "tribe-wire/lib/config"
import { deriveTribePersonaLaunchIdentity } from "tribe-wire/lib/persona-launch-identity"
import { readUnverifiedTokenClaims } from "tribe-wire/lib/identity-token"
import { resolveLaunchSeat } from "../../../../wire/src/launch-seat.ts"
import { readActionableLagRows } from "../health-cadence.ts"
import { createTribeContext } from "../context.ts"
import { openDatabase, createStatements } from "../database.ts"
import { sendMessage } from "../messaging.ts"
import { runRetentionSweep } from "../retention.ts"
import { STARTUP_SHA, TRIBE_SOURCE_ROOT } from "../code-pin.ts"
import { withClientRegistry } from "./with-client-registry.ts"
import { createBaseTribe } from "./base.ts"
import { CLI_LOG_MAX_LIMIT, withDispatcher } from "./with-dispatcher.ts"
import { boundedIdentityVerifier, type IdentityVerdict, type LoadedIdentityVerifier } from "../identity-verifier.ts"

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

type TestSocket = NetSocket & {
  destroyedByDispatcher: boolean
  emitClose(hadError?: boolean): void
  emitError(error: Error): void
  /** Drive one inbound line through the socket's registered data handler, so
   * the dispatcher's post-write continuation (and only that path) runs. */
  emitData(payload: string | Uint8Array): void
  /** Model the peer going away (its own timeout fired and it exited), without
   * the dispatcher's destroy path — `destroyed` is readonly on NetSocket. */
  markDestroyed(): void
  writes: string[]
}

type RegisterResult = {
  sessionId: string
  name: string
  role: TribeRole
}

type SendResult = {
  id: string
  sent: boolean
}

type CliStatusResult = {
  sessions: Array<{
    id: string
    name: string
    pid: number
    role: TribeRole
    transportPids: number[]
    protocol_versions: number[]
    version_state: "current" | "version-degraded" | "version-unknown"
  }>
  daemon: {
    code_identity: { cert: string | null; root: string }
  }
}

type InboxDrainResult = {
  session: string
  unread_count: number
  drained_count: number
  events: Array<{ content: string }>
}

type JsonRpcResponse<T> = {
  result?: T
  error?: {
    code: number
    message: string
  }
}

const liveHolderPid = process.pid
const otherLivePid = process.pid + 1

let cleanup: (() => Promise<void>) | null = null
const logCleanups: Array<() => void> = []

afterEach(async () => {
  while (logCleanups.length > 0) logCleanups.pop()?.()
  if (cleanup) {
    const dispose = cleanup
    cleanup = null
    await dispose()
  }
})

describe("dispatcher self-registration collision handling (@ag/tribe/19594)", () => {
  it("attributes a pre-registration send to its socket instead of a claimed sender", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()

    const sent = parseResult<{ structuredContent: SendResult }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "send-before-register",
          method: "tribe.send",
          params: {
            to: `pending-${client.connId}`,
            message: "forged attribution attempt",
            type: "verdict",
            delivery: "pull",
            summary: "forged attribution attempt",
            sender: "@chief",
          },
        },
        client.connId,
      ),
    ).structuredContent

    expect(sent.sent).toBe(true)
    expect(client.name).toMatch(/^pending-/u)
    expect(harness.messageSender(sent.id)).toBe(client.name)
  })

  it("a pending verdict without idToken keeps pre-sessionless session_id and sender_authority (#28294)", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()

    const sent = parseResult<{ structuredContent: SendResult }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "pending-notify-no-token",
          method: "tribe.send",
          params: {
            to: `pending-${client.connId}`,
            message: "legacy pending verdict",
            type: "verdict",
            delivery: "pull",
            summary: "legacy pending verdict",
          },
        },
        client.connId,
      ),
    ).structuredContent

    expect(sent.sent).toBe(true)
    const row = harness.messageProvenance(sent.id)
    expect(row).toEqual({
      sender: client.name,
      sender_authority: "claimed",
      session_id: client.sessionId,
    })
    expect(row?.session_id).not.toMatch(/@/u)
  })

  it("an unidentified pending socket may still send type verdict without a token (#28294 doctor canary)", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()

    const sent = parseResult<{ structuredContent: SendResult }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "pending-verdict",
          method: "tribe.send",
          params: {
            to: `pending-${client.connId}`,
            message: "tribe doctor coordination-rail canary",
            type: "verdict",
            delivery: "pull",
            summary: "doctor rail canary",
          },
        },
        client.connId,
      ),
    ).structuredContent

    expect(sent.sent).toBe(true)
    expect(harness.messageSender(sent.id)).toBe(client.name)
  })

  it("26899: an unidentified socket still pulls the andon cord; cli_alarm_get records pending-<connId> as by", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()
    expect(client.name).toBe(`pending-${client.connId}`)

    const pulled = parseResult<{
      structuredContent: SendResult & { tracker?: { closed?: number } }
    }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "andon-pull",
          method: "tribe.send",
          params: {
            to: "@chief",
            message: "fleet stopped\nBy: tester",
            type: "notify",
            summary: "active: fleet-stop",
            incident: { emitter: "andon", subject: "fleet-stop", condition: "active" },
          },
        },
        client.connId,
      ),
    ).structuredContent
    expect(pulled.sent).toBe(true)
    expect(harness.messageSender(pulled.id)).toBe(client.name)

    const active = parseResult<{
      active: boolean
      by?: string
      reason?: string
      request_id?: string
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "andon-get", method: "cli_alarm_get", params: {} },
        client.connId,
      ),
    )
    expect(active).toMatchObject({
      active: true,
      by: client.name,
      request_id: "andon:fleet-stop:active",
    })
    expect(active.by).not.toBe("tester")
    expect(active.reason).toContain("By: tester")

    const cleared = parseResult<{
      structuredContent: SendResult & { tracker?: { closed?: number } }
    }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "andon-ack",
          method: "tribe.send",
          params: {
            to: "@chief",
            message: "andon cleared",
            type: "notify",
            summary: "active cleared: fleet-stop",
            incident: { emitter: "andon", subject: "fleet-stop", condition: "active", active: false },
          },
        },
        client.connId,
      ),
    ).structuredContent
    expect(cleared.tracker?.closed).toBe(1)

    const inactive = parseResult<{ active: boolean }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "andon-get-after", method: "cli_alarm_get", params: {} },
        client.connId,
      ),
    )
    expect(inactive).toEqual({ active: false })
  })

  it.each([
    ["broadcast", { to: "*", type: "notify", message: "fleet", summary: "s" }, "broadcast"],
    ["notify to a seat", { to: "@chief", type: "notify", message: "status", summary: "s" }, "notify"],
    ["request to a seat", { to: "@chief", type: "request", message: "do this", summary: "s" }, "request"],
    ["assign to a seat", { to: "@chief", type: "assign", message: "take this", summary: "s" }, "assign"],
    ["verdict to another seat", { to: "@chief", type: "verdict", message: "v", summary: "s" }, "verdict"],
    ["request to a mailbox", { to: "receiver", type: "request", message: "do this", summary: "s" }, "request"],
    ["response to a mailbox", { to: "receiver", type: "response", message: "done", summary: "s" }, "response"],
    [
      "an incident anywhere but @chief",
      {
        to: "@dev/5",
        type: "notify",
        message: "m",
        summary: "s",
        incident: { emitter: "andon", subject: "x", condition: "y" },
      },
      "incident",
    ],
  ])("#38022: an unidentified socket cannot send $0", async (_step, params, what) => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const logs = captureDispatcherLogs()
    const client = harness.connectClient()
    const before = (harness.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n

    const response = JSON.parse(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "pending-bound", method: "tribe.send", params },
        client.connId,
      ),
    ) as { error?: { data?: Record<string, unknown> } }
    expect(response.error?.data).toMatchObject({
      kind: "unauthenticated",
      reason: "unidentified-socket-send-refused",
      what: expect.stringContaining(what),
    })
    expect(
      logs.filter((event) => event.level === "warn" && event.message.includes("is an unidentified socket")).length,
    ).toBe(1)
    expect((harness.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n).toBe(before)
  })

  it("#37247: a nameless join at the dispatch boundary is an isError naming 'name' and touches no identity", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    captureDispatcherLogs()
    const client = harness.connectClient()
    const before = (harness.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n

    const response = JSON.parse(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "join-no-name", method: "tribe.join", params: {} },
        client.connId,
      ),
    ) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
    expect(response.result?.isError).toBe(true)
    expect(response.result?.content?.[0]?.text).toContain("missing required argument 'name'")
    expect((harness.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(before)
    expect(client.name).toMatch(/^pending-/u)
    // The control: an explicit name still joins, on the same connection.
    const ok = JSON.parse(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "join-with-name", method: "tribe.join", params: { name: "@agent/4" } },
        client.connId,
      ),
    ) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
    expect(ok.result?.isError).toBeUndefined()
    expect(JSON.parse(ok.result?.content?.[0]?.text ?? "{}")).toMatchObject({ joined: true, name: "@agent/4" })
  })

  it("#38022: the two kept rights survive the bound — andon to @chief and a verdict to its own pending name", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()

    const andon = parseResult<{ structuredContent: SendResult }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "pending-andon",
          method: "tribe.send",
          params: {
            to: "@chief",
            message: "fleet stopped",
            type: "notify",
            summary: "active: fleet-stop",
            incident: { emitter: "andon", subject: "fleet-stop", condition: "active" },
          },
        },
        client.connId,
      ),
    ).structuredContent
    expect(andon.sent).toBe(true)
    expect(harness.messageSender(andon.id)).toBe(client.name)

    const verdict = parseResult<{ structuredContent: SendResult }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "pending-verdict-bound",
          method: "tribe.send",
          params: {
            to: `pending-${client.connId}`,
            message: "tribe doctor coordination-rail canary",
            type: "verdict",
            delivery: "pull",
            summary: "doctor rail canary",
          },
        },
        client.connId,
      ),
    ).structuredContent
    expect(verdict.sent).toBe(true)
  })

  it("#38022: a verdict from a pending socket reaches a canary mailbox another connection registered (doctor shape)", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const receiver = harness.connectClient()
    const sender = harness.connectClient()
    await harness.register(receiver.connId, {
      name: "tribe-doctor-canary",
      pid: process.pid,
      project: "/tmp/km",
    })

    const sent = parseResult<{ structuredContent: SendResult }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "doctor-rail-canary",
          method: "tribe.send",
          params: {
            to: "tribe-doctor-canary",
            message: "tribe doctor coordination-rail canary",
            type: "verdict",
            delivery: "pull",
            summary: "doctor rail canary",
          },
        },
        sender.connId,
      ),
    ).structuredContent
    expect(sent.sent).toBe(true)
    expect(harness.messageSender(sent.id)).toBe(sender.name)
    expect(sender.name).toMatch(/^pending-/u)
  })

  it("#38022: a call presenting an idToken is not decided by the pending-socket bound", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()
    const response = JSON.parse(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "pending-token",
          method: "tribe.send",
          params: {
            to: "@chief",
            type: "notify",
            message: "status",
            summary: "s",
            idToken: managedToken("@chief", "sid-1"),
          },
        },
        client.connId,
      ),
    ) as { error?: { data?: Record<string, unknown> } }
    expect(response.error?.data?.reason).not.toBe("unidentified-socket-send-refused")
  })

  it("persists a startup notification filter before the session becomes connected", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("conn-fleet")

    await harness.register("conn-fleet", {
      name: "@fleet",
      pid: liveHolderPid,
      project: "/tmp/km",
      filterMode: "focus",
    })

    expect(harness.sessionFilter("@fleet")).toEqual({ mode: "focus", until: null, mute: null })
  })

  it("carries retired identity policy through the dispatcher health seam", async () => {
    const harness = createDispatcherHarness({ retiredNames: new Set(["@fleet"]) })
    cleanup = harness.dispose
    const fleet = harness.connectClient()
    await harness.register(fleet.connId, {
      name: "@fleet",
      pid: process.pid,
      project: "/tmp/km",
      launchId: "retired-fleet-launch",
      launchParentPid: process.pid,
    })
    const operator = harness.connectClient()
    await harness.register(operator.connId, {
      name: "@operator",
      pid: process.pid,
      project: "/tmp/km",
    })
    fleet.socket.emitClose()

    const health = parseResult<{
      structuredContent: {
        transport_wedges: Array<{ name: string }>
        membership_discrepancy?: { missing: Array<{ name: string }> }
        issues: string[]
      }
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "retired-health", method: "tribe.health", params: {} },
        operator.connId,
      ),
    ).structuredContent
    expect(health.transport_wedges.some((row) => row.name === "@fleet")).toBe(false)
    expect(health.membership_discrepancy?.missing.some((row) => row.name === "@fleet") ?? false).toBe(false)
    expect(health.issues.some((issue) => issue.includes("@fleet"))).toBe(false)

    const members = parseResult<{
      structuredContent: { sessions: Array<{ name: string; transport_state: string }> }
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "retired-members", method: "tribe.members", params: { all: true } },
        operator.connId,
      ),
    ).structuredContent.sessions
    expect(members).toContainEqual(expect.objectContaining({ name: "@fleet", transport_state: "disconnected" }))
  })

  it("preserves or overrides the stored notification filter when another transport fans in", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("conn-fleet-primary")

    const primary = parseResult<RegisterResult>(
      await harness.register("conn-fleet-primary", {
        name: "@fleet",
        pid: liveHolderPid,
        project: "/tmp/km",
        launchId: "fleet-filter-launch",
        launchParentPid: process.pid,
      }),
    )
    const staleFilter = {
      mode: "focus",
      until: Date.now() + 60_000,
      mute: JSON.stringify(["github:*"]),
    }
    harness.setSessionFilter("@fleet", staleFilter)

    harness.addPendingClient("conn-fleet-secondary")
    const secondary = parseResult<RegisterResult>(
      await harness.register("conn-fleet-secondary", {
        name: "@fleet",
        pid: otherLivePid,
        project: "/tmp/km",
        launchId: "fleet-filter-launch",
        launchParentPid: process.pid,
      }),
    )

    expect(secondary.sessionId).toBe(primary.sessionId)
    expect(harness.sessionFilter("@fleet")).toEqual(staleFilter)

    harness.addPendingClient("conn-fleet-override")
    const overridden = parseResult<RegisterResult>(
      await harness.register("conn-fleet-override", {
        name: "@fleet",
        pid: otherLivePid,
        project: "/tmp/km",
        launchId: "fleet-filter-launch",
        launchParentPid: process.pid,
        filterMode: "normal",
      }),
    )

    expect(overridden.sessionId).toBe(primary.sessionId)
    expect(harness.sessionFilter("@fleet")).toEqual({ mode: "normal", until: null, mute: null })

    harness.addPendingClient("conn-fleet-invalid")
    const invalid = parseError(
      await harness.register("conn-fleet-invalid", {
        name: "@fleet",
        pid: otherLivePid,
        project: "/tmp/km",
        launchId: "fleet-filter-launch",
        launchParentPid: process.pid,
        filterMode: "everything",
      }),
    )
    expect(invalid).toMatchObject({ code: -32602, message: expect.stringContaining("focus|normal|ambient") })
    expect(harness.sessionFilter("@fleet")).toEqual({ mode: "normal", until: null, mute: null })
  })

  it("starts reconnect grace only after the last launch sibling transport closes", async () => {
    // 26524: a verifier-backed one-shot carries the seat token; closing it must not retire the live adapter.
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const launch = { launchId: "shared-grace-launch", launchParentPid: process.pid }
    const idToken = managedToken("@agent/9", launch.launchId)

    const firstClient = harness.connectClient()
    const first = parseResult<RegisterResult>(
      await harness.register(firstClient.connId, {
        name: "@agent/9",
        pid: liveHolderPid,
        project: "/tmp/km-wt9",
        ...launch,
        idToken,
      }),
    )
    const secondClient = harness.connectClient()
    const second = parseResult<RegisterResult>(
      await harness.register(secondClient.connId, {
        name: "@agent/9",
        pid: otherLivePid,
        project: "/tmp/km-wt9",
        ...launch,
        idToken,
      }),
    )

    expect(second.sessionId).toBe(first.sessionId)
    expect(harness.transportLifetimeEvents()).toEqual([
      { type: "connected", sessionId: first.sessionId },
      { type: "connected", sessionId: first.sessionId },
    ])

    secondClient.socket.emitClose()
    expect(harness.transportLifetimeEvents().some((event) => event.type === "disconnected")).toBe(false)
    const members = parseResult<{ structuredContent: { sessions: Array<{ name: string }> } }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "seat-still-serving", method: "tribe.members", params: {} },
        firstClient.connId,
      ),
    ).structuredContent.sessions
    expect(members).toContainEqual(expect.objectContaining({ name: "@agent/9" }))

    firstClient.socket.emitClose()
    expect(harness.transportLifetimeEvents().at(-1)).toEqual({ type: "disconnected", sessionId: first.sessionId })
  })

  it("lets the same live PID re-register an explicit agent name", async () => {
    const logs = captureDispatcherLogs()
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const firstClient = harness.connectClient()
    const first = parseResult<RegisterResult>(
      await harness.register(firstClient.connId, {
        name: "@agent/9",
        pid: liveHolderPid,
        project: "/tmp/km-wt9",
      }),
    )

    const secondClient = harness.connectClient()
    const second = parseResult<RegisterResult>(
      await harness.register(secondClient.connId, {
        name: "@agent/9",
        pid: liveHolderPid,
        project: "/tmp/km-wt9",
      }),
    )

    expect(second.name).toBe("@agent/9")
    expect(second.sessionId).toBe(first.sessionId)
    expect(firstClient.socket.destroyedByDispatcher).toBe(true)
    expect(secondClient.socket.destroyedByDispatcher).toBe(false)

    firstClient.socket.emitClose()
    expect(
      logs.find(
        (event) =>
          event.level === "debug" &&
          event.message === "transport.retired" &&
          event.props?.connection_id === firstClient.connId,
      )?.props,
    ).toMatchObject({ name: "@agent/9", reason: "self-registration-replaced" })
    expect(
      logs.some(
        (event) => event.message === "connection.disconnected" && event.props?.connection_id === firstClient.connId,
      ),
    ).toBe(false)

    const status = parseResult<CliStatusResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "status",
          method: "cli_status",
          params: {},
        },
        "conn-second",
      ),
    )
    const agentSessions = status.sessions.filter((s) => s.name === "@agent/9")
    expect(agentSessions).toHaveLength(1)
    expect(agentSessions[0]?.pid).toBe(liveHolderPid)
  })

  it("still rejects an explicit duplicate name from a different live PID", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-holder")
    const holder = parseResult<RegisterResult>(
      await harness.register("conn-holder", {
        name: "@agent/9",
        pid: liveHolderPid,
        project: "/tmp/km-wt9",
      }),
    )
    expect(holder.name).toBe("@agent/9")

    harness.addPendingClient("conn-contender")
    const duplicate = parseError(
      await harness.register("conn-contender", {
        name: "@agent/9",
        pid: otherLivePid,
        project: "/tmp/km-wt9",
      }),
    )

    expect(duplicate.message).toBe(`Name "@agent/9" is already taken by live pid ${liveHolderPid}`)
  })

  it("clamps a registered client to the highest mutually supported wire protocol", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("conn-current")

    const current = parseResult<{ protocolVersion: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "register-current",
          method: "register",
          params: {
            name: "@agent/current",
            role: "member",
            pid: liveHolderPid,
            project: "/tmp/km-wt9",
            projectName: "km-wt9",
            projectId: "test-project",
            delivery: "pull",
            // Keep the old scalar at N-1 so a pre-window daemon can still
            // accept this registration, while the new daemon intersects the
            // advertised capability set and selects N.
            protocolVersion: TRIBE_PROTOCOL_VERSION - 1,
            supportedProtocolVersions: [TRIBE_PROTOCOL_VERSION, TRIBE_PROTOCOL_VERSION - 1],
          },
        },
        "conn-current",
      ),
    )

    expect(current.protocolVersion).toBe(TRIBE_PROTOCOL_VERSION)
    expect(harness.sessionCount("@agent/current")).toBe(1)

    harness.addPendingClient("conn-legacy")
    const legacy = parseResult<{ protocolVersion: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "register-legacy",
          method: "register",
          params: {
            name: "@agent/legacy",
            role: "member",
            pid: otherLivePid,
            project: "/tmp/km-wt9",
            projectName: "km-wt9",
            projectId: "test-project",
            delivery: "pull",
            protocolVersion: TRIBE_PROTOCOL_VERSION - 1,
          },
        },
        "conn-legacy",
      ),
    )

    expect(legacy.protocolVersion).toBe(TRIBE_PROTOCOL_VERSION - 1)
    expect(harness.sessionCount("@agent/legacy")).toBe(1)

    const status = parseResult<CliStatusResult>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "protocol-status", method: "cli_status", params: {} },
        "conn-current",
      ),
    )
    expect(status.sessions.find((session) => session.name === "@agent/current")).toMatchObject({
      protocol_versions: [TRIBE_PROTOCOL_VERSION],
      version_state: "current",
    })
    expect(status.sessions.find((session) => session.name === "@agent/legacy")).toMatchObject({
      protocol_versions: [TRIBE_PROTOCOL_VERSION - 1],
      version_state: "version-degraded",
    })

    const members = parseResult<{
      structuredContent: {
        sessions: Array<{
          name: string
          protocol_versions: number[]
          version_state: string
        }>
      }
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "protocol-members", method: "tribe.members", params: {} },
        "conn-current",
      ),
    ).structuredContent.sessions
    expect(members.find((session) => session.name === "@agent/legacy")).toMatchObject({
      protocol_versions: [TRIBE_PROTOCOL_VERSION - 1],
      version_state: "version-degraded",
    })

    harness.addPendingClient("conn-too-old")
    const error = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "register-too-old",
          method: "register",
          params: {
            name: "@agent/too-old",
            role: "member",
            pid: otherLivePid + 1,
            project: "/tmp/km-wt9",
            projectName: "km-wt9",
            projectId: "test-project",
            delivery: "pull",
            protocolVersion: TRIBE_PROTOCOL_VERSION - 2,
          },
        },
        "conn-too-old",
      ),
    )

    expect(error.message).toContain(`client=${TRIBE_PROTOCOL_VERSION - 2}`)
    expect(error.message).toContain(`supported=${TRIBE_PROTOCOL_VERSION},${TRIBE_PROTOCOL_VERSION - 1}`)
    expect(error.message).toMatch(/upgrade.*client.*module root/i)
    expect(error.message).toMatch(/restarting will not help/i)
    expect(harness.sessionCount("@agent/too-old")).toBe(0)
  })

  it("exposes the current wire protocol without creating session state", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const result = parseResult<{ protocol_version: number }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "protocol", method: "cli_protocol", params: {} },
        "conn-protocol-probe",
      ),
    )

    expect(result).toEqual({
      protocol_version: TRIBE_PROTOCOL_VERSION,
      supported_protocol_versions: [TRIBE_PROTOCOL_VERSION, TRIBE_PROTOCOL_VERSION - 1],
    })
    expect(harness.sessionCount("@agent/protocol-probe")).toBe(0)
  })

  it("exposes the daemon-reported startup cert and source root on the status RPC", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const status = parseResult<CliStatusResult>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "status-identity", method: "cli_status", params: {} },
        "conn-status-identity",
      ),
    )

    expect(status.daemon.code_identity).toEqual({ cert: STARTUP_SHA, root: TRIBE_SOURCE_ROOT })
  })

  it("projects launch fan-in as one canonical session and omits pending probes", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-agent")
    const registered = parseResult<RegisterResult>(
      await harness.register("conn-agent", {
        name: "@agent/5",
        pid: liveHolderPid,
        project: "/tmp/km-wt5",
      }),
    )
    harness.addTransport("conn-mcp", "conn-agent", liveHolderPid + 2)
    harness.addPendingClient("conn-status-probe")

    const status = parseResult<CliStatusResult>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "status", method: "cli_status", params: {} },
        "conn-status-probe",
      ),
    )

    expect(status.sessions).toHaveLength(1)
    expect(status.sessions[0]).toMatchObject({
      id: registered.sessionId,
      name: "@agent/5",
      pid: liveHolderPid,
      transportPids: [liveHolderPid, liveHolderPid + 2],
    })
    expect(status.sessions.some((session) => session.name.startsWith("pending-"))).toBe(false)
  })
})

describe("dispatcher operational logging", () => {
  // @failure 33650: all-method INFO obscures journal-reader diagnostics; other receipt metadata belongs at DEBUG.
  // @level l1 @consumer the existing daemon journal and pending/registered dispatcher request paths.
  it("binds a connection to its named seat and records operations and peer-close reason without payloads", async () => {
    const logs = captureDispatcherLogs()
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()

    // #30968 (@cto 51103f9d): the one construction-time line naming the declared participant seats is a startup line,
    // not per-method INFO; every other INFO stays out.
    const methodInfo = () =>
      logs.filter((event) => event.level === "info" && !String(event.message).includes("TRIBE_PARTICIPANT_SEATS"))
    expect(methodInfo()).toEqual([])

    const privatePayload = "message-payload-must-not-enter-logs"
    // Pending CLI and refused requests are real dispatches, but their caller
    // identity must remain connection-only until registration succeeds.
    parseResult<CliStatusResult>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "pending-status", method: "cli_status", params: {} },
        client.connId,
      ),
    )
    const refused = JSON.parse(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "pending-refused",
          method: "cli_unrecognized",
          params: { name: `${privatePayload}-identity`, token: `${privatePayload}-token`, content: privatePayload },
        },
        client.connId,
      ),
    ) as { error?: unknown }
    expect(refused.error).toBeDefined()
    await harness.dispatcher.handleRequest(
      { jsonrpc: "2.0", id: "pending-journal", method: "cli_log", params: { limit: 1 } },
      client.connId,
    )
    const pendingOperations = logs.filter((event) => event.message === "operation.received")
    expect(pendingOperations.map((event) => event.props)).toEqual([
      { connection_id: client.connId, direction: "inbound", operation: "cli_status" },
      { connection_id: client.connId, direction: "inbound", operation: "cli_unrecognized" },
      { connection_id: client.connId, direction: "inbound", operation: "cli_log" },
    ])
    // A well-formed unknown stays loud without maintaining a second route inventory.
    expect(pendingOperations.map((event) => event.level)).toEqual(["debug", "info", "info"])
    expect(pendingOperations.every((event) => typeof event.time === "number")).toBe(true)

    const registered = parseResult<RegisterResult>(
      await harness.register(client.connId, {
        name: "@agent/6",
        pid: liveHolderPid,
        project: "/tmp/km-wt6",
        launchId: "launch-agent-6",
        launchParentPid: 6006,
      }),
    )
    expect(
      logs.find((event) => event.message === "operation.received" && event.props?.operation === "register")?.props,
    ).toEqual({ connection_id: client.connId, direction: "inbound", operation: "register" })
    expect(
      logs.find((event) => event.message === "operation.received" && event.props?.operation === "register")?.level,
    ).toBe("info")
    harness.dispatcher.register("fixture.new_reader", async () => ({ read: true }))
    await harness.dispatcher.handleRequest(
      { jsonrpc: "2.0", id: "new-reader", method: "fixture.new_reader", params: {} },
      client.connId,
    )
    expect(
      logs.find((event) => event.message === "operation.received" && event.props?.operation === "fixture.new_reader")
        ?.level,
    ).toBe("info")
    // These complete the quiet-route coverage beside cli_status and tribe.send below.
    for (const method of ["cli_protocol", "cli_daemon", "subscribe", "tribe.debug"]) {
      const response = JSON.parse(
        await harness.dispatcher.handleRequest({ jsonrpc: "2.0", id: method, method, params: {} }, client.connId),
      ) as { error?: unknown }
      expect(response.error, method).toBeUndefined()
      expect(
        logs.find((event) => event.message === "operation.received" && event.props?.operation === method)?.level,
        method,
      ).toBe("debug")
    }
    // #37676 (@cto 9581cc76): @agent/6 registered without a verified token, so its send is refused by name now. The
    // refusal is a real dispatch and its log must still carry no payload.
    const claimedSend = JSON.parse(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "send-after-identify",
          method: "tribe.send",
          params: {
            to: "@agent/7",
            message: privatePayload,
            type: "notify",
          },
        },
        client.connId,
      ),
    ) as { error?: { data?: { reason?: string } } }
    expect(claimedSend.error?.data).toMatchObject({ reason: "unverified-session-send-refused" })
    const hostileOperation = `${privatePayload}\n${"x".repeat(128)}`
    await harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "hostile-operation-name",
        method: hostileOperation,
        params: {},
      },
      client.connId,
    )
    client.socket.emitClose()

    const identified = logs.find((event) => event.level === "info" && event.message === "session.identified")
    expect(identified?.props).toMatchObject({
      connection_id: client.connId,
      member_id: registered.sessionId,
      name: "@agent/6",
      operation: "register",
      launch_id: "launch-agent-6",
      launch_parent_pid: 6006,
    })
    expect(identified?.time).toEqual(expect.any(Number))

    const operation = logs.find(
      (event) =>
        event.level === "debug" && event.message === "operation.received" && event.props?.operation === "tribe.send",
    )
    expect(operation?.props).toMatchObject({
      connection_id: client.connId,
      member_id: registered.sessionId,
      name: "@agent/6",
      direction: "inbound",
      operation: "tribe.send",
    })
    expect(
      logs.find(
        (event) =>
          event.level === "debug" && event.message === "operation.received" && event.props?.operation === "<invalid>",
      ),
    ).toBeDefined()

    const disconnected = logs.find((event) => event.level === "info" && event.message === "session.disconnected")
    expect(disconnected?.props).toMatchObject({
      connection_id: client.connId,
      member_id: registered.sessionId,
      name: "@agent/6",
      reason: "peer-close",
    })
    expect(disconnected?.props).not.toHaveProperty("operations")
    expect(disconnected?.props).not.toHaveProperty("last_operation")
    expect(JSON.stringify(logs)).not.toContain(privatePayload)
    expect(logs.some((event) => event.level === "info" && event.message.startsWith("Client connected:"))).toBe(false)
  })

  it("keeps every same-launch fan-in at debug and emits one canonical identity at info", async () => {
    const logs = captureDispatcherLogs()
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const first = harness.connectClient()
    const firstRegistration = parseResult<RegisterResult>(
      await harness.register(first.connId, {
        name: "@ci",
        pid: liveHolderPid,
        project: "/tmp/km-wt6",
        launchId: "launch-ci",
        launchParentPid: 7007,
      }),
    )
    const second = harness.connectClient()
    const secondRegistration = parseResult<RegisterResult>(
      await harness.register(second.connId, {
        name: "@ci",
        pid: otherLivePid,
        project: "/tmp/km-wt6",
        launchId: "launch-ci",
        launchParentPid: 7007,
      }),
    )
    const third = harness.connectClient()
    const thirdRegistration = parseResult<RegisterResult>(
      await harness.register(third.connId, {
        name: "@ci",
        pid: otherLivePid + 1,
        project: "/tmp/km-wt6",
        launchId: "launch-ci",
        launchParentPid: 7007,
      }),
    )

    expect(secondRegistration.sessionId).toBe(firstRegistration.sessionId)
    expect(thirdRegistration.sessionId).toBe(firstRegistration.sessionId)
    expect(
      logs.filter(
        (event) => event.level === "info" && event.message === "session.identified" && event.props?.name === "@ci",
      ),
    ).toHaveLength(1)
    expect(logs.some((event) => event.level === "info" && event.message === "transport.fan-in")).toBe(false)
    expect(
      logs.find(
        (event) =>
          event.level === "debug" &&
          event.message === "transport.attached" &&
          event.props?.connection_id === second.connId,
      )?.props,
    ).toMatchObject({
      connection_id: second.connId,
      member_id: firstRegistration.sessionId,
      launch_id: "launch-ci",
      transport_class: "same-launch-fan-in",
    })
    expect(
      logs.filter(
        (event) => event.level === "debug" && event.message === "transport.attached" && event.props?.name === "@ci",
      ),
    ).toHaveLength(2)
    expect(logs.some((event) => event.level === "info" && event.message.startsWith("launch fan-in:"))).toBe(false)

    first.socket.emitClose()
    second.socket.emitClose()
    third.socket.emitClose()

    const reconnected = harness.connectClient()
    await harness.register(reconnected.connId, {
      name: "@ci",
      pid: liveHolderPid,
      project: "/tmp/km-wt6",
      launchId: "launch-ci",
      launchParentPid: 7007,
    })
    const reconnectedFanIn = harness.connectClient()
    await harness.register(reconnectedFanIn.connId, {
      name: "@ci",
      pid: otherLivePid,
      project: "/tmp/km-wt6",
      launchId: "launch-ci",
      launchParentPid: 7007,
    })

    expect(
      logs.filter(
        (event) => event.level === "info" && event.message === "session.identified" && event.props?.name === "@ci",
      ),
    ).toHaveLength(2)
    expect(
      logs.filter(
        (event) => event.level === "debug" && event.message === "transport.attached" && event.props?.name === "@ci",
      ),
    ).toHaveLength(3)
    expect(logs.some((event) => event.level === "info" && event.message === "transport.fan-in")).toBe(false)
  })

  it("attributes an immediate socket error and disconnect to the resolved seat with a bounded reason", async () => {
    const logs = captureDispatcherLogs()
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()
    const registered = parseResult<RegisterResult>(
      await harness.register(client.connId, {
        name: "@agent/4",
        pid: liveHolderPid,
        project: "/tmp/km-wt4",
        launchId: "launch-agent-4",
        launchParentPid: 4004,
      }),
    )
    const socketError = Object.assign(new Error("sensitive socket detail"), { code: "ECONNRESET" })

    client.socket.emitError(socketError)
    client.socket.emitClose(true)

    expect(logs.find((event) => event.level === "warn" && event.message === "connection.error")?.props).toMatchObject({
      connection_id: client.connId,
      member_id: registered.sessionId,
      name: "@agent/4",
      reason: "socket-error",
      "exception.type": "Error",
      "error.type": "ECONNRESET",
    })
    expect(
      logs.find((event) => event.level === "info" && event.message === "session.disconnected")?.props,
    ).toMatchObject({
      connection_id: client.connId,
      member_id: registered.sessionId,
      name: "@agent/4",
      reason: "socket-error",
    })
    const disconnected = logs.find((event) => event.level === "info" && event.message === "session.disconnected")
    expect(disconnected?.props).not.toHaveProperty("error.type")
    const errored = logs.find((event) => event.level === "warn" && event.message === "connection.error")?.props
    for (const key of ["exception.message", "exception.stacktrace", "error_code", "error_type"]) {
      expect(errored).not.toHaveProperty(key)
    }
    expect(disconnected?.props).not.toHaveProperty("operations")
    expect(JSON.stringify(logs)).not.toContain(socketError.message)
  })

  /** @failure One-shot clients discard an undecided refusal instead of consuming the late checked verdict;
   *          a retry must still pass dispatcher authority before any business mutation.
   * @level l2
   * @consumer DaemonClient.call through the real dispatcher and message store (30030).
   * Existing socket stubs cannot prove that the refused attempt wrote no business message.
   */
  it.each(["verified", "contradicted"] as const)(
    "recovers a typed identity refusal over a real socket with a late %s verdict and the correct business effect",
    async (result) => {
      const token = managedToken("retry-service", "retry-service-sid")
      const messageId = `identity-retry-${result}`
      let completeProbe!: (verdict: IdentityVerdict) => void
      const checked = new Promise<IdentityVerdict>((resolve) => {
        completeProbe = resolve
      })
      const finalVerdict: IdentityVerdict =
        result === "verified"
          ? { result, actor: "retry-service", kind: "service", sid: "retry-service-sid", gen: 1 }
          : { result, reason: "launch no longer live" }
      let probes = 0
      const bounded = boundedIdentityVerifier(
        {
          path: "/test/late-identity-verifier.ts",
          suppliesGen: true,
          verify: async () => {
            probes++
            return checked
          },
        },
        { waitMs: 5 },
      )
      const verdicts: IdentityVerdict["result"][] = []
      const harness = createDispatcherHarness({
        identityVerifier: {
          ...bounded,
          async verify(candidate) {
            const verdict = await bounded.verify(candidate)
            verdicts.push(verdict.result)
            // Release only after the production wrapper has conclusively refused its first caller.
            if (verdict.result === "undecided") completeProbe(finalVerdict)
            return verdict
          },
        },
      })
      cleanup = harness.dispose
      const sockets: NetSocket[] = []
      const server = createServer((socket) => {
        sockets.push(socket)
        harness.dispatcher.handleConnection(socket)
      })
      let client: DaemonClient | undefined
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject)
          server.listen(harness.socketPath, resolve)
        })
        client = await connectToDaemon(harness.socketPath, { callTimeoutMs: 5_000 })
        const outcome = await client
          .call("tribe.send", {
            to: "@chief",
            message: "late checked identity business effect",
            message_id: messageId,
            type: "notify",
            idToken: token,
          })
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          )

        expect(verdicts).toEqual(["undecided", result])
        expect(probes, "the retry consumes the completed checked probe").toBe(1)
        expect(sockets, "identity recovery stays on its original connection").toHaveLength(1)
        if (result === "verified") {
          expect(outcome).toMatchObject({ value: { structuredContent: { sent: true, id: messageId } } })
        } else {
          expect(outcome).toMatchObject({
            error: { code: -32003, data: { kind: "unauthenticated", reason: "identity-contradicted" } },
          })
        }
        expect(harness.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?").get(messageId)).toEqual({
          n: result === "verified" ? 1 : 0,
        })
      } finally {
        completeProbe(finalVerdict)
        client?.close()
        for (const socket of sockets) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  it("logs a failed operation with its error type and code only, never the message or stack", async () => {
    const logs = captureDispatcherLogs()
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const client = harness.connectClient()
    await harness.register(client.connId, {
      name: "@agent/4",
      pid: liveHolderPid,
      project: "/tmp/km-wt4",
    })
    // A closed store makes the next operation throw a plain Error the dispatcher does not classify.
    harness.db.close()

    const response = await harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "send-after-close",
        method: "tribe.send",
        params: { to: "@agent/7", message: "sensitive request content", type: "notify" },
      },
      client.connId,
    )

    expect(JSON.parse(response) as { error?: { code: number } }).toMatchObject({ error: { code: -32603 } })
    const failed = logs.find((event) => event.level === "warn" && event.message === "operation.failed")?.props
    expect(failed).toMatchObject({ operation: "tribe.send", "error.type": "UNKNOWN" })
    expect(typeof failed?.["exception.type"]).toBe("string")
    for (const key of ["exception.message", "exception.stacktrace", "error_code", "error_type"]) {
      expect(failed).not.toHaveProperty(key)
    }
    expect(JSON.stringify(logs)).not.toContain("sensitive request content")
  })

  it("preserves the socket-error reason through a real Unix socket close", async () => {
    const logs = captureDispatcherLogs()
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    let resolveAcceptedSocket!: (socket: NetSocket) => void
    const acceptedSocket = new Promise<NetSocket>((resolve) => {
      resolveAcceptedSocket = resolve
    })
    const server = createServer((socket) => {
      resolveAcceptedSocket(socket)
      harness.dispatcher.handleConnection(socket)
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(harness.socketPath, resolve)
    })
    const client = createConnection(harness.socketPath)
    client.on("error", () => {})

    try {
      await new Promise<void>((resolve) => client.once("connect", resolve))
      const response = readSocketLine(client)
      client.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: "real-socket-register",
          method: "register",
          params: {
            name: "@agent/4",
            role: "member",
            domains: [],
            delivery: "pull",
            project: "/tmp/km-wt4",
            projectName: "km-wt4",
            projectId: "test-project",
            pid: liveHolderPid,
            launchId: "launch-agent-4-real-socket",
            launchParentPid: 4004,
            protocolVersion: TRIBE_PROTOCOL_VERSION,
          },
        })}\n`,
      )
      const registered = parseResult<RegisterResult>(await response)
      const serverSocket = await acceptedSocket
      const closed = new Promise<void>((resolve) => serverSocket.once("close", () => resolve()))
      serverSocket.destroy(Object.assign(new Error("sensitive real-socket detail"), { code: "ECONNRESET" }))
      await closed

      expect(logs.find((event) => event.level === "warn" && event.message === "connection.error")?.props).toMatchObject(
        {
          member_id: registered.sessionId,
          name: "@agent/4",
          reason: "socket-error",
          "exception.type": "Error",
          "error.type": "ECONNRESET",
        },
      )
      expect(
        logs.find((event) => event.level === "info" && event.message === "session.disconnected")?.props,
      ).toMatchObject({
        member_id: registered.sessionId,
        name: "@agent/4",
        reason: "socket-error",
      })
      expect(harness.healthLogs()).toEqual([
        {
          message:
            "tribe:dispatcher: managed bridge lost after socket error " +
            "(name=@agent/4, launch=launch-agent-4-real-socket, parent_pid=4004)",
          type: "health:daemon:warn",
        },
      ])
      expect(JSON.stringify(logs)).not.toContain("sensitive real-socket detail")
    } finally {
      client.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe("dispatcher bounded mailbox drain", () => {
  it("accepts turn-start receipts only from a launch-authenticated member and deduplicates provider turns", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const params = {
      controller_session_id: "s1",
      provider_session_id: "provider-session-1",
      provider_turn_id: "provider-turn-1",
      started_at: 1_234,
    }

    harness.addPendingClient("conn-untrusted")
    const untrusted = parseError(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "untrusted-receipt", method: "host_turn_started_v1", params },
        "conn-untrusted",
      ),
    )
    expect(untrusted.code).toBe(-32003)

    const { connId } = harness.connectClient()
    await harness.register(connId, {
      name: "@agent/0",
      pid: liveHolderPid,
      project: "/tmp/hh",
      launchId: "launch-a",
      launchParentPid: process.pid,
      idToken: managedToken("@agent/0", "launch-a"),
    })

    const spoofed = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "spoofed-receipt",
          method: "host_turn_started_v1",
          params: { ...params, session: "@agent/9", launch_id: "launch-spoofed" },
        },
        connId,
      ),
    )
    expect(spoofed.code).toBe(-32602)

    const first = parseResult<Record<string, unknown>>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "receipt-1", method: "host_turn_started_v1", params },
        connId,
      ),
    )
    const duplicate = parseResult<Record<string, unknown>>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "receipt-2", method: "host_turn_started_v1", params },
        connId,
      ),
    )
    expect(first).toMatchObject({ recorded: true, duplicate: false, session: "@agent/0", launch_id: "launch-a" })
    expect(duplicate).toMatchObject({ recorded: true, duplicate: true })

    const latest = parseResult<Record<string, unknown>>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "latest-receipt",
          method: "cli_turn_start_receipt_by_launch_v1",
          params: { launch_id: "launch-a", id_token: managedToken("@agent/0", "launch-a") },
        },
        "conn-status",
      ),
    )
    expect(latest).toMatchObject({
      session: "@agent/0",
      launch_id: "launch-a",
      launch_parent_pid: process.pid,
      controller_session_id: "s1",
      provider_session_id: "provider-session-1",
      provider_turn_id: "provider-turn-1",
      started_at: 1_234,
    })
  })

  it("records a turn-end receipt for the token's own launch at daemon time and refuses caller identity or time (#38555)", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const token = managedToken("@agent/0", "launch-a")
    const { connId } = harness.connectClient()
    await harness.register(connId, {
      name: "@agent/0",
      pid: liveHolderPid,
      project: "/tmp/hh",
      launchId: "launch-a",
      launchParentPid: process.pid,
      idToken: token,
    })
    const turnEnd = (requestId: string, params: Record<string, unknown>) =>
      harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: requestId, method: "cli_turn_end_receipt_by_launch_v1", params },
        "conn-turn-end",
      )
    const receipts = () => harness.db.prepare("SELECT * FROM turn_end_receipts").all()

    for (const [label, params, code] of [
      ["tokenless", { launch_id: "launch-a" }, -32004],
      ["session override", { launch_id: "launch-a", id_token: token, session: "@chief" }, -32602],
      ["parent override", { launch_id: "launch-a", id_token: token, launch_parent_pid: 1 }, -32602],
      ["caller time", { launch_id: "launch-a", id_token: token, received_at: 1 }, -32602],
      ["another launch", { launch_id: "launch-b", id_token: token }, -32003],
    ] as const) {
      expect(parseError(await turnEnd(label, params)).code, label).toBe(code)
    }
    expect(receipts()).toEqual([])

    const before = Date.now()
    const recorded = parseResult<Record<string, unknown>>(
      await turnEnd("turn-end-1", { launch_id: "launch-a", id_token: token }),
    )
    const after = Date.now()
    expect(recorded).toMatchObject({
      recorded: true,
      session: "@agent/0",
      launch_id: "launch-a",
      launch_parent_pid: process.pid,
    })
    expect(recorded.received_at).toBeGreaterThanOrEqual(before)
    expect(recorded.received_at).toBeLessThanOrEqual(after)
    expect(receipts()).toEqual([
      { session: "@agent/0", launch_id: "launch-a", launch_parent_pid: process.pid, received_at: recorded.received_at },
    ])
  })

  it("validates daemon-derived launch targets and fails closed on conflicting authorities", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const token = managedToken("@agent/managed", "managed-launch")
    harness.addPendingClient("conn-managed")
    await harness.register("conn-managed", {
      name: "@agent/managed",
      pid: liveHolderPid,
      project: "/tmp/km",
      launchId: "managed-launch",
      launchParentPid: process.pid,
      idToken: token,
    })

    for (const [label, params, code] of [
      ["missing launch id", {}, -32602],
      ["empty launch id", { launch_id: "" }, -32602],
      ["session override", { launch_id: "managed-launch", session: "@chief" }, -32602],
      ["caller parent override", { launch_id: "managed-launch", launch_parent_pid: process.pid }, -32602],
      ["unknown launch", { launch_id: "missing-launch" }, -32003],
    ] as const) {
      const error = parseError(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: `invalid-${label}`,
            method: "cli_inbox_status_by_launch_v1",
            params: { ...params, id_token: token },
          },
          "conn-status",
        ),
      )
      expect(error.code, label).toBe(code)
    }

    for (const [connId, name, pid, project] of [
      ["conn-outer", "@agent/outer", process.pid, "/tmp/km-outer"],
      ["conn-inner", "@agent/inner", process.ppid, "/tmp/km-inner"],
    ] as const) {
      harness.addPendingClient(connId)
      await harness.register(connId, {
        name,
        pid,
        project,
        launchId: deriveTribePersonaLaunchIdentity(name, "shared-inherited-launch").providerLaunchKey,
        launchParentPid: process.pid,
        idToken: managedToken(name, "shared-inherited-launch"),
      })
    }

    const ambiguous = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "ambiguous-launch-inbox",
          method: "cli_inbox_status_by_launch_v1",
          params: {
            launch_id: "shared-inherited-launch",
            id_token: managedToken("@agent/missing", "shared-inherited-launch"),
          },
        },
        "conn-status",
      ),
    )

    expect(ambiguous.code).toBe(-32003)
    expect(ambiguous.message).toMatch(/2 sessions are registered under its sid/)

    for (const persona of ["@agent/outer", "@agent/inner"] as const) {
      const scoped = parseResult<{ session: string; launch_id: string; launch_parent_pid: number }>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: `scoped-launch-inbox-${persona}`,
            method: "cli_inbox_status_by_launch_v1",
            params: {
              launch_id: "shared-inherited-launch",
              persona,
              id_token: managedToken(persona, "shared-inherited-launch"),
            },
          },
          "conn-status",
        ),
      )
      expect(scoped).toMatchObject({
        session: persona,
        launch_id: deriveTribePersonaLaunchIdentity(persona, "shared-inherited-launch").providerLaunchKey,
        launch_parent_pid: process.pid,
      })
    }
  })

  it("resolves a launch to its sole routable session when connected tombstones share the launch id", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const launchId = "retained-dead-launch"

    for (const index of [1, 2, 3]) {
      const { connId } = harness.connectClient()
      const name = `@chief-dead-${String(index).padStart(8, "0")}`
      await harness.register(connId, {
        name,
        pid: liveHolderPid + index,
        project: "/tmp/hh",
        launchId,
        launchParentPid: process.pid,
        idToken: managedToken(name, launchId),
      })
    }

    const { connId: liveConnId } = harness.connectClient()
    await harness.register(liveConnId, {
      name: "@chief",
      pid: liveHolderPid,
      project: "/tmp/hh",
      launchId,
      launchParentPid: process.pid,
      idToken: managedToken("@chief", launchId),
    })

    const status = parseResult<{ session: string; unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "retained-dead-launch-inbox",
          method: "cli_inbox_status_by_launch_v1",
          params: { launch_id: launchId, id_token: managedToken("@chief", launchId) },
        },
        "conn-status",
      ),
    )

    expect(status).toMatchObject({ session: "@chief", unread_count: 0 })
  })

  it("projects the latest actionable cursor structurally without exposing message content", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const launchId = "await-shadow-launch"
    const { connId } = harness.connectClient()
    await harness.register(connId, {
      name: "@agent/0",
      pid: liveHolderPid,
      project: "/tmp/hh",
      launchId,
      launchParentPid: process.pid,
      idToken: managedToken("@agent/0", launchId),
    })
    harness.sendActionable("@agent/0", "older private body")
    const latest = harness.sendActionable("@agent/0", "newer private body")

    const status = parseResult<Record<string, unknown>>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "await-shadow-inbox",
          method: "cli_inbox_status_by_launch_v1",
          params: { launch_id: launchId, id_token: managedToken("@agent/0", launchId) },
        },
        "conn-status",
      ),
    )

    expect(status).toMatchObject({
      session: "@agent/0",
      unread_count: 2,
      latest_actionable_seq: latest.rowid,
      latest_message_id: latest.id,
      latest_type: "request",
    })
    expect(status).not.toHaveProperty("content")

    const delivery = parseResult<Record<string, unknown>>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "await-shadow-delivery",
          method: "cli_inbox_delivery_by_launch_v1",
          params: {
            launch_id: launchId,
            id_token: managedToken("@agent/0", launchId),
            message_seq: latest.rowid,
            message_id: latest.id,
          },
        },
        "conn-status",
      ),
    )
    expect(delivery).toMatchObject({
      session: "@agent/0",
      launch_id: launchId,
      message: {
        seq: latest.rowid,
        id: latest.id,
        type: "request",
        sender: "daemon",
        content: "newer private body",
      },
    })

    const log = parseResult<{ messages: Array<Record<string, unknown>> }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "await-shadow-log", method: "cli_log", params: { limit: 50 } },
        "conn-status",
      ),
    )
    expect(log.messages.at(-1)).not.toHaveProperty("rowid")

    // 33937: the unbounded path and its door-by-another-name are refused; the bounded path still answers.
    const unbounded = parseError(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "unbounded-log", method: "cli_log", params: { all: true } },
        "conn-status",
      ),
    )
    expect(unbounded.message).toMatch(/unbounded log read refused/)
    const overCap = parseError(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "over-cap-log", method: "cli_log", params: { limit: CLI_LOG_MAX_LIMIT + 1 } },
        "conn-status",
      ),
    )
    expect(overCap.message).toMatch(/exceeds the maximum/)
    const bounded = parseResult<{ messages: Array<Record<string, unknown>> }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "bounded-log", method: "cli_log", params: { limit: 1 } },
        "conn-status",
      ),
    )
    expect(bounded.messages).toHaveLength(1)
  })

  it("keeps legal names containing the tombstone marker routable", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const launchId = "legal-dead-marker-launch"
    const name = "@agent/foo-dead-letter"
    const { connId } = harness.connectClient()
    await harness.register(connId, {
      name,
      pid: liveHolderPid,
      project: "/tmp/hh",
      launchId,
      launchParentPid: process.pid,
      idToken: managedToken(name, launchId),
    })

    const status = parseResult<{ session: string }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "legal-dead-marker-inbox",
          method: "cli_inbox_status_by_launch_v1",
          params: { launch_id: launchId, id_token: managedToken(name, launchId) },
        },
        "conn-status",
      ),
    )

    expect(status.session).toBe(name)
  })

  /** @failure 24269: an ambient drain hides a status associated with an open request.
   * @level l2
   * @consumer inbox-status callers on either side of the request */
  it("keeps open-request statuses visible to both parties through drains and retention", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    for (const [name, identitySid] of [
      ["requester", "sid-01"],
      ["owner", "sid-02"],
      ["peer", "sid-03"],
    ] as const) {
      harness.addPendingClient(name)
      await harness.register(name, { name, pid: liveHolderPid, project: "/tmp/km", identitySid })
    }
    const call = async <T>(method: string, params: Record<string, unknown>, connId = "requester") =>
      parseResult<T>(await harness.dispatcher.handleRequest({ jsonrpc: "2.0", id: method, method, params }, connId))
    const status = (session: string) =>
      call<{
        unread_count: number
        open_request_status_count: number | null
        latest_open_request_status_seq: number | null
      }>("cli_inbox_status", { session })
    const send = (connId: string, params: Record<string, unknown>) =>
      call<{ structuredContent: SendResult }>("tribe.send", params, connId)

    expect(await status("requester")).toMatchObject({
      open_request_status_count: 0,
      latest_open_request_status_seq: null,
    })
    // A status older than the request, even with its eventual ref, is not a receipt.
    const early = (await send("owner", { to: "requester", type: "status", ref: "work", message: "too early" }))
      .structuredContent
    const request = (await send("requester", { to: "owner", type: "request", request: "work", message: "review" }))
      .structuredContent
    const wrongDirection = (
      await send("requester", { to: "owner", type: "status", ref: "work", message: "wrong direction" })
    ).structuredContent
    await send("owner", { to: "requester", type: "status", ref: "other", message: "unrelated" })
    expect((await status("requester")).open_request_status_count).toBe(0)

    const receipt = (await send("owner", { to: "requester", type: "status", ref: "work", message: "TAKING" }))
      .structuredContent
    const first = await status("requester")
    expect(first).toMatchObject({
      unread_count: 0,
      open_request_status_count: 1,
      latest_open_request_status_seq: expect.any(Number),
    })
    expect(await status("owner")).toMatchObject({
      unread_count: 0,
      open_request_status_count: first.open_request_status_count,
      latest_open_request_status_seq: first.latest_open_request_status_seq,
    })
    for (const params of [{ receipt: false, limit: 1 }, { limit: 50 }]) {
      await call("tribe.fetch", params)
      expect(await status("requester")).toMatchObject(first)
    }
    const progress = (await send("owner", { to: "requester", type: "status", ref: request.id, message: "progress" }))
      .structuredContent
    const second = await status("requester")
    expect(second.open_request_status_count).toBe(2)
    expect(second.latest_open_request_status_seq).toBeGreaterThan(first.latest_open_request_status_seq!)
    const repaired = await call<{ structuredContent: { repaired: boolean } }>("tribe.repair", { inbox_cursor: "tail" })
    expect(repaired.structuredContent.repaired).toBe(true)
    expect(await status("requester")).toMatchObject(second)
    harness.archiveMessage(receipt.id)
    expect(await status("requester")).toMatchObject(second)
    expect(await status("owner")).toMatchObject({
      open_request_status_count: second.open_request_status_count,
      latest_open_request_status_seq: second.latest_open_request_status_seq,
    })

    // The advertised recovery must reach the same receipts, including a custom
    // request ID whose status refers to the original message ID. Archive the
    // non-receipts too: older/wrong-direction statuses must not be recovered.
    const log = (params: Record<string, unknown>) =>
      call<{ messages: Array<{ id: string; ts: number }> }>("cli_log", params)
    expect(
      (await log({ ref_prefix: request.id.slice(0, 8), all: true })).messages.map((message) => message.id).sort(),
    ).toEqual([receipt.id, progress.id].sort())
    for (const message of [early, wrongDirection, progress, request]) harness.archiveMessage(message.id)
    for (const ref_prefix of ["wor", request.id.slice(0, 8)]) {
      const recovered = (await log({ ref_prefix, all: true })).messages
      expect(recovered.map((message) => message.id).sort()).toEqual([receipt.id, progress.id].sort())
      expect(recovered.map((message) => message.ts)).toEqual(
        recovered.map((message) => message.ts).sort((a, b) => a - b),
      )
      const limited = (await log({ ref_prefix, limit: 1 })).messages
      expect(limited).toHaveLength(1)
      expect([receipt.id, progress.id]).toContain(limited[0]!.id)
    }
    expect((await log({ limit: 50 })).messages.some((message) => message.id === receipt.id)).toBe(false)
    expect(await status("requester")).toMatchObject(second)

    await send("owner", { to: "requester", type: "response", reply: "work", message: "done" })
    expect(await status("requester")).toMatchObject({
      open_request_status_count: 0,
      latest_open_request_status_seq: null,
    })
    expect(await status("owner")).toMatchObject({ open_request_status_count: 0, latest_open_request_status_seq: null })
    expect(
      (await log({ ref_prefix: "wor", all: true })).messages.some((message) =>
        [receipt.id, progress.id].includes(message.id),
      ),
    ).toBe(false)
    // Fanout creates multiple pending rows, but each owner's message is counted once.
    await send("requester", { to: "*", type: "request", request: "fanout", fanout: "all", message: "review together" })
    await send("owner", { to: "requester", type: "status", ref: "fanout", message: "TAKING" })
    expect((await status("requester")).open_request_status_count).toBe(1)
    expect((await status("owner")).open_request_status_count).toBe(1)
    expect((await status("peer")).open_request_status_count).toBe(0)
    await send("peer", { to: "requester", type: "status", ref: "fanout", message: "TAKING" })
    expect((await status("requester")).open_request_status_count).toBe(2)
    expect((await status("owner")).open_request_status_count).toBe(1)
    expect((await status("peer")).open_request_status_count).toBe(1)
  })

  /** @failure 24269: missing identity or request source is reported as zero statuses.
   * @level l2
   * @consumer inbox-status diagnostics */
  it("distinguishes unavailable open-request status evidence from known empty", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const read = async (session: string) =>
      parseResult<Record<string, unknown>>(
        await harness.dispatcher.handleRequest(
          { jsonrpc: "2.0", id: session, method: "cli_inbox_status", params: { session } },
          "reader",
        ),
      )
    expect(await read("unknown")).toMatchObject({
      open_request_status_count: null,
      latest_open_request_status_seq: null,
    })
    harness.addPendingClient("owner")
    await harness.register("owner", { name: "owner", pid: liveHolderPid, project: "/tmp/km" })
    expect(await read("owner")).toMatchObject({ open_request_status_count: 0, latest_open_request_status_seq: null })
    const request = harness.sendActionable("owner")
    harness.db.prepare("DELETE FROM messages WHERE id = ?").run(request.id)
    expect(await read("owner")).toMatchObject({ open_request_status_count: null, latest_open_request_status_seq: null })
    // Incidents are excluded from this request diagnostic, including its availability check.
    harness.db.prepare("UPDATE pending_request SET request_kind = 'incident' WHERE message_id = ?").run(request.id)
    expect(await read("owner")).toMatchObject({ open_request_status_count: 0, latest_open_request_status_seq: null })
  })

  it("31092: owed counts a ball until it is taken, and again once its due passes", async () => {
    const harness = createDispatcherHarness({ operatorCapability: "operator-test-secret" })
    cleanup = harness.dispose
    const readOwed = async (id: string) =>
      parseResult<{ owed_count: number; owed_alarm_count: number; owed_balls: Array<{ id: string; alarm: boolean }> }>(
        await harness.dispatcher.handleRequest(
          { jsonrpc: "2.0", id, method: "cli_inbox_status", params: { session: "@chief" } },
          "conn-owed",
        ),
      )
    harness.sendActionable("@chief", "taken work", "taken-request")
    harness.sendActionable("@chief", "untaken work", "untaken-request")
    harness.sendTakingStatus("@chief", "taken-request")
    const oneTaken = await readOwed("one-taken")
    expect(oneTaken.owed_count).toBe(1)
    expect(oneTaken.owed_balls.map((ball) => ball.id)).toEqual(["untaken-request"])

    harness.db
      .prepare("UPDATE pending_request SET expires_at = ? WHERE request_id = 'taken-request'")
      .run(Date.now() - 1)
    expect((await readOwed("taken-past-due")).owed_count).toBe(2)
    // A ball with no due (an assign) is never taken by a receipt that names no end.
    harness.db.prepare("UPDATE pending_request SET expires_at = NULL WHERE request_id = 'taken-request'").run()
    expect((await readOwed("taken-no-end")).owed_count).toBe(2)

    // An incident's message repoints on every assertion, so its taking is the quiet-until a receipt set.
    harness.db
      .prepare(
        "UPDATE pending_request SET request_kind = 'incident', expires_at = NULL WHERE request_id = 'untaken-request'",
      )
      .run()
    expect(await readOwed("incident-untaken")).toMatchObject({ owed_count: 2, owed_alarm_count: 1 })
    harness.db
      .prepare("UPDATE pending_request SET expires_at = ? WHERE request_id = 'untaken-request'")
      .run(Date.now() + 600_000)
    expect(await readOwed("incident-quiet")).toMatchObject({ owed_count: 1, owed_alarm_count: 0 })
    harness.db
      .prepare("UPDATE pending_request SET expires_at = ? WHERE request_id = 'untaken-request'")
      .run(Date.now() - 1)
    expect(await readOwed("incident-quiet-passed")).toMatchObject({ owed_count: 2, owed_alarm_count: 1 })
  })

  it("keeps taken obligations open without counting them as idle attention", async () => {
    const harness = createDispatcherHarness({ operatorCapability: "operator-test-secret" })
    cleanup = harness.dispose
    const readStatus = async (id: string) =>
      parseResult<{
        unread_count: number
        unread_ids: string[]
        oldest_unread_age_min: number
        oldest_unread_ts: number
        owed_count: number
        owed_alarm_count: number
        oldest_owed: {
          id: string
          sender: string
          age_ms: number
          summary: string | null
          alarm: boolean
        } | null
        owed_balls: Array<{
          id: string
          sender: string
          age_ms: number
          summary: string | null
          alarm: boolean
        }>
      }>(
        await harness.dispatcher.handleRequest(
          { jsonrpc: "2.0", id, method: "cli_inbox_status", params: { session: "@chief" } },
          "conn-drain",
        ),
      )

    expect(await readStatus("empty-status")).toMatchObject({
      unread_count: 0,
      owed_count: 0,
      owed_alarm_count: 0,
      oldest_owed: null,
      owed_balls: [],
    })

    const firstRequest = harness.sendActionable("@chief", "first historical request", "first-request")
    const secondRequest = harness.sendActionable("@chief", "second historical request")
    const thirdRequest = harness.sendActionable("@chief", "third historical request", "third-request")
    harness.sendTakingStatus("@chief", "fourth-request")
    const fourthRequest = harness.sendActionable("@chief", "fourth historical request", "fourth-request")
    harness.setPendingOpenedAt("first-request", 1_000)
    harness.setPendingOpenedAt(secondRequest.id, 2_000)
    harness.setPendingOpenedAt("third-request", 3_000)
    harness.setPendingOpenedAt("fourth-request", 4_000)

    harness.sendTakingStatus("@dev/2", firstRequest.id)
    const wrongOwner = await readStatus("wrong-owner-status")
    expect(wrongOwner.unread_count).toBe(4)
    // The ids travel WITH the count they explain (the Stop hook compares them
    // against the per-pane delivery ledger). Assert set membership, not order:
    // the projection's order is a display concern this field does not carry.
    expect(wrongOwner.unread_ids).toEqual(
      expect.arrayContaining([firstRequest.id, secondRequest.id, thirdRequest.id, fourthRequest.id]),
    )
    expect(wrongOwner.unread_ids).toHaveLength(4)
    harness.sendTakingStatus("@chief", firstRequest.id)
    expect(await readStatus("taken-oldest-is-not-actionable")).toMatchObject({
      unread_count: 3,
      oldest_unread_ts: 2_000,
    })

    const first = parseResult<InboxDrainResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "drain-1",
          method: "cli_inbox_drain",
          params: { session: "@chief", limit: 2, operator_capability: "operator-test-secret" },
        },
        "conn-drain",
      ),
    )
    expect(first.events.map((event) => event.content)).toEqual([
      "second historical request",
      "third historical request",
    ])
    expect(first.drained_count).toBe(2)
    expect(first.unread_count).toBe(3)

    const second = parseResult<InboxDrainResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "drain-2",
          method: "cli_inbox_drain",
          params: { session: "@chief", limit: 2, operator_capability: "operator-test-secret" },
        },
        "conn-drain",
      ),
    )
    expect(second.events.map((event) => event.content)).toEqual(["fourth historical request"])
    expect(second.drained_count).toBe(1)
    expect(second.unread_count).toBe(3)

    const clockRollbackReceipt = harness.sendTakingStatus("@chief", secondRequest.id)
    harness.setMessageTimestamp(clockRollbackReceipt.id, 1)
    harness.sendTakingStatus("@chief", "third-request")
    harness.sendTakingStatus("@chief", fourthRequest.id)
    harness.db.prepare("UPDATE pending_request SET request_kind = 'incident' WHERE request_id = 'fourth-request'").run()
    // 31092: a taken ball is owed again once its due passes; these four are past due, so all four are owed.
    harness.db.prepare("UPDATE pending_request SET expires_at = 1 WHERE recipient = '@chief'").run()
    const statusAfterDrain = await readStatus("status-after-drain")
    expect(statusAfterDrain).toMatchObject({
      unread_count: 0,
      oldest_unread_age_min: 0,
      oldest_unread_ts: 0,
      owed_count: 4,
      owed_alarm_count: 1,
      oldest_owed: {
        id: "first-request",
        sender: "daemon",
        age_ms: expect.any(Number),
        summary: null,
        alarm: false,
      },
    })
    expect(statusAfterDrain.owed_balls).toEqual([
      expect.objectContaining({ id: "first-request", sender: "daemon", alarm: false }),
      expect.objectContaining({ id: secondRequest.id, sender: "daemon", alarm: false }),
      expect.objectContaining({ id: "third-request", sender: "daemon", alarm: false }),
      expect.objectContaining({ id: "fourth-request", sender: "daemon", alarm: true }),
    ])

    const wait = parseResult<InboxWaitResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "wait-after-drain",
          method: "cli_inbox_wait",
          params: { session: "@chief", timeout_ms: 1 },
        },
        "conn-drain",
      ),
    )
    expect(wait.timed_out).toBe(true)
    expect(wait.unread_count).toBe(0)
    expect(wait.attention.actionable_unread).toEqual([])
    expect(wait.attention.pending_balls).toHaveLength(4)
    expect(harness.sessionCount("@chief")).toBe(0)
    expect(harness.sessionAnnouncements("@chief")).toEqual([])

    // @dev/11 REVISE (f3dc612e) + @cto REVISE (a479fd77):
    // `owed_count`, `owed_alarm_count`, and `oldest_owed` come from the complete owned set
    // (`pendingBalls` sorted oldest-first), while `owed_balls` is bounded to an oldest-first
    // preview of at most 10 rows.
    harness.db
      .prepare(
        "UPDATE pending_request SET request_kind = 'incident', opened_at = 1000 WHERE request_id = 'first-request'",
      )
      .run()
    harness.db
      .prepare("UPDATE pending_request SET request_kind = 'request', opened_at = 2000 WHERE request_id = ?")
      .run(secondRequest.id)
    harness.db
      .prepare(
        "UPDATE pending_request SET request_kind = 'request', opened_at = 3000 WHERE request_id = 'third-request'",
      )
      .run()
    harness.db
      .prepare(
        "UPDATE pending_request SET request_kind = 'request', opened_at = 4000 WHERE request_id = 'fourth-request'",
      )
      .run()
    for (let index = 5; index <= 12; index += 1) {
      const reqId = `bulk-request-${index}`
      harness.sendActionable("@chief", `bulk request ${index}`, reqId)
      harness.sendTakingStatus("@chief", reqId)
      harness.db
        .prepare(
          "UPDATE pending_request SET request_kind = 'request', opened_at = ?, expires_at = 1 WHERE request_id = ?",
        )
        .run(index * 1000, reqId)
    }
    const statusWith12 = await readStatus("status-12-with-older-alarm")
    expect(statusWith12.owed_count).toBe(12)
    expect(statusWith12.owed_alarm_count).toBe(1)
    expect(statusWith12.owed_balls).toHaveLength(10)
    expect(statusWith12.oldest_owed).toMatchObject({
      id: "first-request",
      sender: "daemon",
      alarm: true,
    })
    expect(statusWith12.owed_balls[0]).toMatchObject({
      id: "first-request",
      sender: "daemon",
      alarm: true,
    })
    expect(statusWith12.owed_balls.at(-1)).toMatchObject({
      id: "bulk-request-10",
      sender: "daemon",
      alarm: false,
    })

    // Youngest-alarm-beyond-preview case (@cto a479fd77 item 1):
    // When the only alarm is the 12th (youngest) ball, it sits beyond the 10-row `owed_balls`
    // preview, yet `owed_alarm_count` and `owed_count` still report 1 and 12 from the full set.
    harness.db
      .prepare(
        "UPDATE pending_request SET request_kind = 'request', opened_at = 1000 WHERE request_id = 'first-request'",
      )
      .run()
    harness.db
      .prepare(
        "UPDATE pending_request SET request_kind = 'incident', opened_at = 12000 WHERE request_id = 'bulk-request-12'",
      )
      .run()
    const statusWithYoungestAlarm = await readStatus("status-12-with-youngest-alarm-beyond-preview")
    expect(statusWithYoungestAlarm.owed_count).toBe(12)
    expect(statusWithYoungestAlarm.owed_alarm_count).toBe(1)
    expect(statusWithYoungestAlarm.owed_balls).toHaveLength(10)
    expect(statusWithYoungestAlarm.owed_balls.every((ball) => !ball.alarm)).toBe(true)
    expect(statusWithYoungestAlarm.oldest_owed).toMatchObject({
      id: "first-request",
      sender: "daemon",
      alarm: false,
    })
  })

  it("an operator inbox-drain acknowledges on the target's behalf by explicit intent, never stamps the target's read receipt, and --peek does neither (21757)", async () => {
    // Path 4 of the 21757 audit: this verb writes the mailbox cursor
    // privately (outside handleFetch). That is legitimate — an operator
    // draining a seat is an explicit receipt by intent — but it had no test,
    // and it must never pretend the target's model read its mailbox: the
    // attention-read stamp is what health:inbox-stale measures a seat by.
    const harness = createDispatcherHarness({ operatorCapability: "operator-test-secret" })
    cleanup = harness.dispose
    const cursorOf = (name: string) => harness.mailboxCursorSeq(name)
    const drain = async (id: string, params: Record<string, unknown>) =>
      parseResult<InboxDrainResult>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id,
            method: "cli_inbox_drain",
            params: { session: "@chief", operator_capability: "operator-test-secret", ...params },
          },
          "conn-drain",
        ),
      )

    harness.sendAttentionResponse("@chief", "an untracked verdict-class row the seat never read")
    expect(cursorOf("@chief")).toBe(0)
    expect(harness.mailboxAttentionReadAt("@chief")).toBeNull()

    const peeked = await drain("drain-peek", { peek: true })
    expect(peeked.events.map((event) => event.content)).toEqual(["an untracked verdict-class row the seat never read"])
    expect(cursorOf("@chief")).toBe(0)
    expect(harness.mailboxAttentionReadAt("@chief")).toBeNull()

    const drained = await drain("drain-ack", {})
    expect(drained.drained_count).toBe(1)
    expect(cursorOf("@chief")).toBeGreaterThan(0)
    expect(drained.unread_count).toBe(0)
    // Acknowledged for the seat — but the seat did not read: no receipt stamp.
    expect(harness.mailboxAttentionReadAt("@chief")).toBeNull()

    const again = await drain("drain-again", {})
    expect(again.events).toEqual([])
  })

  it("denies a registered role that tries to acknowledge another role's mailbox", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("conn-agent-7")
    await harness.register("conn-agent-7", {
      name: "@agent/7",
      pid: liveHolderPid,
      project: "/tmp/km-wt7",
    })
    harness.sendActionable("@chief", "chief-only request")
    harness.sendActionable("@agent/7", "agent-owned request")

    const denied = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "cross-role-drain",
          method: "cli_inbox_drain",
          params: { session: "@chief", limit: 10 },
        },
        "conn-agent-7",
      ),
    )
    expect(denied.message).toMatch(/bound to the authenticated current session.*session override/i)

    const selfAsserted = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "self-asserted-drain",
          method: "cli_inbox_drain",
          params: { session: "@agent/7", limit: 10 },
        },
        "conn-agent-7",
      ),
    )
    expect(selfAsserted.message).toMatch(/bound to the authenticated current session.*session override/i)

    const own = parseResult<InboxDrainResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "own-role-drain",
          method: "cli_inbox_drain",
          params: { limit: 10 },
        },
        "conn-agent-7",
      ),
    )
    expect(own.events.map((event) => event.content)).toEqual(["agent-owned request"])
    const chiefStatus = parseResult<{ unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "chief-status",
          method: "cli_inbox_status",
          params: { session: "@chief" },
        },
        "conn-agent-7",
      ),
    )
    expect(chiefStatus.unread_count).toBe(1)
  })

  it("reports indeterminate authority when no operator capability exists to evaluate", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.sendActionable("@chief", "must remain unread")

    const indeterminate = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "unconfigured-authority-drain",
          method: "cli_inbox_drain",
          params: { session: "@chief", limit: 10 },
        },
        "conn-untrusted",
      ),
    )
    expect(indeterminate).toMatchObject({
      code: -32004,
      message: expect.stringMatching(/could-not-evaluate.*operator capability is not configured/i),
      data: { kind: "could-not-evaluate", reason: "operator-capability-unconfigured" },
    })

    // A refusal that does not name a working read is how a seat concludes its
    // inbox is empty — four seats lost hours to exactly that on 2026-08-13, and
    // the remedy being handed round was `tribe log --limit 10`, whose ten rows
    // reach back 45 seconds of fleet-wide history with no attention projection.
    // The refusal must route the reader somewhere that actually works, and must
    // not send them to the one that reproduces the failure.
    const refusal = (indeterminate as { message: string }).message
    expect(refusal).toMatch(/`tribe inbox --json`/u)
    expect(refusal).not.toMatch(/MCP tribe\.fetch/u)
    expect(refusal).toMatch(/not empty/iu)
    // `tribe log` may appear ONLY as a warning against it, never as the remedy.
    expect(refusal).toMatch(/do not substitute[^.]*tribe log/iu)

    const status = parseResult<{ unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "chief-status-after-indeterminate",
          method: "cli_inbox_status",
          params: { session: "@chief" },
        },
        "conn-untrusted",
      ),
    )
    expect(status.unread_count).toBe(1)
  })

  /** @failure 30793: CLI peek advances no cursor but still stamps the owner's
   * attention-read time and deletes a prune notice nobody acknowledged.
   * Existing advance:false coverage checks only actionable cursor recovery.
   * @level l2
   * @consumer authenticated CLI inbox inspection; no new production seam */
  it("self inbox peek preserves every read fact until an owner consumes (30793)", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const name = "@agent/reader"
    const token = managedToken(name, "peek-read-facts")
    const { connId } = harness.connectClient()
    parseResult<RegisterResult>(
      await harness.register(connId, {
        name,
        pid: liveHolderPid,
        project: "/test",
        launchParentPid: process.pid,
        idToken: token,
        launchId: "peek-read-facts",
      }),
    )
    harness.sendAttentionResponse(name, "a verdict still owed to the owner")
    const ambientBody = "an ambient row beyond the bounded stdout prefix"
    harness.sendDaemonBroadcast("notify", ambientBody, "test-peek")
    harness.db
      .prepare("INSERT INTO mailbox_prunes (recipient, pruned_count, pruned_before, recorded_at) VALUES (?, 3, 1, 2)")
      .run(name)
    const state = () => ({
      ambient: harness.db.prepare("SELECT last_inbox_pull_seq FROM sessions WHERE name = ?").get(name),
      actionable: harness.mailboxCursorSeq(name),
      attentionRead: harness.mailboxAttentionReadAt(name),
      prune: harness.db.prepare("SELECT pruned_count FROM mailbox_prunes WHERE recipient = ?").get(name),
    })
    const before = state()
    const read = async (peek: boolean) =>
      parseResult<{
        structuredContent: {
          attention: { actionable_unread: Array<{ content: string }>; pruned?: { count: number } }
          events: Array<{ content: string }>
        }
      }>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "read-inbox",
            method: "cli_self_inbox_v1",
            params: { idToken: token, peek },
          },
          connId,
        ),
      ).structuredContent

    const inspected = await read(true)
    expect(inspected.attention.actionable_unread.map((row) => row.content)).toContain(
      "a verdict still owed to the owner",
    )
    expect(inspected.attention.pruned?.count).toBe(3)
    expect(state()).toEqual(before)

    // 30793: either original lossy consumer can omit the only body. A later
    // complete inspection must still recover it, with all four facts intact.
    const body = "a verdict still owed to the owner"
    expect(JSON.stringify(inspected.events)).not.toContain(body)
    expect(inspected.events.map((row) => row.content)).toContain(ambientBody)
    const json = JSON.stringify(inspected)
    expect(Buffer.from(json).indexOf(ambientBody)).toBeGreaterThanOrEqual(300)
    expect(Buffer.from(json).subarray(0, 300).toString()).not.toContain(ambientBody)
    const recovered = await read(true)
    expect(recovered.attention.actionable_unread).toEqual(inspected.attention.actionable_unread)
    expect(recovered.events.map((row) => row.content)).toContain(ambientBody)
    expect(state()).toEqual(before)

    const consumed = await read(false)
    expect(consumed.attention.actionable_unread).toEqual(inspected.attention.actionable_unread)
    expect(consumed.events).toEqual(inspected.events)
    expect(harness.mailboxCursorSeq(name)).toBeGreaterThan(before.actionable)
    expect(harness.mailboxAttentionReadAt(name)).not.toBeNull()
    expect(harness.db.prepare("SELECT pruned_count FROM mailbox_prunes WHERE recipient = ?").get(name)).toBeNull()
    expect((await read(true)).attention.actionable_unread).toEqual([])
  })

  it("01M3E1QX: a subagent transport that peeks with advance:false, receipt:false preserves read-once attention for the parent's default fetch", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.addPendingClient("conn-parent")
    await harness.register("conn-parent", { name: "@dev/11", pid: liveHolderPid, project: "/tmp/wt11" })
    harness.addTransport("conn-subagent", "conn-parent", liveHolderPid)
    const body = "an answered ruling the parent must see"
    harness.sendAttentionResponse("@dev/11", body)
    const fetch = async (connId: string, params: Record<string, unknown> = { limit: 50 }) =>
      parseResult<{ structuredContent: { attention: { actionable_unread: Array<{ content: string }> } } }>(
        await harness.dispatcher.handleRequest(
          { jsonrpc: "2.0", id: `fetch-${connId}`, method: "tribe.fetch", params },
          connId,
        ),
      ).structuredContent
    const bySubagentPeek = await fetch("conn-subagent", { limit: 50, advance: false, receipt: false })
    const byParent = await fetch("conn-parent")
    expect(bySubagentPeek.attention.actionable_unread.map((row) => row.content)).toContain(body)
    expect(byParent.attention.actionable_unread.map((row) => row.content)).toContain(body)
    expect((await fetch("conn-parent")).attention.actionable_unread).toEqual([])
  })

  it("counts attention-required responses through the canonical inbox projection", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.sendAttentionResponse("@chief", "the requested verdict is ready")

    const status = parseResult<{ unread_count: number; latest_type: string | null }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "chief-status-with-attention-response",
          method: "cli_inbox_status",
          params: { session: "@chief" },
        },
        "conn-untrusted",
      ),
    )

    expect(status).toMatchObject({ unread_count: 1, latest_type: "response" })
  })

  /** @failure 27959: a settled attention-required response must not survive a read that
   * returned its content. The drain returns the row's body and acknowledges the mailbox, so
   * a response that is still actionable afterwards sits in selectAttention's TRACKED branch,
   * whose exemption (22203) exists only for balls the recipient can take or settle. A response
   * is the answer itself, so once a read has returned its body the row must stop being
   * presented; if its sender tracked it, its ball stays in pending_balls until the recipient settles it by replying.
   * @cto 2026-10-07T11:43Z: (A) refused
   * (retiring on a count-only read drops an answer nobody read); the RED belongs on the drain.
   * @level l2
   * @consumer every seat whose /do loop drains its mailbox and then reads status */
  it("retires an attention-required response a drain returned, and status and wait agree afterwards (27959)", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const launchId = "settle-response-drain-launch"
    const token = managedToken("@agent/reader", launchId)
    const { connId } = harness.connectClient()
    await harness.register(connId, {
      name: "@agent/reader",
      pid: liveHolderPid,
      project: "/tmp/km",
      launchId,
      launchParentPid: process.pid,
      idToken: token,
    })
    const call = async <T>(id: string, method: string, params: Record<string, unknown>) =>
      parseResult<T>(await harness.dispatcher.handleRequest({ jsonrpc: "2.0", id, method, params }, connId))
    const launchParams = { launch_id: launchId, id_token: token }
    const status = () =>
      call<{ unread_count: number }>("post-drain-status", "cli_inbox_status_by_launch_v1", launchParams)

    harness.sendAttentionResponse("@agent/reader", "the requested verdict is ready")
    expect(
      (await call<{ unread_count: number }>("pre-drain-status", "cli_inbox_status_by_launch_v1", launchParams))
        .unread_count,
    ).toBe(1)

    // The drain returns the row's body and acknowledges the mailbox on its behalf.
    const drained = await call<InboxDrainResult>("the-drain", "cli_inbox_drain", { limit: 10 })
    expect(drained.events.map((event) => event.content)).toContain("the requested verdict is ready")

    // ...so a response nobody needs to answer is no longer actionable.
    expect((await status()).unread_count).toBe(0)

    const waited = await call<InboxWaitResult>("post-drain-wait", "cli_inbox_wait_by_launch_v1", {
      ...launchParams,
      timeout_ms: 1,
    })
    expect(waited).toMatchObject({ timed_out: true, unread_count: 0 })
    expect(waited.attention.actionable_unread).toEqual([])
  })

  /** @failure 27959 (tracked variant): the specimen response was sent WITH request tracking, so
   * it opens a ball and sits in selectAttention's TRACKED branch, which ignores the mailbox cursor
   * on purpose (22203). That exemption exists for balls the recipient can take or settle; a
   * response's ROW is different because the response IS the answer — once a content-delivering
   * read (the drain) has returned its body, the row must stop being presented, while its ball
   * (if the sender tracked it) stays in pending_balls until the recipient settles it by replying.
   * @cto 2026-10-07T11:43Z: (B) is the cure.
   * @level l2
   * @consumer a seat whose correspondents track their replies */
  it("does not let a response sent with request tracking survive the drain that returned it (27959)", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const launchId = "settle-tracked-response-launch"
    const token = managedToken("@agent/reader", launchId)
    const { connId } = harness.connectClient()
    await harness.register(connId, {
      name: "@agent/reader",
      pid: liveHolderPid,
      project: "/tmp/km",
      launchId,
      launchParentPid: process.pid,
      idToken: token,
    })
    // The sender is a managed seat too: under managedVerifier an explicit persona without its token is refused, and
    // that refusal warns, which a host that fails a test on console output reads as a red.
    const senderLaunchId = "settle-tracked-response-sender"
    harness.addPendingClient("conn-sender")
    await harness.register("conn-sender", {
      name: "@agent/sender",
      pid: liveHolderPid,
      project: "/tmp/km",
      launchId: senderLaunchId,
      launchParentPid: process.pid,
      idToken: managedToken("@agent/sender", senderLaunchId),
    })
    const sent = parseResult<{ structuredContent: SendResult }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "send-tracked-response",
          method: "tribe.send",
          params: { to: "@agent/reader", type: "response", message: "tracked answer", request: true },
        },
        "conn-sender",
      ),
    ).structuredContent
    expect(sent.sent).toBe(true)

    const call = async <T>(id: string, method: string, params: Record<string, unknown>) =>
      parseResult<T>(await harness.dispatcher.handleRequest({ jsonrpc: "2.0", id, method, params }, connId))
    const launchParams = { launch_id: launchId, id_token: token }

    expect(
      (await call<{ unread_count: number }>("tracked-pre-drain-status", "cli_inbox_status_by_launch_v1", launchParams))
        .unread_count,
    ).toBe(1)
    const drained = await call<InboxDrainResult>("tracked-drain", "cli_inbox_drain", { limit: 10 })
    expect(drained.events.map((event) => event.content)).toContain("tracked answer")

    expect(
      (await call<{ unread_count: number }>("tracked-post-drain-status", "cli_inbox_status_by_launch_v1", launchParams))
        .unread_count,
    ).toBe(0)
    const waited = await call<InboxWaitResult>("tracked-post-drain-wait", "cli_inbox_wait_by_launch_v1", {
      ...launchParams,
      timeout_ms: 1,
    })
    expect(waited).toMatchObject({ timed_out: true, unread_count: 0 })
    expect(waited.attention.actionable_unread).toEqual([])
    // The ball itself is NOT retired by the read: it stays open until the recipient settles it by replying.
    expect(waited.attention.pending_balls.length).toBeGreaterThan(0)
  })

  it("reports unauthenticated when an unregistered caller presents the wrong operator capability", async () => {
    const harness = createDispatcherHarness({ operatorCapability: "operator-test-secret" })
    cleanup = harness.dispose
    harness.sendActionable("@chief", "must remain unread")

    const denied = parseError(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "untrusted-drain",
          method: "cli_inbox_drain",
          params: { session: "@chief", limit: 10, operator_capability: "wrong-secret" },
        },
        "conn-untrusted",
      ),
    )
    expect(denied).toMatchObject({
      code: -32003,
      message: expect.stringMatching(/unauthenticated.*operator capability was rejected/i),
      data: { kind: "unauthenticated", reason: "operator-capability-rejected" },
    })

    const status = parseResult<{ unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "chief-status-after-denial",
          method: "cli_inbox_status",
          params: { session: "@chief" },
        },
        "conn-untrusted",
      ),
    )
    expect(status.unread_count).toBe(1)
  })
})

describe("dispatcher durable log projection", () => {
  it("keeps demoted daemon activity readable through cli_log", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    const sent = (
      [
        ["github:push", "pushed main", "github:push"],
        ["session", "session started", "daemon:session"],
      ] as const
    ).map(([type, content, topic]) => ({
      type,
      content,
      topic,
      message: harness.sendDaemonBroadcast(type, content, topic),
    }))

    const result = parseResult<{
      messages: Array<{ id: string; type: string; kind: string; content: string; topic: string | null }>
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "demoted-daemon-activity-log", method: "cli_log", params: { limit: 100 } },
        "conn-log",
      ),
    )

    for (const { content, message, topic, type } of sent) {
      expect(result.messages).toContainEqual(
        expect.objectContaining({ id: message.id, type, kind: "event", content, topic }),
      )
    }
  })

  it("filters correlation refs and reply ids by literal prefix without deriving controller policy", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose
    harness.sendWithRef("ball-controller:v1:owner-epoch:@agent/6:launch-1")
    harness.sendWithRef("ball-controller:v1:answer-sla:req-2")
    harness.sendWithRef("another-controller:v1:owner-epoch:@agent/7:launch-2")
    harness.sendReply("ball-rescue:v1:%40agent%2F6:launch-1")
    harness.sendReply("another-controller:v1:request-2")

    const result = parseResult<{
      messages: Array<{ ref: string | null; reply: string | null }>
      query: { all: boolean; ref_prefix: string | null; reply_prefix: string | null }
    }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "controller-journal",
          method: "cli_log",
          params: { all: true, ref_prefix: "ball-controller:v1:", reply_prefix: "ball-rescue:v1:" },
        },
        "conn-log",
      ),
    )

    expect(result.messages.map(({ ref, reply }) => ({ ref, reply }))).toEqual([
      { ref: "ball-controller:v1:owner-epoch:@agent/6:launch-1", reply: null },
      { ref: "ball-controller:v1:answer-sla:req-2", reply: null },
      { ref: null, reply: "ball-rescue:v1:%40agent%2F6:launch-1" },
    ])
    expect(result.query).toEqual({
      all: true,
      ref_prefix: "ball-controller:v1:",
      reply_prefix: "ball-rescue:v1:",
    })
  })
})

describe("dispatcher session announcement recovery (@ag/tribe/21052/19442)", () => {
  it("coalesces a reconnecting name without losing durable join events", async () => {
    const suppressWindowMs = 10_000
    let now = 100_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now)
    try {
      const harness = createDispatcherHarness({
        suppressWindowMs,
        socketStartedAt: now - suppressWindowMs - 1,
      })
      cleanup = harness.dispose

      // The daemon-start window has elapsed, so this exercises live adapter
      // churn rather than startup suppression. Every suppressed attempt must
      // re-arm the per-name window, while another name remains independent.
      const first = harness.connectClient()
      await registerMember(harness, first.connId, "@agent/6")
      now += 5_000
      first.socket.emitClose()

      now += 5_000
      const second = harness.connectClient()
      await registerMember(harness, second.connId, "@agent/6")
      now += 5_000
      second.socket.emitClose()

      // The boundary itself is outside the window; callers must not need an
      // undocumented extra millisecond before the next stable announcement.
      now += 10_000
      const stable = harness.connectClient()
      await registerMember(harness, stable.connId, "@agent/6")
      const independent = harness.connectClient()
      await registerMember(harness, independent.connId, "@agent/7")

      const announcements = harness.sessionAnnouncements("@agent/6")
      expect(announcements).toHaveLength(2)
      expect(announcements.every((content) => content.includes("@agent/6 joined (member)"))).toBe(true)
      expect(harness.sessionAnnouncements("@agent/7")).toHaveLength(1)
      expect(harness.sessionJoinEvents("@agent/6")).toHaveLength(3)
      expect(harness.sessionJoinEvents("@agent/7")).toHaveLength(1)
      expect(harness.sessionLeftEvents("@agent/6")).toHaveLength(2)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("suppresses both channel transitions during daemon startup without losing durable lifecycle events", async () => {
    const suppressWindowMs = 10_000
    let now = 200_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now)
    try {
      const harness = createDispatcherHarness({ suppressWindowMs, socketStartedAt: now })
      cleanup = harness.dispose

      const client = harness.connectClient()
      await registerMember(harness, client.connId, "@agent/6")
      // Even if this startup-created connection outlives the startup window,
      // a suppressed join must not later produce an orphan "left" line.
      now += 15_000
      client.socket.emitClose()

      expect(harness.sessionAnnouncements("@agent/6")).toEqual([])
      expect(harness.sessionJoinEvents("@agent/6")).toHaveLength(1)
      expect(harness.sessionLeftEvents("@agent/6")).toHaveLength(1)
    } finally {
      nowSpy.mockRestore()
    }
  })
})

describe("dispatcher inbox-wait parsing", () => {
  it("answers a pending long-poll with GOAWAY before dispatcher shutdown", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const wait = harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "shutdown-wait",
        method: "tribe.inbox.wait",
        params: { session: "@agent/wait", timeoutMs: 60_000 },
      },
      "conn-wait",
    )

    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
    harness.dispatcher.shutdown()

    await expect(wait.then(parseResult<InboxWaitResult>)).resolves.toMatchObject({
      status: "woken",
      timed_out: false,
      aborted: false,
      reconnect: true,
    })
  })

  it("wakes waits for actionable messages sent through a registered client context", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-sender")
    await harness.register("conn-sender", {
      name: "@agent/sender",
      pid: liveHolderPid,
      project: "/tmp/km-wt9",
      identitySid: "sid-01",
    })
    harness.addPendingClient("conn-wait")
    await harness.register("conn-wait", {
      name: "@agent/wait",
      pid: liveHolderPid,
      project: "/tmp/km-wt9",
      identitySid: "sid-02",
    })

    const wait = harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "wait",
        method: "tribe.inbox.wait",
        params: { session: "@agent/wait", timeoutMs: 100 },
      },
      "conn-wait",
    )

    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    parseResult(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "send",
          method: "tribe.send",
          params: {
            to: "@agent/wait",
            message: "wake inbox wait",
            type: "request",
          },
        },
        "conn-sender",
      ),
    )

    const result = parseResult<InboxWaitResult>(await wait)
    expect(result.session).toBe("@agent/wait")
    expect(result.unread_count).toBe(1)
    expect(result.timed_out).toBe(false)
    expect(result.aborted).toBe(false)
    expect(result).not.toHaveProperty("baseline_seq")
    expect(result.attention.actionable_unread).toEqual([expect.objectContaining({ content: "wake inbox wait" })])
    expect(result.attention.pending_balls).toEqual([expect.objectContaining({ recipient: "@agent/wait" })])
  })

  it("projects one tracked broadcast request consistently across every inbox surface", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const recipientLaunchId = "tracked-broadcast-launch"

    for (const [connId, name, identitySid] of [
      ["conn-sender", "@agent/sender", "sid-01"],
      ["conn-recipient", "@agent/recipient", "sid-02"],
      ["conn-other", "@agent/other", "sid-03"],
    ] as const) {
      harness.addPendingClient(connId)
      if (name === "@agent/recipient") {
        parseResult(
          await harness.register(connId, {
            name,
            pid: liveHolderPid,
            project: "/tmp/km-wt6",
            launchId: recipientLaunchId,
            launchParentPid: process.pid,
            idToken: managedToken(name, recipientLaunchId),
          }),
        )
      } else {
        parseResult(
          await harness.register(connId, {
            name,
            pid: liveHolderPid,
            project: "/tmp/km-wt6",
            launchId: identitySid,
            launchParentPid: process.pid,
            idToken: managedToken(name, identitySid),
          }),
        )
      }
    }

    const wait = harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "broadcast-wait",
        method: "tribe.inbox.wait",
        params: { session: "@agent/recipient", timeoutMs: 100 },
      },
      "conn-recipient",
    )

    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    const sent = parseResult<{ structuredContent: SendResult }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "broadcast-send",
          method: "tribe.send",
          params: {
            to: "*",
            message: "tracked broadcast work",
            type: "request",
            request: "tracked-broadcast",
            fanout: "first",
          },
        },
        "conn-sender",
      ),
    ).structuredContent
    harness.archiveMessage(sent.id)

    const status = parseResult<{
      unread_count: number
      latest_actionable_seq: number
      latest_message_id: string
      latest_type: string
    }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "broadcast-status",
          method: "cli_inbox_status_by_launch_v1",
          params: { launch_id: recipientLaunchId, id_token: managedToken("@agent/recipient", recipientLaunchId) },
        },
        "conn-untrusted",
      ),
    )
    const waited = parseResult<InboxWaitResult>(await wait)
    const delivery = parseResult<{ message: Record<string, unknown> | null }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "broadcast-delivery",
          method: "cli_inbox_delivery_by_launch_v1",
          params: {
            launch_id: recipientLaunchId,
            id_token: managedToken("@agent/recipient", recipientLaunchId),
            message_seq: status.latest_actionable_seq,
            message_id: status.latest_message_id,
          },
        },
        "conn-untrusted",
      ),
    )
    const drained = parseResult<InboxDrainResult>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "broadcast-drain",
          method: "cli_inbox_drain",
          params: { limit: 50 },
        },
        "conn-recipient",
      ),
    )
    const fetched = parseResult<{
      structuredContent: {
        attention: {
          actionable_unread: Array<{ id: string; content: string }>
          pending_balls: Array<{ request_id: string; recipient: string }>
        }
      }
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "broadcast-fetch", method: "tribe.fetch", params: { limit: 50 } },
        "conn-recipient",
      ),
    ).structuredContent
    const pending = parseResult<{
      structuredContent: { pending: Array<{ request_id: string; recipient: string }> }
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "broadcast-pending", method: "tribe.pending", params: {} },
        "conn-recipient",
      ),
    ).structuredContent
    const secondFetch = parseResult<{
      structuredContent: {
        attention: {
          actionable_unread: Array<{ id: string }>
          pending_balls: Array<{ request_id: string; recipient: string }>
        }
      }
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "broadcast-second-fetch", method: "tribe.fetch", params: { limit: 50 } },
        "conn-recipient",
      ),
    ).structuredContent
    const statusAfterDelivery = parseResult<{ unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "broadcast-status-after-delivery",
          method: "cli_inbox_status",
          params: { session: "@agent/recipient" },
        },
        "conn-untrusted",
      ),
    )

    expect(status.unread_count).toBe(1)
    expect(status).toMatchObject({
      latest_message_id: sent.id,
      latest_type: "request",
    })
    expect(status.latest_actionable_seq).toBeGreaterThan(0)
    expect(delivery.message).toMatchObject({
      seq: status.latest_actionable_seq,
      id: sent.id,
      type: "request",
      sender: "@agent/sender",
      content: "tracked broadcast work",
    })
    expect(waited).toMatchObject({ status: "woken", unread_count: 1, timed_out: false })
    expect(waited.attention.actionable_unread).toEqual([expect.objectContaining({ content: "tracked broadcast work" })])
    expect(drained.events).toEqual([])
    expect(fetched.attention.actionable_unread).toEqual([
      expect.objectContaining({ content: "tracked broadcast work" }),
    ])
    expect(fetched.attention.pending_balls).toEqual([
      expect.objectContaining({ request_id: "tracked-broadcast", recipient: "@agent/recipient" }),
    ])
    expect(pending.pending).toEqual([
      expect.objectContaining({ request_id: "tracked-broadcast", recipient: "@agent/recipient" }),
    ])
    expect(statusAfterDelivery.unread_count).toBe(1)
    expect(secondFetch.attention.actionable_unread).toEqual([
      expect.objectContaining({ content: "tracked broadcast work" }),
    ])
    expect(secondFetch.attention.pending_balls).toEqual([
      expect.objectContaining({ request_id: "tracked-broadcast", recipient: "@agent/recipient" }),
    ])

    parseResult(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "broadcast-taking",
          method: "tribe.send",
          params: {
            to: "@agent/sender",
            message: "TAKING — owner=@agent/recipient",
            type: "status",
            ref: "tracked-broadcast",
          },
        },
        "conn-recipient",
      ),
    )
    const statusAfterTaking = parseResult<{ unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "broadcast-status-after-taking",
          method: "cli_inbox_status",
          params: { session: "@agent/recipient" },
        },
        "conn-untrusted",
      ),
    )
    const otherStatusAfterTaking = parseResult<{ unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "other-broadcast-status-after-taking",
          method: "cli_inbox_status",
          params: { session: "@agent/other" },
        },
        "conn-untrusted",
      ),
    )
    const otherAfterTaking = parseResult<{
      structuredContent: { attention: { actionable_unread: Array<{ content: string }> } }
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "other-broadcast-fetch-after-taking", method: "tribe.fetch", params: { limit: 50 } },
        "conn-other",
      ),
    ).structuredContent
    const afterTaking = parseResult<{
      structuredContent: {
        attention: {
          actionable_unread: Array<{ id: string }>
          pending_balls: Array<{ request_id: string; recipient: string }>
        }
      }
    }>(
      await harness.dispatcher.handleRequest(
        { jsonrpc: "2.0", id: "broadcast-fetch-after-taking", method: "tribe.fetch", params: { limit: 50 } },
        "conn-recipient",
      ),
    ).structuredContent

    expect(statusAfterTaking.unread_count).toBe(0)
    expect(afterTaking.attention.actionable_unread).toEqual([])
    expect(afterTaking.attention.pending_balls).toEqual([
      expect.objectContaining({ request_id: "tracked-broadcast", recipient: "@agent/recipient" }),
    ])
    expect(otherStatusAfterTaking.unread_count).toBe(1)
    expect(otherAfterTaking.attention.actionable_unread).toEqual([
      expect.objectContaining({ content: "tracked broadcast work" }),
    ])

    const duplicateWait = harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "duplicate-broadcast-wait",
        method: "tribe.inbox.wait",
        params: { session: "@agent/recipient", timeoutMs: 40 },
      },
      "conn-recipient",
    )
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
    parseResult(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "duplicate-broadcast-send",
          method: "tribe.send",
          params: {
            to: "*",
            message: "duplicate tracked broadcast id",
            type: "request",
            request: "tracked-broadcast",
          },
        },
        "conn-sender",
      ),
    )

    await expect(duplicateWait.then(parseResult<InboxWaitResult>)).resolves.toMatchObject({
      status: "timeout",
      unread_count: 0,
      timed_out: true,
    })
  })

  it("caps the full MCP window and wakes only an opted-in requester on its validated reply", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    for (const [connId, name, identitySid] of [
      ["conn-requester", "@requester", "sid-01"],
      ["conn-responder", "@responder", "sid-02"],
    ] as const) {
      harness.addPendingClient(connId)
      await registerMember(harness, connId, name, identitySid)
    }

    parseResult(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "request",
          method: "tribe.send",
          params: {
            to: "@responder",
            message: "please respond",
            type: "request",
            request: "req-correlated",
          },
        },
        "conn-requester",
      ),
    )

    const wait = harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "wait-correlated",
        method: "tribe.inbox.wait",
        params: {
          session: "@requester",
          timeout_ms: 24 * 60 * 60_000,
          wake_on_correlated_reply: true,
        },
      },
      "conn-requester",
    )

    parseResult(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "reply",
          method: "tribe.send",
          params: {
            to: "@requester",
            message: "correlated reply",
            type: "response",
            reply: "req-correlated",
          },
        },
        "conn-responder",
      ),
    )

    await expect(wait.then(parseResult<InboxWaitResult>)).resolves.toMatchObject({
      session: "@requester",
      // Was asserted as 0 while the wait is being woken BY a validated reply that
      // attention then carries — the payload said "nothing unread" in the same
      // breath as handing the reply over. The count now reconciles both
      // projections and never under-reports; the wake behaviour under test
      // (only the opted-in requester wakes, on its own validated reply) is
      // unchanged and still asserted by the surrounding fields.
      unread_count: 1,
      effective_timeout_ms: 30 * 60_000,
      timed_out: false,
      aborted: false,
    })
  })

  it("uses the same timeoutMs fallback accepted by the MCP handler", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    const wait = harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "wait",
        method: "tribe.inbox.wait",
        params: { session: "@agent/wait", timeoutMs: 0 },
      },
      "conn-wait",
    )

    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    harness.sendActionable("@agent/wait")

    const result = parseResult<InboxWaitResult>(await wait)
    expect(result.session).toBe("@agent/wait")
    expect(result.unread_count).toBe(0)
    expect(result.timed_out).toBe(true)
    expect(result.aborted).toBe(false)
    expect(result.attention).toEqual({
      actionable_unread: [],
      pending_balls: [],
      pending_balls_summary: {
        total: 0,
        owed_count: 0,
        acknowledged_incident_count: 0,
        oldest_age_ms: 0,
        truncated: false,
        newest_overdue_due_at: null,
      },
      sent_offline_balls: [],
      sent_offline_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
    })
  })

  it("records an inbox-wait attention receipt for the authenticated caller, never an explicit target", async () => {
    const harness = createDispatcherHarness()
    cleanup = harness.dispose

    harness.addPendingClient("conn-reader")
    await harness.register("conn-reader", {
      name: "@agent/reader",
      pid: liveHolderPid,
      project: "/tmp/km-wt-reader",
    })

    const receiptAt = Date.now() + 5_000
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(receiptAt)
    try {
      const result = parseResult<InboxWaitResult>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "wait-explicit-target",
            method: "tribe.inbox.wait",
            params: { session: "@agent/other", timeoutMs: 0 },
          },
          "conn-reader",
        ),
      )
      expect(result.timed_out).toBe(true)
      expect(harness.mailboxAttentionReadAt("@agent/reader")).toBe(receiptAt)
      expect(harness.mailboxAttentionReadAt("@agent/other")).toBeNull()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("records a launch-correlated CLI wait receipt but never an explicit operator wait receipt", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const launchId = "managed-inbox-reader"
    const name = "@agent/launch-reader"
    const { connId } = harness.connectClient()
    await harness.register(connId, {
      name,
      pid: liveHolderPid,
      project: "/tmp/km-wt-launch-reader",
      launchId,
      launchParentPid: process.pid,
      idToken: managedToken(name, launchId),
    })

    const receiptAt = Date.now() + 5_000
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(receiptAt)
    try {
      const explicit = parseResult<InboxWaitResult & { baseline_seq: number }>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "wait-explicit-operator",
            method: "cli_inbox_wait",
            params: { session: name, timeoutMs: 0 },
          },
          "conn-cli",
        ),
      )
      expect(explicit.timed_out).toBe(true)
      expect(explicit.baseline_seq).toBe(0)
      expect(harness.mailboxAttentionReadAt(name)).toBeNull()

      const correlated = parseResult<InboxWaitResult & { baseline_seq: number }>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "wait-launch-correlated",
            method: "cli_inbox_wait_by_launch_v1",
            params: { launch_id: launchId, id_token: managedToken(name, launchId), timeoutMs: 0 },
          },
          "conn-cli",
        ),
      )
      expect(correlated.timed_out).toBe(true)
      expect(correlated.baseline_seq).toBe(0)
      expect(harness.mailboxAttentionReadAt(name)).toBe(receiptAt)
    } finally {
      nowSpy.mockRestore()
    }
  })

  // 24664: a parked wait is consumer evidence only when the mailbox owner is the
  // one waiting, attributed exactly like the read receipt above. Each owner form
  // gets its own seat: a wake leaves an unread actionable that would end the
  // next fresh wait on the same mailbox at once.
  it("reports mailbox authority separately from canonical read progress", async () => {
    const harness = createDispatcherHarness({ identityVerifier: managedVerifier })
    cleanup = harness.dispose
    const launchId = "managed-consumer"
    const cliSeat = "@agent/consumer-cli"
    const mcpSeat = "@agent/consumer-mcp"
    const cliOwner = harness.connectClient()
    await harness.register(cliOwner.connId, {
      name: cliSeat,
      pid: liveHolderPid,
      project: "/tmp/km-wt-consumer-cli",
      launchId,
      launchParentPid: process.pid,
      idToken: managedToken(cliSeat, launchId),
    })
    const mcpOwner = harness.connectClient()
    parseResult(
      await harness.register(mcpOwner.connId, {
        name: mcpSeat,
        pid: liveHolderPid,
        project: "/tmp/km-wt-consumer-mcp",
        launchId: "sid-0d",
        launchParentPid: process.pid,
        idToken: managedToken(mcpSeat, "sid-0d"),
      }),
    )
    const watcher = harness.connectClient()
    await harness.register(watcher.connId, {
      name: "watcher",
      pid: liveHolderPid,
      project: "/tmp/km-wt-watcher",
    })
    const member = async (name: string) =>
      parseResult<{ structuredContent: { sessions: Array<Record<string, unknown>> } }>(
        await harness.dispatcher.handleRequest(
          { jsonrpc: "2.0", id: `members-${name}`, method: "tribe.members", params: {} },
          watcher.connId,
        ),
      ).structuredContent.sessions.find((session) => session.name === name)
    const wait = (id: string, method: string, params: Record<string, unknown>, connId: string) =>
      harness.dispatcher.handleRequest({ jsonrpc: "2.0", id, method, params: { timeoutMs: 60_000, ...params } }, connId)
    const parked = () => new Promise((resolveParked) => setTimeout(resolveParked, 20))
    const unobserved = {
      delivery: "pull",
      mailbox_read_capability: {
        state: "available",
        evidence_kind: "observed",
        reason: "self-mailbox-authority-token",
      },
      mailbox_progress: {
        state: "unobserved",
        scope: "mailbox-name",
        last_attention_read_at_ms: null,
        last_attention_read_age_ms: null,
        reason: "no-canonical-read-receipt",
      },
    }
    const observed = {
      mailbox_read_capability: unobserved.mailbox_read_capability,
      mailbox_progress: expect.objectContaining({
        state: "observed",
        scope: "mailbox-name",
        last_attention_read_at_ms: expect.any(Number),
        last_attention_read_age_ms: expect.any(Number),
      }),
    }

    expect(await member(cliSeat)).toMatchObject(unobserved)
    const operatorCli = wait("operator-cli", "cli_inbox_wait", { session: cliSeat }, "conn-operator")
    const operatorMcp = wait("operator-mcp", "tribe.inbox.wait", { session: cliSeat }, watcher.connId)
    await parked()
    expect(await member(cliSeat)).toMatchObject(unobserved)
    const ownerCli = wait(
      "owner-cli",
      "cli_inbox_wait_by_launch_v1",
      { launch_id: launchId, id_token: managedToken(cliSeat, launchId) },
      "conn-cli",
    )
    await parked()
    // Authority comes from the registered token already; parking a wait does
    // not advance the canonical mailbox-read receipt.
    expect(await member(cliSeat)).toMatchObject(unobserved)
    harness.sendActionable(cliSeat, "wake every wait on this mailbox")
    await Promise.all([operatorCli, operatorMcp, ownerCli])
    expect(await member(cliSeat)).toMatchObject(observed)

    expect(await member(mcpSeat)).toMatchObject(unobserved)
    const ownerMcp = wait("owner-mcp", "tribe.inbox.wait", {}, mcpOwner.connId)
    await parked()
    expect(await member(mcpSeat)).toMatchObject(unobserved)
    harness.sendActionable(mcpSeat, "wake the owner's own wait")
    await ownerMcp
    // An owner's resolved wait consumes the message and advances canonical
    // read progress; its authority remains a separate token-backed fact.
    expect(await member(mcpSeat)).toMatchObject(observed)
  })
})

function createDispatcherHarness(
  options: {
    suppressWindowMs?: number
    socketStartedAt?: number
    operatorCapability?: string
    retiredNames?: ReadonlySet<string>
    identityVerifier?: LoadedIdentityVerifier
    requiredIncidentEmitters?: readonly string[]
  } = {},
) {
  const tempDir = mkdtempSync(join(tmpdir(), "tribe-dispatcher-"))
  const scope = createScope("dispatcher-self-registration-test")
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
  const { registry } = withClientRegistry()(createBaseTribe({ scope }))
  const { clients, socketToClient } = registry
  const transportLifetimeEvents: Array<{ type: "connected" | "disconnected"; sessionId: string }> = []
  const healthLogs: Array<{ message: string; type: string }> = []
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
      recallDbPath: join(tempDir, "recall.sqlite"),
      vaultDbPath: null,
      idleQuitAfterSec: -1,
      idleQuitSource: "flag" as const,
      inheritFd: null,
      focusPollMs: 60_000,
      summaryPollMs: 120_000,
      summarizerMode: "off" as const,
      recallEnabled: false,
      operatorCapability: options.operatorCapability ?? null,
      requiredIncidentEmitters: options.requiredIncidentEmitters,
    },
    db,
    stmts,
    daemonCtx,
    recall: null,
    registry: {
      ...registry,
      markTransportConnected(sessionId: string) {
        transportLifetimeEvents.push({ type: "connected", sessionId })
        registry.markTransportConnected(sessionId)
      },
      markTransportDisconnected(sessionId: string) {
        transportLifetimeEvents.push({ type: "disconnected", sessionId })
        registry.markTransportDisconnected(sessionId)
      },
    },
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
      startedAt: options.socketStartedAt ?? Date.now(),
      handedOff: false,
    },
  }
  const daemon = withDispatcher({
    suppressWindowMs: options.suppressWindowMs ?? Number.MAX_SAFE_INTEGER,
    retiredNames: options.retiredNames,
    identityVerifier: options.identityVerifier,
  })(shape)

  return {
    db,
    socketPath: shape.config.socketPath,
    dispatcher: daemon.dispatcher,
    async register(
      connId: string,
      params: {
        name: string
        pid: number
        project: string
        launchId?: string
        launchParentPid?: number
        idToken?: string
        filterMode?: string
        /** A readable mailbox: the sid a verified identity token records on the row (25074 3d-3). This harness
         *  loads no verifier, so the sid is written the way the dispatcher records it after the register. */
        identitySid?: string
      },
    ) {
      const { identitySid, ...registerParams } = params
      const req: JsonRpcRequest = {
        jsonrpc: "2.0",
        id: `register-${connId}`,
        method: "register",
        params: {
          ...registerParams,
          role: "member",
          projectName: "km-wt9",
          projectId: "test-project",
          delivery: "pull",
          protocolVersion: TRIBE_PROTOCOL_VERSION,
        },
      }
      const response = await daemon.dispatcher.handleRequest(req, connId)
      if (identitySid !== undefined) {
        db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE name = ?").run(
          identitySid,
          params.name,
        )
      }
      return response
    },
    sendActionable(recipient: string, content: string = "wake inbox wait", request?: string) {
      return sendMessage(
        daemonCtx,
        recipient,
        content,
        "request",
        undefined,
        undefined,
        "direct",
        {},
        request === undefined ? {} : { request },
      )
    },
    sendDaemonBroadcast(type: string, content: string, topic: string) {
      return sendMessage(daemonCtx, "*", content, type, undefined, undefined, "broadcast", { topic })
    },
    sendTakingStatus(owner: string, ref: string) {
      const ownerCtx = createTribeContext({
        db,
        stmts,
        sessionId: `taking-${owner}`,
        sessionRole: "member",
        initialName: owner,
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
        onMessageInserted: undefined,
      })
      return sendMessage(ownerCtx, daemonCtx.getName(), `taking ${ref}`, "status", undefined, ref, "direct")
    },
    setMessageTimestamp(id: string, ts: number) {
      db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(ts, id)
    },
    archiveMessage(id: string) {
      const liveBefore = (db.prepare("SELECT COUNT(*) AS count FROM messages").get() as { count: number }).count
      db.prepare("UPDATE messages SET ts = ?").run(Date.now() - 10_000)
      const result = runRetentionSweep(db, stmts, {
        archiveWindowMs: 1,
        deleteWindowMs: 60_000,
        deleteEnabled: false,
        batchSize: Math.max(liveBefore, 1),
        liveWindowMs: 7 * 24 * 60 * 60 * 1000,
      })
      const target = db.prepare("SELECT id FROM messages_archive WHERE id = ?").get(id)
      const liveAfter = (db.prepare("SELECT COUNT(*) AS count FROM messages").get() as { count: number }).count
      if (result.archiveMove.moved !== liveBefore || target === null || liveAfter !== 0) {
        throw new Error(
          `expected retention to empty the ${liveBefore}-row hot journal and archive ${JSON.stringify(id)}; ` +
            `moved=${result.archiveMove.moved} target_found=${target !== null} live_after=${liveAfter}`,
        )
      }
    },
    setPendingOpenedAt(requestId: string, openedAt: number) {
      db.prepare("UPDATE pending_request SET opened_at = ? WHERE request_id = ?").run(openedAt, requestId)
    },
    sendAttentionResponse(recipient: string, content: string) {
      return sendMessage(daemonCtx, recipient, content, "response", undefined, undefined, "direct")
    },
    sendWithRef(ref: string) {
      sendMessage(daemonCtx, "@fleet", `effect ${ref}`, "notify", undefined, ref, "direct")
    },
    sendReply(reply: string) {
      sendMessage(daemonCtx, "@controller", `reply ${reply}`, "verdict", undefined, undefined, "direct", {}, { reply })
    },
    transportLifetimeEvents() {
      return [...transportLifetimeEvents]
    },
    healthLogs() {
      return [...healthLogs]
    },
    connectClient(): { connId: string; name: string; socket: TestSocket; sessionId: string } {
      const socket = createTestSocket()
      daemon.dispatcher.handleConnection(socket)
      const connId = socketToClient.get(socket)
      if (!connId) throw new Error("dispatcher did not register the connected socket")
      const registered = clients.get(connId)
      const name = registered?.name
      const sessionId = registered?.ctx.sessionId
      if (!name) throw new Error("dispatcher did not name the connected socket")
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new Error("dispatcher did not assign a session id to the connected socket")
      }
      return { connId, name, socket, sessionId }
    },
    messageSender(id: string): string | null {
      const row = db.prepare("SELECT sender FROM messages WHERE id = ?").get(id) as { sender: string } | null
      return row?.sender ?? null
    },
    messageProvenance(id: string): {
      sender: string
      sender_authority: string | null
      session_id: string | null
    } | null {
      return (
        (db.prepare("SELECT sender, sender_authority, session_id FROM messages WHERE id = ?").get(id) as {
          sender: string
          sender_authority: string | null
          session_id: string | null
        } | null) ?? null
      )
    },
    sessionAnnouncements(name: string): string[] {
      const rows = db
        .prepare("SELECT content FROM messages WHERE type = 'session' ORDER BY ts ASC, id ASC")
        .all() as Array<{ content: string }>
      return rows.map((row) => row.content).filter((content) => content.includes(name))
    },
    sessionCount(name: string): number {
      const row = db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE name = ?").get(name) as { count: number }
      return row.count
    },
    mailboxAttentionReadAt(name: string): number | null {
      const row = db.prepare("SELECT last_attention_read_at FROM mailbox_cursors WHERE recipient = ?").get(name) as {
        last_attention_read_at: number | null
      } | null
      return row?.last_attention_read_at ?? null
    },
    mailboxCursorSeq(name: string): number {
      const row = db.prepare("SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = ?").get(name) as {
        last_actionable_seq: number
      } | null
      return row?.last_actionable_seq ?? 0
    },
    sessionFilter(name: string): { mode: string; until: number | null; mute: string | null } | undefined {
      const row = db
        .prepare("SELECT filter_mode, filter_until, filter_mute FROM sessions WHERE name = ?")
        .get(name) as { filter_mode: string; filter_until: number | null; filter_mute: string | null } | null
      return row ? { mode: row.filter_mode, until: row.filter_until, mute: row.filter_mute } : undefined
    },
    setSessionFilter(name: string, filter: { mode: string; until: number | null; mute: string | null }): void {
      db.prepare(
        "UPDATE sessions SET filter_mode = $mode, filter_until = $until, filter_mute = $mute WHERE name = $name",
      ).run({ $name: name, $mode: filter.mode, $until: filter.until, $mute: filter.mute })
    },
    sessionJoinEvents(name: string): Array<{ name: string }> {
      const rows = db
        .prepare("SELECT content FROM messages WHERE type = 'event.session.joined' ORDER BY ts ASC, id ASC")
        .all() as Array<{ content: string }>
      return rows.map((row) => JSON.parse(row.content) as { name: string }).filter((event) => event.name === name)
    },
    sessionLeftEvents(name: string): Array<{ name: string }> {
      const rows = db
        .prepare("SELECT content FROM messages WHERE type = 'event.session.left' ORDER BY ts ASC, id ASC")
        .all() as Array<{ content: string }>
      return rows.map((row) => JSON.parse(row.content) as { name: string }).filter((event) => event.name === name)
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
        recall: { sessionId: null, claudePid: null },
      })
      socketToClient.set(socket, connId)
      return socket
    },
    addTransport(connId: string, canonicalConnId: string, pid: number): TestSocket {
      const canonical = clients.get(canonicalConnId)
      if (!canonical) throw new Error(`canonical client ${canonicalConnId} not found`)
      const socket = createTestSocket()
      registry.attachTransport(connId, {
        ...canonical,
        socket,
        id: connId,
        pid,
        registeredAt: canonical.registeredAt + 1,
        lastActivityAt: canonical.lastActivityAt + 1,
      })
      socketToClient.set(socket, connId)
      return socket
    },
    async dispose() {
      await scope[Symbol.asyncDispose]()
    },
  }
}

function parseResult<T>(line: string): T {
  const response = JSON.parse(line) as JsonRpcResponse<T>
  expect(response.error).toBeUndefined()
  expect(response.result).toBeDefined()
  return response.result as T
}

function readSocketLine(socket: NetSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ""
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      const newline = buffer.indexOf("\n")
      if (newline < 0) return
      cleanupListeners()
      resolve(buffer.slice(0, newline))
    }
    const onError = (error: Error) => {
      cleanupListeners()
      reject(error)
    }
    const cleanupListeners = () => {
      socket.off("data", onData)
      socket.off("error", onError)
    }
    socket.on("data", onData)
    socket.on("error", onError)
  })
}

async function registerMember(
  harness: ReturnType<typeof createDispatcherHarness>,
  connId: string,
  name: string,
  identitySid?: string,
): Promise<RegisterResult> {
  return parseResult<RegisterResult>(
    await harness.register(connId, {
      name,
      pid: liveHolderPid,
      project: "/tmp/km-wt6",
      identitySid,
    }),
  )
}

function parseError(line: string): { code: number; message: string; data?: unknown } {
  const response = JSON.parse(line) as JsonRpcResponse<unknown>
  expect(response.result).toBeUndefined()
  expect(response.error).toBeDefined()
  return response.error!
}

function createTestSocket(): TestSocket {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const socket = {
    destroyedByDispatcher: false,
    destroyed: false,
    writable: true,
    writes: [] as string[],
    // A real socket reports the flush through the callback; the dispatcher
    // acknowledges the mailbox from there (39440), so the fake must honour it.
    write(payload: string | Uint8Array, callback?: (error?: Error | null) => void) {
      this.writes.push(String(payload))
      callback?.()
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
    on(event: string, handler: (...args: unknown[]) => void) {
      const eventHandlers = handlers.get(event) ?? []
      eventHandlers.push(handler)
      handlers.set(event, eventHandlers)
      return this
    },
    once(event: string, handler: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => {
        handlers.set(
          event,
          (handlers.get(event) ?? []).filter((candidate) => candidate !== wrapped),
        )
        handler(...args)
      }
      const eventHandlers = handlers.get(event) ?? []
      eventHandlers.push(wrapped)
      handlers.set(event, eventHandlers)
      return this
    },
    emitData(payload: string | Uint8Array) {
      const chunk = Buffer.from(payload)
      for (const handler of handlers.get("data") ?? []) handler(chunk)
    },
    markDestroyed() {
      this.destroyed = true
      this.writable = false
    },
    emitClose(hadError = false) {
      for (const handler of handlers.get("close") ?? []) handler(hadError)
    },
    emitError(error: Error) {
      for (const handler of handlers.get("error") ?? []) handler(error)
    },
  }
  return socket as unknown as TestSocket
}

function captureDispatcherLogs(): LogEvent[] {
  const events: LogEvent[] = []
  const previousLogLevel = getLogLevel()
  setLogLevel("debug")
  setSuppressConsole(true)
  const unsubscribe = addWriter({ ns: "tribe:dispatcher" }, (_formatted, _level, _namespace, event) => {
    if (event.kind === "log") events.push(event)
  })
  logCleanups.push(() => {
    unsubscribe()
    setLogLevel(previousLogLevel)
    setSuppressConsole(false)
  })
  return events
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
 * @failure Loss of required incident policy permits managed reads or writes, or stops unrelated traffic.
 * @level l1
 * @consumer The three managed incident producers (28044 AC1).
 * Existing registration tests verify tokens but do not require emitter authority on each operation.
 */
describe("managed incident policy availability (28044)", () => {
  /** @failure A landing that ADDS an emitter is refused from the boot snapshot before the current module is asked,
   *          so the promotion never takes effect for that emitter.
   * @level l1
   * @consumer Managed incident reads across a landing (28921 review).
   */
  it("admits an emitter a promotion ADDED, asking the current policy instead of the boot snapshot", async () => {
    const emitter = "coordination-watch"
    const token = managedToken(emitter, "watch-sid")
    const identityVerifier: LoadedIdentityVerifier = {
      path: "/test/promoted-policy.ts",
      suppliesGen: true,
      verify: async () => ({ result: "verified", actor: emitter, kind: "service", sid: "watch-sid", gen: 1 }),
      readIncidentPolicy: () => ({
        emitters: ["longproc-reading"], // a stale cached list: it must never decide the grant
        // The CURRENT module ADDED the emitter, and the SAME answer names the list it used (28921 review).
        authorize: async (identity, requested) => ({
          allow: identity.kind === "service" && identity.actor === requested,
          emitters: ["longproc-reading", emitter],
        }),
      }),
    }
    const harness = createDispatcherHarness({ identityVerifier, requiredIncidentEmitters: [emitter] })
    cleanup = harness.dispose
    const connection = harness.connectClient()
    const registered = JSON.parse(
      await harness.register(connection.connId, {
        name: emitter,
        pid: process.pid,
        project: "/test",
        launchParentPid: process.ppid,
        idToken: token,
      }),
    ) as { error?: unknown }
    expect(registered.error).toBeUndefined()
    const call = async (method: string, params: Record<string, unknown>) =>
      JSON.parse(
        await harness.dispatcher.handleRequest({ jsonrpc: "2.0", id: method, method, params }, connection.connId),
      ) as { error?: { message: string }; result?: unknown }
    // The current module manages it, so the read is admitted even though the boot snapshot does not name it.
    expect((await call("tribe.pending", { emitter })).error).toBeUndefined()
    // Control: an emitter in NEITHER list is still refused, by the same reason.
    const unmanaged = await call("tribe.pending", { emitter: "not-managed-anywhere" })
    expect(unmanaged.error?.message).toContain("emitter is not managed by this host policy")
    expect(connection.socket.destroyed).toBe(false)
  })

  /** @failure An emitter a promotion REMOVED is still granted on its next operation: the boot snapshot names it, so
   *          a cached membership hit short-circuits the fresh child and the stale grant stands.
   * @level l1
   * @consumer Managed incident reads across a landing (28921 review).
   */
  it("refuses an emitter a promotion REMOVED, reading membership from the same fresh answer", async () => {
    const emitter = "workmon"
    const token = managedToken(emitter, "workmon-sid")
    let current: readonly string[] = [emitter]
    const identityVerifier: LoadedIdentityVerifier = {
      path: "/test/removed-policy.ts",
      suppliesGen: true,
      verify: async () => ({ result: "verified", actor: emitter, kind: "service", sid: "workmon-sid", gen: 1 }),
      readIncidentPolicy: () => ({
        emitters: [emitter], // the cached list: it still names the emitter after the removal, as a snapshot would
        // This authorizer allows the actor either way, so the list in THIS same answer is the only thing that can
        // refuse the operation (28921 review).
        authorize: async (identity, requested) => ({
          allow: identity.kind === "service" && identity.actor === requested,
          emitters: current,
        }),
      }),
    }
    const harness = createDispatcherHarness({ identityVerifier, requiredIncidentEmitters: [emitter] })
    cleanup = harness.dispose
    const connection = harness.connectClient()
    const registered = JSON.parse(
      await harness.register(connection.connId, {
        name: emitter,
        pid: process.pid,
        project: "/test",
        launchParentPid: process.ppid,
        idToken: token,
      }),
    ) as { error?: unknown }
    expect(registered.error).toBeUndefined()
    const call = async (method: string, params: Record<string, unknown>) =>
      JSON.parse(
        await harness.dispatcher.handleRequest({ jsonrpc: "2.0", id: method, method, params }, connection.connId),
      ) as { error?: { message: string }; result?: unknown }
    // Control: while the CURRENT module still names the emitter, the read is admitted — so the refusal below is the
    // membership read and not some other gate on this path.
    expect((await call("tribe.pending", { emitter })).error).toBeUndefined()
    // The promotion REMOVES the emitter. The cached list still names it and this actor is still authorized, so only
    // the fresh answer's list can refuse the operation: the pre-28921 branch granted this stale read.
    current = ["longproc-reading"]
    expect((await call("tribe.pending", { emitter })).error?.message).toContain(
      "emitter is not managed by this host policy",
    )
    expect(connection.socket.destroyed).toBe(false)
  })

  /** @failure The sessionless (idToken) incident path decides membership the same way as the session path, so a
   *          promotion that removes an emitter grants one more managed operation there too.
   * @level l1
   * @consumer Managed incident writes from the sessionless producers (28921 review).
   */
  it("refuses a REMOVED emitter on the sessionless incident path, from the same fresh answer", async () => {
    const emitter = "workmon"
    let current: readonly string[] = [emitter]
    const identityVerifier: LoadedIdentityVerifier = {
      path: "/test/removed-policy-sessionless.ts",
      suppliesGen: true,
      verify: async () => ({ result: "verified", actor: emitter, kind: "service", sid: "workmon-sid", gen: 1 }),
      readIncidentPolicy: () => ({
        emitters: [emitter], // cached: it still names the emitter after the removal
        // The authorizer ALLOWS this actor: only the list in this same answer can refuse the operation.
        authorize: async () => ({ allow: true, emitters: current }),
      }),
    }
    const harness = createDispatcherHarness({ identityVerifier, requiredIncidentEmitters: [emitter] })
    cleanup = harness.dispose
    const connection = harness.connectClient()
    const sessionlessSend = async () =>
      JSON.parse(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "sessionless-removed",
            method: "tribe.send",
            params: {
              to: "@chief",
              message: "removed emitter",
              type: "notify",
              idToken: managedToken(emitter, "workmon-sid"),
              incident: { emitter, subject: "host", condition: "memory" },
            },
          },
          connection.connId,
        ),
      ) as { error?: { message: string } }
    // Control: while the CURRENT module still names the emitter, this same sessionless send is admitted.
    expect((await sessionlessSend()).error).toBeUndefined()
    // The promotion REMOVES the emitter; the cached list still names it, so only the fresh answer can refuse it.
    current = ["longproc-reading"]
    expect((await sessionlessSend()).error?.message).toContain("emitter is not managed by this host policy")
  })

  /** @failure A still-connected replaced service retains incident authority from registration.
   * @level l1
   * @consumer Each managed emitter's read/write lifecycle (28044 AC1).
   */
  it("revalidates a connected service after launch replacement on its next operation", async () => {
    const emitter = "longproc-reading"
    const token = managedToken(emitter, "longproc-old-sid")
    let live = true
    const identityVerifier: LoadedIdentityVerifier = {
      path: "/test/service-policy.ts",
      suppliesGen: true,
      verify: async () =>
        live
          ? { result: "verified", actor: emitter, kind: "service", sid: "longproc-old-sid", gen: 1 }
          : { result: "contradicted", reason: "instance-is-live: replaced by generation2" },
      readIncidentPolicy: () => ({
        emitters: [emitter],
        authorize: async (identity, requested) => ({
          allow: identity.kind === "service" && identity.actor === requested,
          emitters: [emitter],
        }),
      }),
    }
    const harness = createDispatcherHarness({ identityVerifier, requiredIncidentEmitters: [emitter] })
    cleanup = harness.dispose
    const connection = harness.connectClient()
    const registered = JSON.parse(
      await harness.register(connection.connId, {
        name: emitter,
        pid: process.pid,
        project: "/test",
        launchParentPid: process.ppid,
        idToken: token,
      }),
    ) as { error?: unknown }
    expect(registered.error).toBeUndefined()
    const call = async (method: string, params: Record<string, unknown>) =>
      JSON.parse(
        await harness.dispatcher.handleRequest({ jsonrpc: "2.0", id: method, method, params }, connection.connId),
      ) as { error?: { message: string }; result?: unknown }
    expect((await call("tribe.pending", { emitter })).error).toBeUndefined()
    const accepted = await call("tribe.send", {
      to: emitter,
      message: "accepted before replacement",
      message_id: "28044-accepted-before-replacement",
      incident: { emitter, subject: "host", condition: "memory" },
      if_current: [],
    })
    expect(accepted.error).toBeUndefined()
    const acceptedResult = accepted.result as { content: Array<{ text: string }> }
    expect(JSON.parse(acceptedResult.content[0]!.text)).toMatchObject({
      sent: true,
      id: "28044-accepted-before-replacement",
    })
    expect(connection.socket.destroyed).toBe(false)
    live = false
    for (const [method, params] of [
      ["tribe.pending", { emitter }],
      [
        "tribe.send",
        {
          to: "@chief",
          message: "stale observation",
          message_id: "28044-accepted-before-replacement",
          incident: { emitter, subject: "host", condition: "memory" },
          if_current: [],
        },
      ],
    ] as const) {
      const result = await call(method, params)
      expect(result.error?.message).toContain("replaced by generation2")
      expect(result.error?.message).toContain(emitter)
    }
    expect(connection.socket.destroyed).toBe(false)
    expect(harness.db.prepare("SELECT COUNT(*) AS n FROM pending_request").get()).toEqual({ n: 1 })
  })

  it("refuses managed operations by policy path while unrelated traffic remains available", async () => {
    const emitter = "longproc-reading"
    const token = managedToken(emitter, "longproc-sid")
    const identityVerifier: LoadedIdentityVerifier = {
      path: "/test/missing-incident-policy.ts",
      suppliesGen: true,
      verify: async () => ({ result: "verified", actor: emitter, kind: "service", sid: "longproc-sid", gen: 1 }),
    }
    const harness = createDispatcherHarness({ identityVerifier, requiredIncidentEmitters: [emitter] })
    cleanup = harness.dispose
    const connection = harness.connectClient()
    const registered = JSON.parse(
      await harness.register(connection.connId, {
        name: emitter,
        pid: process.pid,
        project: "/test",
        launchParentPid: process.ppid,
        idToken: token,
      }),
    ) as { error?: unknown }
    expect(registered.error).toBeUndefined()
    const call = async (method: string, params: Record<string, unknown>) =>
      JSON.parse(
        await harness.dispatcher.handleRequest({ jsonrpc: "2.0", id: method, method, params }, connection.connId),
      ) as { error?: { message: string }; result?: unknown }
    const identity = { emitter, subject: "host", condition: "memory" }
    for (const [method, params] of [
      ["tribe.pending", { emitter }],
      ["tribe.send", { to: "@chief", message: "high memory", incident: identity, if_current: [] }],
      // Authority must use the same canonical emitter as incidentKey/handleSend, including whitespace normalization.
      [
        "tribe.send",
        { to: "@chief", message: "padded emitter", incident: { ...identity, emitter: ` ${emitter} ` }, if_current: [] },
      ],
      ["tribe.send", { to: "@chief", message: "high memory again", incident: identity, if_current: [] }],
      ["tribe.send", { to: "@chief", message: "recovered", incident: { ...identity, active: false }, if_current: [] }],
    ] as const) {
      const result = await call(method, params)
      expect(result.error?.message).toContain(emitter)
      expect(result.error?.message).toContain(identityVerifier.path)
      expect(result.error?.message).toMatch(/incident.*policy/i)
    }
    expect((await call("tribe.members", {})).error).toBeUndefined()
    expect(harness.db.prepare("SELECT COUNT(*) AS n FROM pending_request").get()).toEqual({ n: 0 })
  })

  /** @failure A process-compose child that runs under its launching service's identity can never raise its
   *          emitter's incidents, or the journal records the emitter as having authenticated itself, or the policy's
   *          own refusal reason is replaced by a generic one.
   * @level l1
   * @consumer workmon under ahpd-codex-trial-services (#38898, @cto 73deda0b).
   */
  it("records the policy's via on a managed incident the runner raises and clears, and refuses with the policy's reason", async () => {
    const emitter = "workmon"
    const runner = "ahpd-codex-trial-services"
    const runs: Readonly<Record<string, readonly string[]>> = { [emitter]: [runner] }
    let actor = runner
    const identityVerifier: LoadedIdentityVerifier = {
      path: "/test/runs-policy.ts",
      suppliesGen: true,
      verify: async () => ({ result: "verified", actor, kind: "service", sid: "runner-sid", gen: 1 }),
      readIncidentPolicy: () => ({
        emitters: [emitter, "post-merge-tests"],
        authorize: async (identity, requested) =>
          identity.actor === requested
            ? { allow: true, emitters: [emitter, "post-merge-tests"] }
            : runs[requested]?.includes(identity.actor) === true
              ? { allow: true, via: identity.actor, emitters: [emitter, "post-merge-tests"] }
              : {
                  allow: false,
                  refusal: `verified identity ${identity.actor} is not authorized for emitter ${requested}: runs.${requested}`,
                  emitters: [emitter, "post-merge-tests"],
                },
      }),
    }
    const harness = createDispatcherHarness({
      identityVerifier,
      requiredIncidentEmitters: [emitter, "post-merge-tests"],
    })
    cleanup = harness.dispose
    const connection = harness.connectClient()
    const send = async (params: Record<string, unknown>) =>
      JSON.parse(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "runs-send",
            method: "tribe.send",
            params: { to: "@chief", type: "notify", idToken: managedToken(actor, "runner-sid"), ...params },
          },
          connection.connId,
        ),
      ) as { error?: { message: string }; result?: { content: Array<{ text: string }> } }
    const identity = { emitter, subject: "host", condition: "memory" }
    const raised = await send({ message: "high memory", incident: identity, if_current: [] })
    expect(raised.error).toBeUndefined()
    const raisedId = (JSON.parse(raised.result!.content[0]!.text) as { id: string }).id
    const cleared = await send({
      message: "recovered",
      incident: { ...identity, active: false },
      if_current: [{ recipient: "@chief", message_id: raisedId }],
    })
    expect(cleared.error).toBeUndefined()
    const clearedId = (JSON.parse(cleared.result!.content[0]!.text) as { id: string }).id
    const rows = harness.db
      .prepare("SELECT id, sender, incident_via FROM messages WHERE id IN (?, ?) ORDER BY rowid")
      .all(raisedId, clearedId)
    // The journal names the real actor: the runner sent it, as workmon's incident, via the runs grant.
    expect(rows).toEqual([
      { id: raisedId, sender: runner, incident_via: runner },
      { id: clearedId, sender: runner, incident_via: runner },
    ])
    const refused = await send({
      message: "red",
      incident: { emitter: "post-merge-tests", subject: "main", condition: "red" },
      if_current: [],
    })
    expect(refused.error?.message).toContain(
      `verified identity ${runner} is not authorized for emitter post-merge-tests: runs.post-merge-tests`,
    )
    expect(refused.error?.message).not.toContain("verified identity is not authorized for this emitter")
    // Control: workmon authenticating as itself records no via, exactly as before the runs map.
    actor = emitter
    const direct = await send({ message: "high disk", incident: { ...identity, condition: "disk" }, if_current: [] })
    expect(direct.error).toBeUndefined()
    const directId = (JSON.parse(direct.result!.content[0]!.text) as { id: string }).id
    expect(harness.db.prepare("SELECT sender, incident_via FROM messages WHERE id = ?").get(directId)).toEqual({
      sender: emitter,
      incident_via: null,
    })
  })
})

// 24284 — a CLI one-shot read that never reaches the caller must not retire
// the caller's mailbox. `cli_self_inbox_v1` advances the mailbox cursor inside
// the fetch handler today, before the dispatcher writes the response, so a
// caller whose 10 s daemon-call deadline fires first (its socket is gone by the
// time the handler finishes) loses the rows it never saw: @dev/10's 2026-10-03
// verdict `e054850c` went unread this way. Acknowledgement must ride delivery.
describe("24284 — a read whose response is not delivered must not acknowledge the mailbox", () => {
  const token = managedToken("@dev/7", "sid-dev7")
  /** The launch-minted token carries a generation; the daemon keys the session
   * by (sid, gen), so the harness verifier must supply one. */
  const identityVerifier: LoadedIdentityVerifier = {
    path: "/stub/identity-verifier.ts",
    suppliesGen: true,
    verify: async (candidate) =>
      candidate === token
        ? { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 }
        : { result: "unreadable", reason: "malformed token" },
  }

  function build() {
    const harness = createDispatcherHarness({ identityVerifier })
    cleanup = harness.dispose
    const client = harness.connectClient()
    return { harness, client }
  }

  async function registerSeat(harness: ReturnType<typeof createDispatcherHarness>, connId: string) {
    await harness.register(connId, {
      name: "@dev/7",
      pid: 4107,
      project: "/tmp/p",
      launchParentPid: 4106,
      idToken: token,
      identitySid: "sid-dev7",
    })
  }

  function selfInboxRequest(id: string) {
    return JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "cli_self_inbox_v1",
      params: { authority: null, idToken: token, limit: 5 },
    })
  }

  async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now()
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for the mailbox cursor to move")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  it("leaves the cursor parked when the response is never written (client already gone)", async () => {
    const { harness, client } = build()
    await registerSeat(harness, client.connId)
    harness.sendActionable("@dev/7", "verdict for you", "req-24284-undelivered")
    expect(harness.mailboxCursorSeq("@dev/7")).toBe(0)

    // The caller's deadline fired and its one-shot process exited: the socket
    // is gone before the handler returns, so the dispatcher drops the response.
    client.socket.markDestroyed()
    const raw = await harness.dispatcher.handleRequest(
      JSON.parse(selfInboxRequest("inbox-undelivered")) as JsonRpcRequest,
      client.connId,
    )
    const result = JSON.parse(raw) as JsonRpcResponse<{ attention?: { actionable_unread?: unknown[] } }>
    if (client.socket.destroyed) expect(result.error).toBeUndefined()

    expect(harness.mailboxCursorSeq("@dev/7"), "a response that was never written advanced the mailbox cursor").toBe(0)
    // And the row is still there for a retry.
    expect(harness.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE recipient = '@dev/7'").get()).toMatchObject({
      n: 1,
    })
  })

  it("acknowledges once the response is written to a live socket", async () => {
    const { harness, client } = build()
    await registerSeat(harness, client.connId)
    harness.sendActionable("@dev/7", "verdict for you", "req-24284-delivered")

    client.socket.emitData(selfInboxRequest("inbox-delivered") + "\n")
    await until(() => harness.mailboxCursorSeq("@dev/7") > 0)

    expect(client.socket.writes.length).toBeGreaterThan(0)
    expect(harness.mailboxCursorSeq("@dev/7")).toBeGreaterThan(0)
  })
})

// 24284 (fix-forward, @dev/review2 HOLD 1fe60b03) — the gate must keep the
// transport that carried the request, not re-look-it-up when it is read. The
// ordinary socket close handler calls `registry.removeTransport(connId)`, so a
// read that is still in flight when its caller's 10 s deadline fires resumes
// with the entry already gone: the old missing-client-true default then resumes
// and acknowledges a mailbox whose socket is destroyed. These rows drive the
// real close path (`markDestroyed` + `emitClose`), not a method call after one.
describe("24284 — a transport that closes while the read is in flight must not acknowledge the mailbox", () => {
  const token = managedToken("@dev/7", "sid-dev7")

  /** A verifier that can hold the one-shot read open, so the socket can close
   * inside the request rather than after it. */
  function pausableVerifier() {
    let paused = false
    const releases: Array<() => void> = []
    const verifier: LoadedIdentityVerifier = {
      path: "/stub/pausable-identity-verifier.ts",
      suppliesGen: true,
      verify: async (candidate) => {
        if (candidate !== token) return { result: "unreadable", reason: "malformed token" }
        if (paused) await new Promise<void>((resolve) => releases.push(resolve))
        return { result: "verified", actor: "@dev/7", sid: "sid-dev7", gen: 1 }
      },
    }
    return {
      verifier,
      pause() {
        paused = true
      },
      resume() {
        paused = false
        for (const release of releases.splice(0)) release()
      },
    }
  }

  async function registerSeat(harness: ReturnType<typeof createDispatcherHarness>, connId: string): Promise<void> {
    await harness.register(connId, {
      name: "@dev/7",
      pid: 4107,
      project: "/tmp/p",
      launchParentPid: 4106,
      idToken: token,
      identitySid: "sid-dev7",
    })
  }

  function selfInboxRequest(id: string): JsonRpcRequest {
    return {
      jsonrpc: "2.0",
      id,
      method: "cli_self_inbox_v1",
      params: { authority: null, idToken: token, limit: 5 },
    } as JsonRpcRequest
  }

  /** @failure A deferred identity verdict is not an armed inbox waiter (21739).
   * Existing in-flight read tests use the raw pausable verifier and cannot establish the production wait bound.
   * @level l3
   * @consumer managed CLI wait through the actual dispatcher, bounded verifier and mailbox store.
   */
  it("refuses deferred managed wait admission at the production verifier bound without a timeout receipt", async () => {
    vi.useFakeTimers()
    const gate = pausableVerifier()
    const harness = createDispatcherHarness({ identityVerifier: boundedIdentityVerifier(gate.verifier) })
    cleanup = harness.dispose
    try {
      const client = harness.connectClient()
      await registerSeat(harness, client.connId)
      await vi.advanceTimersByTimeAsync(30_001) // Expire the production verifier cache.
      gate.pause()
      const verifierDeadlineMs = 8_000
      let completed = false
      const pending = harness.dispatcher
        .handleRequest(
          {
            jsonrpc: "2.0",
            id: "wait-deferred-admission",
            method: "cli_inbox_wait_by_launch_v1",
            params: { launch_id: "sid-dev7", id_token: token, timeout_ms: 30_000 },
          },
          client.connId,
        )
        .then((response) => {
          completed = true
          return response
        })
      await vi.advanceTimersByTimeAsync(verifierDeadlineMs - 1)
      expect(completed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(completed).toBe(true)
      const response = JSON.parse(await pending)
      expect(response).toMatchObject({
        error: { code: -32003, data: { kind: "unauthenticated", reason: "identity-undecided" } },
      })
      expect(response).not.toHaveProperty("result")
      expect(harness.mailboxAttentionReadAt("@dev/7")).toBeNull()
    } finally {
      gate.resume()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  /** @failure The armed waiter's timeout starts after verified admission, not at RPC entry (21739).
   * A silent fake socket cannot establish either daemon phase or the mailbox receipt's timing.
   * @level l3
   * @consumer managed CLI wait through the actual dispatcher and inbox wait manager.
   */
  it("arms the managed wait duration only after deferred admission completes", async () => {
    vi.useFakeTimers()
    const gate = pausableVerifier()
    const harness = createDispatcherHarness({ identityVerifier: boundedIdentityVerifier(gate.verifier) })
    cleanup = harness.dispose
    try {
      const client = harness.connectClient()
      await registerSeat(harness, client.connId)
      await vi.advanceTimersByTimeAsync(30_001)
      gate.pause()
      const startedAt = Date.now()
      let completed = false
      const pending = harness.dispatcher
        .handleRequest(
          {
            jsonrpc: "2.0",
            id: "wait-after-admission",
            method: "cli_inbox_wait_by_launch_v1",
            params: { launch_id: "sid-dev7", id_token: token, timeout_ms: 30_000 },
          },
          client.connId,
        )
        .then((response) => {
          completed = true
          return response
        })
      await vi.advanceTimersByTimeAsync(500)
      expect(completed).toBe(false)
      expect(harness.mailboxAttentionReadAt("@dev/7")).toBeNull()
      gate.resume()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(completed).toBe(false)
      expect(harness.mailboxAttentionReadAt("@dev/7")).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      const result = parseResult<InboxWaitResult & { baseline_seq: number }>(await pending)
      expect(result).toMatchObject({
        session: "@dev/7",
        timed_out: true,
        aborted: false,
        waited_ms: 30_000,
        effective_timeout_ms: 30_000,
        baseline_seq: 0,
      })
      expect(Date.now() - startedAt).toBe(30_500)
      expect(harness.mailboxAttentionReadAt("@dev/7")).toBe(Date.now())
    } finally {
      gate.resume()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it("leaves the cursor parked when the socket closes while the one-shot read is in flight", async () => {
    const gate = pausableVerifier()
    const harness = createDispatcherHarness({ identityVerifier: gate.verifier })
    cleanup = harness.dispose
    const client = harness.connectClient()
    await registerSeat(harness, client.connId)
    harness.sendActionable("@dev/7", "verdict for you", "req-24284-close-inflight")
    expect(harness.mailboxCursorSeq("@dev/7")).toBe(0)

    gate.pause()
    const pending = harness.dispatcher.handleRequest(selfInboxRequest("inbox-close-inflight"), client.connId)
    // The caller's deadline fired and its one-shot process exited while the
    // handler was still running: the close removes the registry entry.
    client.socket.markDestroyed()
    client.socket.emitClose()
    gate.resume()

    const raw = await pending
    expect((JSON.parse(raw) as JsonRpcResponse<unknown>).error).toBeUndefined()
    expect(client.socket.writes.length, "the dispatcher must not write to a closed socket").toBe(0)
    expect(harness.mailboxCursorSeq("@dev/7"), "a closed transport acknowledged the mailbox").toBe(0)
    expect(harness.mailboxAttentionReadAt("@dev/7"), "a closed transport stamped the attention read").toBeNull()
    // The row is still there for a retry.
    expect(harness.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE recipient = '@dev/7'").get()).toMatchObject({
      n: 1,
    })
  })

  it("leaves the drain cursor parked when the socket closes while the drain is in flight", async () => {
    const harness = createDispatcherHarness({ operatorCapability: "operator-test-secret" })
    cleanup = harness.dispose
    const client = harness.connectClient()
    await harness.register(client.connId, { name: "@dev/7", pid: 4107, project: "/tmp/p" })
    harness.sendActionable("@dev/7", "verdict for you", "req-24284-drain-close")
    expect(harness.mailboxCursorSeq("@dev/7")).toBe(0)

    // The operator drain awaits its target resolution; the close lands inside
    // that window and removes the registry entry, as the real handler does.
    queueMicrotask(() => {
      client.socket.markDestroyed()
      client.socket.emitClose()
    })
    await harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "drain-close-inflight",
        method: "cli_inbox_drain",
        params: { session: "@dev/7", limit: 5, operator_capability: "operator-test-secret" },
      },
      client.connId,
    )

    expect(harness.mailboxCursorSeq("@dev/7"), "a closed transport advanced the drain cursor").toBe(0)
  })

  it("acknowledges when the same in-flight read resumes on a live socket", async () => {
    const gate = pausableVerifier()
    const harness = createDispatcherHarness({ identityVerifier: gate.verifier })
    cleanup = harness.dispose
    const client = harness.connectClient()
    await registerSeat(harness, client.connId)
    harness.sendActionable("@dev/7", "verdict for you", "req-24284-live-control")

    gate.pause()
    const pending = harness.dispatcher.handleRequest(selfInboxRequest("inbox-live-control"), client.connId)
    // No close: the socket is still connected when the handler resumes.
    gate.resume()
    await pending

    expect(harness.mailboxCursorSeq("@dev/7")).toBeGreaterThan(0)
    expect(harness.mailboxAttentionReadAt("@dev/7")).not.toBeNull()
  })
})

describe("26523 — cli_inbox_status_by_launch_v1 attention-read receipt and deliveryReport online window", () => {
  const token = managedToken("@dev/pull", "sid-pull-26523")
  const senderToken = managedToken("@chief", "sid-chief-26523")
  const identityVerifier: LoadedIdentityVerifier = {
    path: "/stub/identity-verifier-26523.ts",
    suppliesGen: true,
    verify: async (candidate) => {
      if (candidate === token) return { result: "verified", actor: "@dev/pull", sid: "sid-pull-26523", gen: 1 }
      if (candidate === senderToken) return { result: "verified", actor: "@chief", sid: "sid-chief-26523", gen: 1 }
      return { result: "unreadable", reason: "malformed token" }
    },
  }

  it("stamps last_attention_read_at on launch inbox-status with receipt:true and zero actionable unread (including ambient-only mailbox) and keeps delivery online across 30m of 5m polls", async () => {
    const baseNow = 1_800_000_000_000
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow)
    try {
      const harness = createDispatcherHarness({ identityVerifier })
      cleanup = harness.dispose
      const pullClient = harness.connectClient()
      await harness.register(pullClient.connId, {
        name: "@dev/pull",
        pid: liveHolderPid,
        project: "/tmp/p",
        launchId: "sid-pull-26523",
        launchParentPid: process.pid,
        idToken: token,
        identitySid: "sid-pull-26523",
      })
      const senderClient = harness.connectClient()
      await harness.register(senderClient.connId, {
        name: "@chief",
        pid: liveHolderPid,
        project: "/tmp/p",
        launchId: "sid-chief-26523",
        launchParentPid: process.pid,
        idToken: senderToken,
        identitySid: "sid-chief-26523",
      })

      // Ambient-only mailbox: a pull-only broadcast notify and a direct untracked notify are neither
      // in readAttentionProjection.actionableCount nor in attentionLagSql actionable_rows (the count
      // 21626 health:inbox-stale and the receipt check read). Push notify broadcasts from a verified
      // persona seat enter attention under #38796 (@cto 7767f5fe).
      for (const to of ["*", "@dev/pull"]) {
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: `ambient-${to}`,
            method: "tribe.send",
            params: {
              to,
              type: "notify",
              ...(to === "*" ? { delivery: "pull" } : {}),
              message: `ambient ${to}`,
              summary: `ambient ${to}`,
            },
          },
          senderClient.connId,
        )
      }
      expect(harness.mailboxAttentionReadAt("@dev/pull")).toBeNull()

      // Simulate /do step 1 polling every 5 minutes for 30 minutes with receipt: true.
      for (let step = 1; step <= 6; step++) {
        const tickNow = baseNow + step * 5 * 60_000
        nowSpy.mockReturnValue(tickNow)
        const status = parseResult<{ unread_count: number }>(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: `poll-${step}`,
              method: "cli_inbox_status_by_launch_v1",
              params: { launch_id: "sid-pull-26523", id_token: token, persona: "@dev/pull", receipt: true },
            },
            pullClient.connId,
          ),
        )
        expect(status.unread_count).toBe(0)
        expect(harness.mailboxAttentionReadAt("@dev/pull")).toBe(tickNow)
      }

      // 4 minutes after the 30m poll, @chief sends a tracked request to @dev/pull.
      nowSpy.mockReturnValue(baseNow + 34 * 60_000)
      const sent = parseResult<{
        structuredContent: SendResult & {
          delivery: {
            state: string
            recipient: string
            reason: string
            last_mailbox_read_age_ms: number | null
            note?: unknown
          }
        }
      }>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "send-after-polls",
            method: "tribe.send",
            params: {
              to: "@dev/pull",
              type: "request",
              request: "req-after-polls",
              message: "take next item",
              summary: "take next item",
            },
          },
          senderClient.connId,
        ),
      ).structuredContent
      expect(sent.delivery).toEqual({
        state: "online",
        recipient: "@dev/pull",
        reason: "connected-no-consumer",
        last_mailbox_read_age_ms: 4 * 60_000,
      })
      expect("note" in sent.delivery).toBe(false)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("withholds the attention-read receipt when unread_count > 0, when receipt is omitted (resolveLaunchSeat), on explicit cli_inbox_status, or when the caller socket closes in flight", async () => {
    let pauseVerify = false
    const releases: Array<() => void> = []
    const gatedVerifier: LoadedIdentityVerifier = {
      path: "/stub/gated-verifier-26523.ts",
      suppliesGen: true,
      verify: async (candidate) => {
        if (pauseVerify) {
          await new Promise<void>((resolve) => {
            releases.push(resolve)
          })
        }
        return identityVerifier.verify(candidate)
      },
    }
    const harness = createDispatcherHarness({ identityVerifier: gatedVerifier })
    cleanup = harness.dispose
    const pullClient = harness.connectClient()
    await harness.register(pullClient.connId, {
      name: "@dev/pull",
      pid: liveHolderPid,
      project: "/tmp/p",
      launchId: "sid-pull-26523",
      launchParentPid: process.pid,
      idToken: token,
      identitySid: "sid-pull-26523",
    })

    // 1. resolveLaunchSeat tuple resolution (no receipt: true) leaves last_attention_read_at untouched.
    const tupleRead = await resolveLaunchSeat(
      async (method, params) => {
        const result = parseResult<Record<string, unknown>>(
          await harness.dispatcher.handleRequest(
            {
              jsonrpc: "2.0",
              id: "tuple-only",
              method,
              params,
            },
            pullClient.connId,
          ),
        )
        return { content: [{ type: "text", text: JSON.stringify(result) }] }
      },
      { launchId: "sid-pull-26523", idToken: token, persona: "@dev/pull" },
    )
    expect(tupleRead.session).toBe("@dev/pull")
    expect(tupleRead.launchId).toBe("sid-pull-26523@1")
    expect(harness.mailboxAttentionReadAt("@dev/pull")).toBeNull()

    // 2. Explicit --session observer read (cli_inbox_status) leaves last_attention_read_at untouched even with receipt: true.
    const observerRead = parseResult<{ unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "explicit-observer",
          method: "cli_inbox_status",
          params: { session: "@dev/pull", receipt: true },
        },
        pullClient.connId,
      ),
    )
    expect(observerRead.unread_count).toBe(0)
    expect(harness.mailboxAttentionReadAt("@dev/pull")).toBeNull()

    // 3. Closed caller socket in flight (24284) leaves last_attention_read_at untouched,
    // while the same in-flight read resuming on a live socket stamps the receipt.
    const transientClient = harness.connectClient()
    pauseVerify = true
    const inFlight = harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "closed-in-flight",
        method: "cli_inbox_status_by_launch_v1",
        params: { launch_id: "sid-pull-26523", id_token: token, persona: "@dev/pull", receipt: true },
      },
      transientClient.connId,
    )
    transientClient.socket.markDestroyed()
    transientClient.socket.emitClose()
    pauseVerify = false
    for (const release of releases.splice(0)) release()
    const rawClosed = await inFlight
    expect((JSON.parse(rawClosed) as JsonRpcResponse<unknown>).error).toBeUndefined()
    expect(transientClient.socket.writes.length, "the dispatcher must not write to a closed socket").toBe(0)
    expect(harness.mailboxAttentionReadAt("@dev/pull")).toBeNull()

    // 4. Unread actionable message (actionable_rows > 0) withholds the receipt until bodies are consumed.
    harness.sendActionable("@dev/pull", "please review", "req-unread-guard")
    const unreadStatus = parseResult<{ unread_count: number }>(
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "unread-present",
          method: "cli_inbox_status_by_launch_v1",
          params: { launch_id: "sid-pull-26523", id_token: token, persona: "@dev/pull", receipt: true },
        },
        pullClient.connId,
      ),
    )
    expect(unreadStatus.unread_count).toBe(1)
    expect(readActionableLagRows(harness.db, "@dev/pull")).toBe(1)
    expect(harness.mailboxAttentionReadAt("@dev/pull")).toBeNull()

    // Live-socket control for (3): once the unread body is consumed, the same in-flight
    // read resuming on a live socket stamps last_attention_read_at.
    await harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "consume-before-live-control",
        method: "cli_self_inbox_v1",
        params: { authority: null, idToken: token, limit: 10 },
      },
      pullClient.connId,
    )
    harness.db.prepare("UPDATE mailbox_cursors SET last_attention_read_at = NULL WHERE recipient = '@dev/pull'").run()
    const liveOneShot = harness.connectClient()
    pauseVerify = true
    const liveInFlight = harness.dispatcher.handleRequest(
      {
        jsonrpc: "2.0",
        id: "live-in-flight",
        method: "cli_inbox_status_by_launch_v1",
        params: { launch_id: "sid-pull-26523", id_token: token, persona: "@dev/pull", receipt: true },
      },
      liveOneShot.connId,
    )
    pauseVerify = false
    for (const release of releases.splice(0)) release()
    const rawLive = await liveInFlight
    expect((JSON.parse(rawLive) as JsonRpcResponse<unknown>).error).toBeUndefined()
    expect(harness.mailboxAttentionReadAt("@dev/pull")).not.toBeNull()
  })

  it("uses the health:inbox-stale attentionLagSql actionable_rows count for the receipt zero test on both divergences (@cto 6ebb2ba3)", async () => {
    const baseNow = 1_800_100_000_000
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow)
    try {
      const harness = createDispatcherHarness({ identityVerifier })
      cleanup = harness.dispose
      const pullClient = harness.connectClient()
      await harness.register(pullClient.connId, {
        name: "@dev/pull",
        pid: liveHolderPid,
        project: "/tmp/p",
        launchId: "sid-pull-26523",
        launchParentPid: process.pid,
        idToken: token,
        identitySid: "sid-pull-26523",
      })
      const senderClient = harness.connectClient()
      await harness.register(senderClient.connId, {
        name: "@chief",
        pid: liveHolderPid,
        project: "/tmp/p",
        launchId: "sid-chief-26523",
        launchParentPid: process.pid,
        idToken: senderToken,
        identitySid: "sid-chief-26523",
      })

      // Divergence (a): a seat that has READ a request (last_actionable_seq advanced past the
      // row) but has not yet sent TAKING still has status.unread_count = 1 (the untaken ball),
      // while the health:inbox-stale alarm's attentionLagSql actionable_rows is 0 — so a
      // launch-scoped inbox-status with receipt:true MUST stamp last_attention_read_at.
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "send-untaken-req",
          method: "tribe.send",
          params: {
            to: "@dev/pull",
            type: "request",
            request: "req-read-not-taken",
            message: "please investigate",
            summary: "please investigate",
          },
        },
        senderClient.connId,
      )
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "consume-untaken-req",
          method: "cli_self_inbox_v1",
          params: { authority: null, idToken: token, limit: 10 },
        },
        pullClient.connId,
      )
      expect(harness.mailboxAttentionReadAt("@dev/pull")).toBe(baseNow)

      const pollAfterRead = baseNow + 5 * 60_000
      nowSpy.mockReturnValue(pollAfterRead)
      const statusWithUntakenBall = parseResult<{ unread_count: number }>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "poll-read-not-taken",
            method: "cli_inbox_status_by_launch_v1",
            params: { launch_id: "sid-pull-26523", id_token: token, persona: "@dev/pull", receipt: true },
          },
          pullClient.connId,
        ),
      )
      expect(statusWithUntakenBall.unread_count).toBe(1)
      expect(readActionableLagRows(harness.db, "@dev/pull")).toBe(0)
      expect.soft(harness.mailboxAttentionReadAt("@dev/pull")).toBe(pollAfterRead)

      // Settle the request from (a) first so selectAttention's tracked-ball count returns to 0
      // before testing Divergence (b); otherwise unread_count would stay 1 from (a).
      await harness.dispatcher.handleRequest(
        {
          jsonrpc: "2.0",
          id: "settle-req-from-a",
          method: "tribe.send",
          params: {
            to: "@chief",
            type: "response",
            reply: "req-read-not-taken",
            message: "investigated and settled",
            summary: "investigated and settled",
          },
        },
        pullClient.connId,
      )

      // Divergence (b): an unacknowledged untracked actionable row archived into
      // messages_archive (seq > last_actionable_seq) leaves status.unread_count at 0
      // (readAttentionProjection queries only live messages), but IS counted by
      // attentionLagSql actionable_rows (1), so the receipt follows the alarm's one
      // count and is withheld.
      const cursorSeq = harness.mailboxCursorSeq("@dev/pull")
      harness.db
        .prepare(
          `INSERT INTO messages_archive (
             seq, id, type, sender, session_id, recipient, kind, content, ts, delivery,
             attention_required, wakes_owner, is_incident, sender_authority, archived_at
           ) VALUES (
             $seq, 'archived-untracked-response', 'response', '@chief', 'sid-chief-26523@1', '@dev/pull',
             'direct', 'archived response body', $ts, 'pull', 1, 0, 0, 'verified', $ts
           )`,
        )
        .run({ $seq: cursorSeq + 100, $ts: baseNow - 8 * 24 * 60 * 60_000 })

      const pollWithArchivedRow = baseNow + 10 * 60_000
      nowSpy.mockReturnValue(pollWithArchivedRow)
      const statusWithArchivedRow = parseResult<{ unread_count: number }>(
        await harness.dispatcher.handleRequest(
          {
            jsonrpc: "2.0",
            id: "poll-archived-untracked",
            method: "cli_inbox_status_by_launch_v1",
            params: { launch_id: "sid-pull-26523", id_token: token, persona: "@dev/pull", receipt: true },
          },
          pullClient.connId,
        ),
      )
      expect(statusWithArchivedRow.unread_count).toBe(0)
      expect(readActionableLagRows(harness.db, "@dev/pull")).toBe(1)
      expect(harness.mailboxAttentionReadAt("@dev/pull")).toBe(pollAfterRead)
    } finally {
      nowSpy.mockRestore()
    }
  })
})
