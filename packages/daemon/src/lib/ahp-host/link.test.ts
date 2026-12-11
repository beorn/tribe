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
import { afterEach, describe, expect, it } from "vitest"
import { TRIBE_HOST_SERVER_INFO } from "tribe-wire/lib/ahp-host-join"
import { HostRefusal } from "./contract.ts"
import { HOST_PING, HOST_PONG } from "./frames.ts"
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

const initializeFrame = (id: string, versions: string[] = ["1.1.0"]) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: { channel: "ahp-root://", protocolVersions: versions, clientId: id, _meta: { "x-hh/actions": true } },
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

afterEach(() => {
  link?.stop()
  link = undefined
  gateway?.stop()
  gateway = undefined
  // Every line any test logged: the secret is never in one.
  for (const line of logLines) expect(line).not.toContain(SECRET)
  logLines.length = 0
})

function start(extra: { register?: (tables: ReturnType<typeof createHostTables>) => void } = {}) {
  gateway = fakeGateway()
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
          _meta: { capabilities: ["meta-routing-ids@1", "wake-notification@1"] },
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
