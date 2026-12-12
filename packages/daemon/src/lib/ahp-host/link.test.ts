/**
 * @failure #44360: the Tribe AHP host answers initialize wrongly, misses the keepalive, redials after a final close (4003/4004),
 *          or logs the host secret.
 * @level l2
 * @consumer the ahp-host link (link.ts) against Hightea's Gateway host socket.
 * @testonly none: initializeResult, the error builders and the ping text are what the link sends in production.
 *
 * #44360 lane 1: the Tribe AHP host's link against an in-process fake Gateway (Bun.serve WebSocket).
 *
 * Bun runtime only (`bunx --bun vitest`), as the daemon runs. Timers are a manual clock, so ping cadence, the 90 s
 * silence and the redial backoff are stepped, never slept.
 */
import { type KeyObject, createHash, createPublicKey, sign, verify } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join as joinPath } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  AhpHostFileError,
  ahpHostPaths,
  ensureInstallationKey,
  installationKeyPath,
  TRIBE_HOST_SERVER_INFO,
} from "tribe-wire/lib/ahp-host-join"
import { HostRefusal } from "./contract.ts"
import { HOST_PING, HOST_PONG, tribeHostName } from "./frames.ts"
import { registerLinkRows } from "./index.ts"
import {
  HOST_PING_INTERVAL_MS,
  HOST_SILENCE_MS,
  type HostLink,
  type LinkTimers,
  REDIAL_CAP_MS,
  startHostLink,
} from "./link.ts"
import { createHostTables } from "./tables.ts"

const SECRET = "s3cr3t-AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHIIIIJ"
const WORKSPACE = "ws_test44360"
const HOST = "host_tribe_1"

function manualTimers() {
  let next = 1
  const pending = new Map<number, { fn: () => void; ms: number }>()
  const timers: LinkTimers = {
    set(fn, ms) {
      const id = next++
      pending.set(id, { fn, ms })
      return id
    },
    clear(handle) {
      pending.delete(handle as number)
    },
  }
  return {
    timers,
    delays: () => [...pending.values()].map((timer) => timer.ms).sort((a, b) => a - b),
    /** Run every pending timer whose delay is `ms`. Returns how many ran. */
    fire(ms: number) {
      let ran = 0
      for (const [id, timer] of Array.from(pending)) {
        if (timer.ms !== ms) continue
        pending.delete(id)
        timer.fn()
        ran++
      }
      return ran
    },
    /** Run the one pending timer whose delay is not a keepalive (a redial). */
    fireRedial() {
      for (const [id, timer] of Array.from(pending)) {
        if (
          timer.ms === HOST_SILENCE_MS ||
          timer.ms === HOST_PING_INTERVAL_MS ||
          timer.ms === HOST_PING_INTERVAL_MS / 2
        ) {
          continue
        }
        pending.delete(id)
        timer.fn()
        return timer.ms
      }
      return undefined
    },
    redials: () =>
      [...pending.values()]
        .filter((timer) => ![HOST_SILENCE_MS, HOST_PING_INTERVAL_MS, HOST_PING_INTERVAL_MS / 2].includes(timer.ms))
        .map((timer) => timer.ms),
  }
}

async function until(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type ServerSocket = Bun.ServerWebSocket<unknown>

interface FakeGateway {
  readonly url: string
  readonly sockets: ServerSocket[]
  readonly received: string[][]
  readonly upgrades: Array<{ path: string; authorization: string | null; host: string | null }>
  /** What each new socket is sent on open; default the Gateway's initialize. */
  onOpen: (ws: ServerSocket, index: number) => void
  stop(): void
}

const initializeFrame = (id: string, versions: string[] = ["1.1.0"], meta: Record<string, unknown> = {}) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      channel: "ahp-root://",
      protocolVersions: versions,
      clientId: id,
      _meta: { "x-hh/actions": true, ...meta },
    },
  })

function fakeGateway(): FakeGateway {
  const sockets: ServerSocket[] = []
  const received: string[][] = []
  const upgrades: FakeGateway["upgrades"] = []
  const gateway: FakeGateway = {
    url: "",
    sockets,
    received,
    upgrades,
    onOpen: (ws, index) => ws.send(initializeFrame(`initialize:c${String(index)}`)),
    stop: () => void server.stop(true),
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, srv) {
      upgrades.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        host: request.headers.get("hightea-host"),
      })
      if (srv.upgrade(request)) return undefined
      return new Response("expected a websocket", { status: 400 })
    },
    websocket: {
      open(ws) {
        sockets.push(ws)
        received.push([])
        gateway.onOpen(ws, sockets.length - 1)
      },
      message(ws, message) {
        const text = String(message)
        received[sockets.indexOf(ws)]?.push(text)
        if (text === HOST_PING) ws.send(HOST_PONG)
      },
    },
  })
  ;(gateway as { url: string }).url = `http://127.0.0.1:${String(server.port)}`
  return gateway
}

const answers = (frames: readonly string[]) =>
  frames.filter((frame) => frame !== HOST_PING).map((frame) => JSON.parse(frame) as Record<string, unknown>)

let gateway: FakeGateway | undefined
let link: HostLink | undefined
const logLines: string[] = []

const stateDirs: string[] = []

afterEach(() => {
  for (const dir of stateDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  link?.stop()
  link = undefined
  gateway?.stop()
  gateway = undefined
  // Every line any test logged: the secret is never in one.
  for (const line of logLines) expect(line).not.toContain(SECRET)
  logLines.length = 0
})

function start(
  extra: {
    register?: (tables: ReturnType<typeof createHostTables>) => void
    onOpen?: FakeGateway["onOpen"]
    installationKey?: () => KeyObject
    reconcileBindings?: (agentBindings: unknown) => void
    agentAliasMembers?: () => readonly string[]
  } = {},
) {
  gateway = fakeGateway()
  if (extra.onOpen !== undefined) gateway.onOpen = extra.onOpen
  const clock = manualTimers()
  const changes: boolean[] = []
  const terminals: string[] = []
  const tables = createHostTables()
  registerLinkRows(tables)
  extra.register?.(tables)
  link = startHostLink({
    tables,
    origin: gateway.url,
    workspaceId: WORKSPACE,
    hostId: HOST,
    secret: SECRET,
    ...(extra.installationKey === undefined ? {} : { installationKey: extra.installationKey }),
    ...(extra.reconcileBindings === undefined ? {} : { reconcileBindings: extra.reconcileBindings }),
    ...(extra.agentAliasMembers === undefined ? {} : { agentAliasMembers: extra.agentAliasMembers }),
    serverInfo: TRIBE_HOST_SERVER_INFO,
    onLinkChange: (up) => changes.push(up),
    onTerminal: (code) => terminals.push(code),
    log: { info: (line) => logLines.push(line), error: (line) => logLines.push(line) },
    timers: clock.timers,
    jitter: () => 0.5,
  })
  return { gateway, clock, changes, link, terminals }
}

describe("ahp-host link: initialize", () => {
  it("dials the workspace's host socket with the secret and host id, and answers initialize with the exact shape", async () => {
    const { gateway, changes, link } = start()
    await until(() => (gateway.received[0]?.length ?? 0) > 0, "the initialize answer")
    expect(gateway.upgrades[0]).toEqual({
      path: `/gateway/${WORKSPACE}/host`,
      authorization: `Bearer ${SECRET}`,
      host: HOST,
    })
    expect(answers(gateway.received[0]!)).toEqual([
      {
        jsonrpc: "2.0",
        id: "initialize:c0",
        result: {
          protocolVersion: "1.1.0",
          serverInfo: { name: "tribe-wire", version: TRIBE_HOST_SERVER_INFO.version },
          _meta: { capabilities: ["meta-routing-ids@1", "wake-notification@1"], hostName: tribeHostName() },
        },
      },
    ])
    expect(link.linkUp()).toBe(true)
    expect(changes).toEqual([true])
  })

  it("answers an initialize without 1.1.0 with -32005 and never comes up", async () => {
    gateway = fakeGateway()
    gateway.onOpen = (ws) => ws.send(initializeFrame("initialize:old", ["2.0.0"]))
    const clock = manualTimers()
    const changes: boolean[] = []
    const tables = createHostTables()
    registerLinkRows(tables)
    link = startHostLink({
      tables,
      origin: gateway.url,
      workspaceId: WORKSPACE,
      hostId: HOST,
      secret: SECRET,
      serverInfo: { name: "tribe-daemon", version: "0.1.0" },
      onLinkChange: (up) => changes.push(up),
      log: { info: (line) => logLines.push(line), error: (line) => logLines.push(line) },
      timers: clock.timers,
      jitter: () => 0.5,
    })
    const gw = gateway
    await until(() => (gw.received[0]?.length ?? 0) > 0, "the -32005 answer")
    expect(answers(gw.received[0]!)[0]).toEqual({
      jsonrpc: "2.0",
      id: "initialize:old",
      error: { code: -32005, message: "UnsupportedProtocolVersion", data: { supportedVersions: ["1.1.0"] } },
    })
    expect(logLines.some((line) => line.includes("AHP_PROTOCOL_UNSUPPORTED"))).toBe(true)
    expect(link.linkUp()).toBe(false)
    expect(changes).toEqual([])
  })
})

describe("ahp-host link: requests", () => {
  it("names an unknown method, answers listSessions empty, refuses resourceRead and a handler's HostRefusal by name", async () => {
    const { gateway } = start({
      register: (tables) => {
        tables.method("listSessions", () => ({ items: [] }))
        tables.method("x-test/refuse", () => {
          throw new HostRefusal("SEAT_UNKNOWN", "no seat @dev/99 in the seat file")
        })
        tables.method("x-test/boom", () => {
          throw new Error("disk on fire")
        })
        tables.method("x-test/meta", (_params, ctx) => ({ meta: ctx.meta ?? null, up: ctx.linkUp() }))
      },
    })
    await until(() => (gateway.received[0]?.length ?? 0) > 0, "initialize answer")
    const ws = gateway.sockets[0]!
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "r1", method: "x-ahpd/agents/list", params: {}, _meta: {} }))
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "r2",
        method: "listSessions",
        params: { channel: "ahp-root://" },
        _meta: {},
      }),
    )
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "r3",
        method: "resourceRead",
        params: { uri: "hh-services://backup" },
        _meta: {},
      }),
    )
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "r4", method: "x-test/refuse", params: {} }))
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "r5", method: "x-test/boom", params: {} }))
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 6, method: "x-test/meta", params: {}, _meta: { caller: "acct_1" } }))
    await until(() => answers(gateway.received[0]!).length >= 7, "six answers")
    const byId = new Map(answers(gateway.received[0]!).map((frame) => [frame.id, frame]))
    expect(byId.get("r1")).toEqual({
      jsonrpc: "2.0",
      id: "r1",
      error: {
        code: -32601,
        message: "Method not found: x-ahpd/agents/list",
        data: { code: "METHOD_NOT_FOUND", method: "x-ahpd/agents/list" },
      },
    })
    expect(byId.get("r2")).toEqual({ jsonrpc: "2.0", id: "r2", result: { items: [] } })
    expect(byId.get("r3")).toEqual({
      jsonrpc: "2.0",
      id: "r3",
      error: {
        code: -32001,
        message: "Resource not found: hh-services://backup (a Tribe host serves no resources)",
        data: { code: "RESOURCE_UNSUPPORTED" },
      },
    })
    expect(byId.get("r4")).toEqual({
      jsonrpc: "2.0",
      id: "r4",
      error: { code: -32000, message: "SEAT_UNKNOWN", data: { detail: "no seat @dev/99 in the seat file" } },
    })
    // An internal failure answers a bounded code; the exception text stays in the host's own log.
    expect(byId.get("r5")).toEqual({
      jsonrpc: "2.0",
      id: "r5",
      error: { code: -32603, message: "HOST_INTERNAL_ERROR" },
    })
    expect(logLines.some((line) => line.includes("AHP_HOST_INTERNAL: x-test/boom failed: disk on fire"))).toBe(true)
    expect(byId.get(6)).toEqual({ jsonrpc: "2.0", id: 6, result: { meta: { caller: "acct_1" }, up: true } })
    expect(logLines.some((line) => line.includes("METHOD_NOT_FOUND") && line.includes("x-ahpd/agents/list"))).toBe(true)
  })

  it("refuses a request that arrives before initialize, and hands notifications to their handler", async () => {
    gateway = fakeGateway()
    gateway.onOpen = (ws) =>
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: "early", method: "listSessions", params: {} }))
    const seen: unknown[] = []
    const tables = createHostTables()
    registerLinkRows(tables)
    tables.notification("dispatchAction", (params) => {
      seen.push(params)
    })
    link = startHostLink({
      tables,
      origin: gateway.url,
      workspaceId: WORKSPACE,
      hostId: HOST,
      secret: SECRET,
      serverInfo: { name: "tribe-daemon", version: "0.1.0" },
      log: { info: (line) => logLines.push(line), error: (line) => logLines.push(line) },
      timers: manualTimers().timers,
      jitter: () => 0.5,
    })
    const gw = gateway
    await until(() => (gw.received[0]?.length ?? 0) > 0, "the early refusal")
    expect(answers(gw.received[0]!)[0]).toEqual({
      jsonrpc: "2.0",
      id: "early",
      error: { code: -32000, message: "HOST_NOT_INITIALIZED" },
    })
    gw.sockets[0]!.send(
      JSON.stringify({ jsonrpc: "2.0", method: "dispatchAction", params: { channel: "ahp-chat:/x" } }),
    )
    gw.sockets[0]!.send(JSON.stringify({ jsonrpc: "2.0", method: "x-test/unheard", params: {} }))
    gw.sockets[0]!.send(JSON.stringify({ jsonrpc: "2.0", method: "x-test/unheard", params: {} }))
    await until(
      () => seen.length === 1 && logLines.some((line) => line.includes("AHP_NOTIFICATION_UNKNOWN")),
      "the notification",
    )
    expect(seen).toEqual([{ channel: "ahp-chat:/x" }])
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(logLines.filter((line) => line.includes("AHP_NOTIFICATION_UNKNOWN"))).toHaveLength(1)
  })
})

describe("ahp-host link: keepalive and redial", () => {
  it("sends the Gateway's exact HOST_PING, first within 30 s then every 30 s", async () => {
    const { gateway, clock } = start()
    await until(() => (gateway.received[0]?.length ?? 0) > 0, "initialize answer")
    // jitter 0.5 spreads the first ping to 15 s; then the cadence is 30 s.
    expect(clock.delays()).toContain(HOST_PING_INTERVAL_MS / 2)
    expect(clock.fire(HOST_PING_INTERVAL_MS / 2)).toBe(1)
    await until(() => gateway.received[0]!.includes(HOST_PING), "first ping")
    expect(HOST_PING).toBe('{"jsonrpc":"2.0","id":"ping","method":"ping","params":{"channel":"ahp-root://"}}')
    expect(clock.delays()).toContain(HOST_PING_INTERVAL_MS)
    expect(clock.fire(HOST_PING_INTERVAL_MS)).toBe(1)
    await until(() => gateway.received[0]!.filter((frame) => frame === HOST_PING).length === 2, "second ping")
    expect(clock.delays()).toContain(HOST_PING_INTERVAL_MS)
  })

  it("treats 90 s with no frame as lost, goes down, and redials", async () => {
    const { gateway, clock, changes, link } = start()
    await until(() => link.linkUp(), "link up")
    expect(clock.fire(HOST_SILENCE_MS)).toBe(1)
    expect(link.linkUp()).toBe(false)
    expect(changes).toEqual([true, false])
    expect(logLines.some((line) => line.includes("AHP_LINK_DOWN: no frame arrived for 90 seconds"))).toBe(true)
    expect(clock.redials()).toEqual([1_000])
    clock.fireRedial()
    await until(() => link.linkUp(), "link up again")
    expect(gateway.sockets).toHaveLength(2)
    expect(changes).toEqual([true, false, true])
  })

  it("names a 4004 for a refused installation proof as the proof, never as the version", async () => {
    const { gateway, link, terminals } = start()
    await until(() => link.linkUp(), "link up")
    gateway.sockets[0]!.close(4004, "Host initialize failed: COMPUTER_INSTALLATION_MISMATCH")
    await until(() => terminals.length === 1, "the final close")
    const finals = logLines.filter((line) => line.includes("AHP_LINK_REFUSED"))
    expect(finals).toHaveLength(1)
    expect(finals[0]).toContain("the Gateway refused this host's installation proof: COMPUTER_INSTALLATION_MISMATCH")
    expect(finals[0]).not.toContain("version")
  })

  for (const [code, name] of [
    [4003, "AHP_LINK_REVOKED"],
    [4004, "AHP_LINK_REFUSED"],
  ] as const) {
    it(`never redials after close ${String(code)}, and says so once by name`, async () => {
      const { gateway, clock, changes, link, terminals } = start()
      await until(() => link.linkUp(), "link up")
      gateway.sockets[0]!.close(code, code === 4004 ? "plugin 0.1.0 is below 0.1.49; update the host" : "HOST_REVOKED")
      await until(() => changes.length === 2, "link down")
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(clock.redials()).toEqual([])
      expect(clock.delays()).toEqual([])
      const finals = logLines.filter((line) => line.includes(name))
      expect(finals).toHaveLength(1)
      expect(finals[0]).toContain(`ahp-host: ${name}: closed ${String(code)}`)
      if (code === 4004) expect(finals[0]).toContain("plugin 0.1.0 is below 0.1.49; update the host")
      expect(logLines.filter((line) => line.includes("AHP_LINK_DOWN"))).toEqual([])
      expect(terminals).toEqual([name])
      expect(gateway.sockets).toHaveLength(1)
    })
  }

  it("redials after 4000 (replaced), as ahpd-ext-hi does, naming it", async () => {
    const { gateway, clock, link } = start()
    await until(() => link.linkUp(), "link up")
    gateway.sockets[0]!.close(4000, "replaced")
    await until(() => !link.linkUp(), "link down")
    expect(logLines.some((line) => line.includes("AHP_LINK_DOWN") && line.includes("(replaced)"))).toBe(true)
    expect(clock.redials()).toEqual([1_000])
  })

  it("backs off exponentially, capped at 60 s, and resets once initialize is answered", async () => {
    const { gateway, clock, link } = start()
    gateway.onOpen = (ws) => ws.close(1011, "busy")
    await until(() => clock.redials().length === 1, "first redial")
    const delays: number[] = []
    for (let attempt = 0; attempt < 8; attempt++) {
      await until(() => clock.redials().length === 1, `redial ${String(attempt)}`)
      delays.push(clock.fireRedial()!)
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, REDIAL_CAP_MS, REDIAL_CAP_MS])
    await until(() => clock.redials().length === 1, "last redial")
    gateway.onOpen = (ws, index) => ws.send(initializeFrame(`initialize:c${String(index)}`))
    clock.fireRedial()
    await until(() => link.linkUp(), "link up")
    gateway.sockets.at(-1)!.close(1001, "going away")
    await until(() => clock.redials().length === 1, "redial after a good link")
    expect(clock.redials()).toEqual([1_000])
  })

  it("names a socket it could not open, without the exception (which can carry headers)", () => {
    const tables = createHostTables()
    const clock = manualTimers()
    link = startHostLink({
      tables,
      origin: "https://hightea.invalid",
      workspaceId: WORKSPACE,
      hostId: HOST,
      secret: SECRET,
      serverInfo: { name: "tribe-daemon", version: "0.1.0" },
      log: { info: (line) => logLines.push(line), error: (line) => logLines.push(line) },
      timers: clock.timers,
      jitter: () => 0.5,
      dial: (_url, headers) => {
        throw new Error(`cannot dial with ${headers.Authorization ?? ""}`)
      },
    })
    expect(logLines).toContain("ahp-host: AHP_LINK_DOWN: the socket could not be opened; redialing in 1s")
    expect(clock.redials()).toEqual([1_000])
  })

  // #44360 P1 (@cto): the redial runs from a timer outside any caught chain, and the daemon has no uncaughtException
  // handler, so one throw there would end the message bus for every seat.
  it("a redial that throws is said AHP_LINK_REDIAL_FAILED, and the next redial is still scheduled", () => {
    const tables = createHostTables()
    const clock = manualTimers()
    let jitters = 0
    let dials = 0
    link = startHostLink({
      tables,
      origin: "https://hightea.invalid",
      workspaceId: WORKSPACE,
      hostId: HOST,
      secret: SECRET,
      serverInfo: { name: "tribe-daemon", version: "0.1.0" },
      log: { info: (line) => logLines.push(line), error: (line) => logLines.push(line) },
      timers: clock.timers,
      // The second spread (inside the first redial's loss) throws; every other one is fine.
      jitter: () => {
        jitters++
        if (jitters === 2) throw new Error("jitter source closed")
        return 0.5
      },
      dial: () => {
        dials++
        throw new Error("cannot dial")
      },
    })
    expect(clock.redials()).toEqual([1_000])
    clock.fireRedial()
    expect(logLines).toContain("ahp-host: AHP_LINK_REDIAL_FAILED: the redial threw: jitter source closed; trying again")
    expect(clock.redials()).toHaveLength(1)
    clock.fireRedial()
    expect(dials).toBe(3)
    expect(clock.redials()).toHaveLength(1)
  })

  it("stop() closes the socket, goes down and leaves no timer", async () => {
    const { clock, changes, link } = start()
    await until(() => link.linkUp(), "link up")
    link.stop()
    expect(link.linkUp()).toBe(false)
    expect(changes).toEqual([true, false])
    expect(clock.delays()).toEqual([])
  })
})

/**
 * #44360 installation proof: Hightea's Agent Access needs one verified computer per host, and its only writer is the
 * Gateway reading this proof from the initialize answer. Without it every agent on the host reads AGENT_IDENTITY_UNREAD.
 */
describe("ahp-host link: installation proof", () => {
  /** A temp state folder, never the real ~/.local/share/tribe/ahp-host. */
  function freshPaths() {
    const root = mkdtempSync(joinPath(tmpdir(), "ahp-install-"))
    stateDirs.push(root)
    return ahpHostPaths(joinPath(root, "tribe", "ahp-host"))
  }

  const challengeFrame = (id: string, challenge: Record<string, unknown>) =>
    initializeFrame(id, ["1.1.0"], { "x-hh/computer-installation": challenge })

  type Alias = { memberId: string; localAgentId: string }
  /**
   * The bytes Hightea verifies, copied literally from hi-ahp-ext computer-pairing.ts computerInstallationProofBytes
   * rather than taken from frames.ts, so this test is not the code checking itself. The link always asserts its aliases
   * (empty when it serves no member) and its home team, so both trail the 4-tuple.
   * tribe-ahp-contract.hightea.test.ts pins the same bytes against Hightea's own function.
   */
  const hightea = (challenge: string, workspaceId: string, hostId: string, aliases: readonly Alias[] = []) =>
    new TextEncoder().encode(
      JSON.stringify([
        "hightea/computer-installation/v1",
        challenge,
        workspaceId,
        hostId,
        aliases.map((alias) => [alias.memberId, alias.localAgentId]),
        ["originWorkspaceId", workspaceId],
      ]),
    )

  /** ahpd-ext-hi plugin.ts agentAliases, copied literally: base64url(sha256(Ed25519 over the alias tag)). */
  const aliasOf = (key: KeyObject, memberId: string) =>
    createHash("sha256")
      .update(sign(null, new TextEncoder().encode(JSON.stringify(["hightea/local-agent/v1", memberId])), key))
      .digest("base64url")

  /** Hightea's check (member-ask-token.ts verifyMemberAskSignature): WebCrypto Ed25519 over the raw key bytes. */
  async function highteaVerifies(proof: { publicKey: string; signature: string }, bytes: Uint8Array<ArrayBuffer>) {
    const key = await crypto.subtle.importKey(
      "raw",
      Buffer.from(proof.publicKey, "base64url"),
      { name: "Ed25519" },
      false,
      ["verify"],
    )
    return crypto.subtle.verify({ name: "Ed25519" }, key, Buffer.from(proof.signature, "base64url"), bytes)
  }

  const proofOf = (frame: Record<string, unknown>) =>
    ((frame.result as { _meta: Record<string, unknown> })._meta["x-hh/computer-installation"] ?? undefined) as
      | { publicKey: string; signature: string; agentAliases?: Alias[]; originWorkspaceId?: string }
      | undefined

  it("answers the challenge with a proof Hightea's own check verifies, beside the capabilities", async () => {
    const paths = freshPaths()
    const { gateway, link } = start({
      onOpen: (ws, index) =>
        ws.send(
          challengeFrame(`initialize:c${String(index)}`, {
            challenge: `conn-${String(index)}`,
            workspaceId: WORKSPACE,
            hostId: HOST,
            agentBindings: [{ memberId: "mem_1", nativeAgentId: "agent-1" }],
          }),
        ),
      installationKey: () => ensureInstallationKey(paths),
    })
    await until(() => link.linkUp() && (gateway.received[0]?.length ?? 0) > 0, "link up and the answer received")
    const [frame] = answers(gateway.received[0]!)
    const meta = (frame!.result as { _meta: Record<string, unknown> })._meta
    expect(Object.keys(meta).sort()).toEqual(["capabilities", "hostName", "x-hh/computer-installation"])
    // #44360: the computer is named beside the proof, so Hightea stops showing "This agent host".
    expect(meta.hostName).toEqual(tribeHostName())
    expect(meta.hostName).toBeDefined()
    expect(meta.capabilities).toEqual(["meta-routing-ids@1", "wake-notification@1"])
    const proof = proofOf(frame!)!
    // hi-ahp-ext ComputerInstallationProofSchema (strict): canonical base64url of 32 and 64 bytes, the aliases (none
    // are wired here, so the empty list) and the home team this host joined.
    expect(Object.keys(proof).sort()).toEqual(["agentAliases", "originWorkspaceId", "publicKey", "signature"])
    expect(proof.agentAliases).toEqual([])
    expect(proof.originWorkspaceId).toBe(WORKSPACE)
    expect(proof.publicKey).toMatch(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u)
    expect(proof.signature).toMatch(/^[A-Za-z0-9_-]{86}$/u)
    const bytes = hightea("conn-0", WORKSPACE, HOST)
    expect(await highteaVerifies(proof, bytes)).toBe(true)
    // node:crypto agrees, over the same bytes; any other challenge does not verify.
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: proof.publicKey }, format: "jwk" })
    expect(verify(null, bytes, publicKey, Buffer.from(proof.signature, "base64url"))).toBe(true)
    expect(await highteaVerifies(proof, hightea("conn-1", WORKSPACE, HOST))).toBe(false)
    expect(logLines.some((line) => line.includes("AHP_LINK_UP") && line.includes("installation proof"))).toBe(true)
    // The key file is 0600 and its content is in no log line.
    const keyFile = installationKeyPath(paths)
    expect(statSync(keyFile).mode & 0o777).toBe(0o600)
    const pem = readFileSync(keyFile, "utf8")
    for (const line of logLines) expect(line).not.toContain(pem.split("\n")[1]!)
  })

  it("proves with the same key on every connect, read back from the state folder each time", async () => {
    const paths = freshPaths()
    const { gateway, clock, link } = start({
      onOpen: (ws, index) =>
        ws.send(
          challengeFrame(`initialize:c${String(index)}`, {
            challenge: `conn-${String(index)}`,
            workspaceId: WORKSPACE,
            hostId: HOST,
          }),
        ),
      // No in-memory cache here: each connect reads the file, as a restarted daemon would.
      installationKey: () => ensureInstallationKey(paths),
    })
    await until(() => link.linkUp() && (gateway.received[0]?.length ?? 0) > 0, "link up and the answer received")
    gateway.sockets[0]!.close(4000, "replaced")
    await until(() => !link.linkUp(), "link down")
    clock.fireRedial()
    await until(() => link.linkUp() && (gateway.received[1]?.length ?? 0) > 0, "link up again and the answer received")
    const first = proofOf(answers(gateway.received[0]!)[0]!)!
    const second = proofOf(answers(gateway.received[1]!)[0]!)!
    expect(second.publicKey).toBe(first.publicKey)
    expect(second.signature).not.toBe(first.signature)
    expect(await highteaVerifies(first, hightea("conn-0", WORKSPACE, HOST))).toBe(true)
    expect(await highteaVerifies(second, hightea("conn-1", WORKSPACE, HOST))).toBe(true)
  })

  it("#40107: proves a signed local alias for each member it serves, repeats dropped, and its home team", async () => {
    const paths = freshPaths()
    const { gateway, link } = start({
      onOpen: (ws) =>
        ws.send(challengeFrame("initialize:c0", { challenge: "conn-0", workspaceId: WORKSPACE, hostId: HOST })),
      installationKey: () => ensureInstallationKey(paths),
      agentAliasMembers: () => ["mem_b", "mem_a", "mem_b"],
    })
    await until(() => link.linkUp() && (gateway.received[0]?.length ?? 0) > 0, "link up and the answer received")
    const proof = proofOf(answers(gateway.received[0]!)[0]!)!
    const key = ensureInstallationKey(paths)
    const expected = ["mem_b", "mem_a"].map((memberId) => ({ memberId, localAgentId: aliasOf(key, memberId) }))
    expect(proof.agentAliases).toEqual(expected)
    // hi-ahp-ext BASE64URL_32_BYTES: a sha-256 digest, canonical base64url.
    for (const alias of proof.agentAliases!) {
      expect(alias.localAgentId).toMatch(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u)
    }
    expect(proof.originWorkspaceId).toBe(WORKSPACE)
    expect(await highteaVerifies(proof, hightea("conn-0", WORKSPACE, HOST, expected))).toBe(true)
    // The pairs are signed in the order sent: the same aliases in another order do not verify.
    expect(await highteaVerifies(proof, hightea("conn-0", WORKSPACE, HOST, [...expected].reverse()))).toBe(false)
  })

  it("#40107: applies the initialize's agentBindings before it reads the members it aliases, then signs", async () => {
    const paths = freshPaths()
    const order: string[] = []
    let members: readonly string[] = ["mem_before"]
    const { gateway, link } = start({
      onOpen: (ws) =>
        ws.send(
          challengeFrame("initialize:c0", {
            challenge: "conn-0",
            workspaceId: WORKSPACE,
            hostId: HOST,
            agentBindings: [{ memberId: "mem_shared", nativeAgentId: "@dev/7" }],
          }),
        ),
      installationKey: () => ensureInstallationKey(paths),
      reconcileBindings: (agentBindings) => {
        order.push(`reconcile ${JSON.stringify(agentBindings)}`)
        members = ["mem_after"]
      },
      agentAliasMembers: () => {
        order.push("aliases")
        return members
      },
    })
    await until(() => link.linkUp() && (gateway.received[0]?.length ?? 0) > 0, "link up and the answer received")
    expect(order).toEqual([`reconcile [{"memberId":"mem_shared","nativeAgentId":"@dev/7"}]`, "aliases"])
    const proof = proofOf(answers(gateway.received[0]!)[0]!)!
    expect(proof.agentAliases?.map((alias) => alias.memberId)).toEqual(["mem_after"])
    expect(await highteaVerifies(proof, hightea("conn-0", WORKSPACE, HOST, proof.agentAliases))).toBe(true)
  })

  it("#40107: a key it cannot read refuses before the bindings are touched", async () => {
    const touched: string[] = []
    const { gateway, link } = start({
      onOpen: (ws) =>
        ws.send(challengeFrame("initialize:c0", { challenge: "conn-0", workspaceId: WORKSPACE, hostId: HOST })),
      installationKey: () => {
        throw new Error("no key here")
      },
      reconcileBindings: () => touched.push("reconcile"),
      agentAliasMembers: () => {
        touched.push("aliases")
        return []
      },
    })
    await until(() => (gateway.received[0]?.length ?? 0) > 0, "the refusal")
    expect(answers(gateway.received[0]!)[0]!.error).toMatchObject({ message: "COMPUTER_INSTALLATION_KEY_UNREADABLE" })
    expect(touched).toEqual([])
    expect(link.linkUp()).toBe(false)
  })

  for (const [what, challenge] of [
    ["another workspace", { challenge: "conn-0", workspaceId: "ws_other", hostId: HOST }],
    ["another host", { challenge: "conn-0", workspaceId: WORKSPACE, hostId: "host_other" }],
  ] as const) {
    it(`refuses a challenge for ${what} by name, with no proof and no link`, async () => {
      const paths = freshPaths()
      const { gateway, link, changes } = start({
        onOpen: (ws) => ws.send(challengeFrame("initialize:c0", challenge)),
        installationKey: () => ensureInstallationKey(paths),
      })
      await until(() => (gateway.received[0]?.length ?? 0) > 0, "the refusal")
      expect(answers(gateway.received[0]!)).toEqual([
        {
          jsonrpc: "2.0",
          id: "initialize:c0",
          error: {
            code: -32000,
            message: "COMPUTER_INSTALLATION_MISMATCH",
            data: {
              detail: `the challenge names workspace ${challenge.workspaceId} host ${challenge.hostId}; this host joined workspace ${WORKSPACE} as host ${HOST}`,
            },
          },
        },
      ])
      expect(logLines.some((line) => line.startsWith("ahp-host: AHP_INSTALLATION_MISMATCH: "))).toBe(true)
      expect(link.linkUp()).toBe(false)
      expect(changes).toEqual([])
    })
  }

  it("refuses by name when the key file will not parse, and never replaces it", async () => {
    const paths = freshPaths()
    ensureInstallationKey(paths)
    const keyFile = installationKeyPath(paths)
    writeFileSync(keyFile, "not a key\n")
    chmodSync(keyFile, 0o600)
    expect(() => ensureInstallationKey(paths)).toThrow(AhpHostFileError)
    const { gateway, link, changes } = start({
      onOpen: (ws) =>
        ws.send(challengeFrame("initialize:c0", { challenge: "conn-0", workspaceId: WORKSPACE, hostId: HOST })),
      installationKey: () => ensureInstallationKey(paths),
    })
    await until(() => (gateway.received[0]?.length ?? 0) > 0, "the refusal")
    // The answer crosses the wire: it names the code and no path; the file and its cure stay in this host's log.
    expect(gateway.received[0]).toHaveLength(1)
    expect(gateway.received[0]![0]).not.toContain("/")
    expect(answers(gateway.received[0]!)).toEqual([
      {
        jsonrpc: "2.0",
        id: "initialize:c0",
        error: {
          code: -32000,
          message: "COMPUTER_INSTALLATION_KEY_UNREADABLE",
          data: { detail: "the installation key file is unreadable; this host's Tribe log names it and the cure" },
        },
      },
    ])
    const said = logLines.filter((line) => line.startsWith("ahp-host: AHP_INSTALLATION_KEY_UNREADABLE: "))
    expect(said).toHaveLength(1)
    expect(said[0]).toContain("AHP_HOST_INSTALLATION_KEY_INVALID")
    expect(said[0]).toContain(keyFile)
    expect(readFileSync(keyFile, "utf8")).toBe("not a key\n")
    expect(link.linkUp()).toBe(false)
    expect(changes).toEqual([])
  })

  it("refuses a key file wider than 0600 by name, never reading it", () => {
    const paths = freshPaths()
    ensureInstallationKey(paths)
    chmodSync(installationKeyPath(paths), 0o644)
    let code: string | undefined
    try {
      ensureInstallationKey(paths)
    } catch (error) {
      code = error instanceof AhpHostFileError ? error.code : String(error)
    }
    expect(code).toBe("AHP_HOST_INSTALLATION_KEY_EXPOSED")
  })

  it("refuses a malformed challenge by name", async () => {
    const { gateway, link } = start({
      onOpen: (ws) => ws.send(challengeFrame("initialize:c0", { challenge: "", workspaceId: WORKSPACE, hostId: HOST })),
      installationKey: () => {
        throw new Error("never read for a malformed challenge")
      },
    })
    await until(() => (gateway.received[0]?.length ?? 0) > 0, "the refusal")
    expect(answers(gateway.received[0]!)[0]!.error).toMatchObject({
      code: -32000,
      message: "COMPUTER_INSTALLATION_CHALLENGE_INVALID",
    })
    expect(logLines.some((line) => line.startsWith("ahp-host: AHP_INSTALLATION_CHALLENGE_INVALID: "))).toBe(true)
    expect(link.linkUp()).toBe(false)
  })

  it("answers an initialize with no challenge exactly as before, and never reads the key", async () => {
    let reads = 0
    const { gateway, link } = start({
      installationKey: () => {
        reads++
        throw new Error("no key wanted")
      },
    })
    await until(() => link.linkUp() && (gateway.received[0]?.length ?? 0) > 0, "link up and the answer received")
    expect(answers(gateway.received[0]!)).toEqual([
      {
        jsonrpc: "2.0",
        id: "initialize:c0",
        result: {
          protocolVersion: "1.1.0",
          serverInfo: { name: "tribe-wire", version: TRIBE_HOST_SERVER_INFO.version },
          _meta: { capabilities: ["meta-routing-ids@1", "wake-notification@1"], hostName: tribeHostName() },
        },
      },
    ])
    expect(reads).toBe(0)
  })
})

describe("ahp-host link: the host's name (#44360)", () => {
  it("names the computer `<machine> · Tribe` with the short machine name, and none when it has no usable name", () => {
    expect(tribeHostName("hab1.example.lan")).toEqual({ name: "hab1 · Tribe", machine: "hab1" })
    expect(tribeHostName("hab1")).toEqual({ name: "hab1 · Tribe", machine: "hab1" })
    expect(tribeHostName(" box\t7 ")).toEqual({ name: "box7 · Tribe", machine: "box7" })
    const long = tribeHostName("m".repeat(100))
    expect(long?.name.length).toBe(64)
    expect(long?.name.endsWith(" · Tribe")).toBe(true)
    expect(tribeHostName("")).toBeUndefined()
    expect(tribeHostName(".lan")).toBeUndefined()
  })
})
