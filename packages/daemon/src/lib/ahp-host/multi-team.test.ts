/**
 * @failure #44572: one Tribe serving two Hightea teams crosses them: a wake on one team wakes a seat through the other,
 *           a reply posts to the other team's door or ends the turn on its link, both links assert the home team, one
 *           team's revoke takes the other down, the one-team folder migrates to a new host identity (or loses its key),
 *           or a join/leave needs a daemon restart.
 * @level l2
 * @consumer the ahp-host plugin wired by daemon-run.ts (index.ts startTeam, seat-lane.ts per team, turn-end.ts registry),
 *           `tribe ahp join|leave|migrate` (wire cli/ahp.ts, ahp-host-layout.ts), and Hightea's Gateway per team.
 * @reach fs-walk <fixture-only: the plugin and the layout scan temporary ahp-host state folders under the test tmp base>
 * @testonly none: two in-process fake Gateways (Bun.serve, never staging); the real plugin, seat lanes, link, session
 *           hosts and reply posters; only the seat waker and the door's fetch are recording fakes.
 *
 * @cto/hightea GO conditions (0cba6444) this file holds: 1 (the key stays at the root), 2 (only home asserts origin),
 * 3 Tribe's side (each link aliases its own team's members), 5 (isolation: T2, T3, T4), 6 (migration: T6).
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto"
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join as joinPath, relative } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  type AhpHostJoinRecord,
  ahpHostPaths,
  ensureHostSecret,
  ensureInstallationKey,
  formatMigrationPlan,
  installationKeyPath,
  leaveTeam,
  join as joinTeam,
  leftDir,
  migrateLegacyLayout,
  planMigration,
  readHostSecret,
  readJoinRecord,
  retireLegacyFiles,
  scanTeams,
  teamPaths,
  writeJoinRecord,
} from "tribe-wire/lib/ahp-host-join"
import type { TribeClientApi } from "../plugin-api.ts"
import { bindingsPath } from "./bindings.ts"
import type { SeatWaker } from "./contract.ts"
import { HOST_PING, HOST_PONG, localAgentId, tribeHostName } from "./frames.ts"
import { registerOperation } from "./operations.ts"
import { createHostTables } from "./tables.ts"
import {
  AHP_HOST_ALERT_EMITTER,
  type AhpHostPluginOptions,
  COMPUTER_PAIRING_CAPABILITY,
  createAhpHostPlugin,
  teamAlertSubject,
} from "./index.ts"
import { computerShareProofBytes } from "./pairing.ts"
import { mcpDoorUrl, type ReplyFetch } from "./reply-poster.ts"
import { seatLane } from "./seat-lane.ts"
import { SEAT_FILE_NAME } from "./seats.ts"
import { TRIBE_TOOLS_CUSTOMIZATION_ID, wakeLine } from "./sessions.ts"
import { activeTurnEnder, endHighteaTurn } from "./turn-end.ts"
import { loadTrustedKeys } from "./signed-asks.ts"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

async function until(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function freshRoot(): string {
  const base = mkdtempSync(joinPath(tmpdir(), "ahp-multi-team-"))
  // raw-delete-allow: this test's own mkdtemp root.
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
  return joinPath(base, "tribe", "ahp-host")
}

type Frame = {
  id?: string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string }
}
type Proof = {
  publicKey: string
  signature: string
  agentAliases?: { memberId: string; localAgentId: string }[]
  originWorkspaceId?: string
}

/** One team's in-process fake Gateway: it challenges every connect for its own workspace and host. */
function fakeGateway(workspaceId: string, hostId: string) {
  const frames: Frame[] = []
  const opened: Array<Bun.ServerWebSocket<unknown>> = []
  const authorizations: Array<string | null> = []
  let closed = 0
  let asked = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, srv) {
      authorizations.push(request.headers.get("authorization"))
      if (
        new URL(request.url).pathname === `/gateway/${workspaceId}/host/state` &&
        request.headers.get("Hightea-Host") === hostId
      ) {
        return Response.json({ hostId, link: "ready", ownerAccountId: "acct_own", ownerMemberId: "mem_own" })
      }
      return srv.upgrade(request) ? undefined : new Response("no", { status: 400 })
    },
    websocket: {
      open(ws) {
        opened.push(ws)
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: `initialize:${String(opened.length)}`,
            method: "initialize",
            params: {
              protocolVersions: ["1.1.0"],
              _meta: {
                "x-hh/computer-installation": {
                  challenge: `conn-${workspaceId}-${String(opened.length)}`,
                  workspaceId,
                  hostId,
                },
              },
            },
          }),
        )
      },
      message(ws, message) {
        if (String(message) === HOST_PING) return void ws.send(HOST_PONG)
        frames.push(JSON.parse(String(message)) as Frame)
      },
      close() {
        closed++
      },
    },
  })
  cleanups.push(() => void server.stop(true))
  const origin = `http://127.0.0.1:${String(server.port)}`
  const socket = () => {
    const ws = opened.at(-1)
    if (ws === undefined) throw new Error(`${workspaceId}'s Gateway has no socket`)
    return ws
  }
  const ask = async (method: string, params: unknown): Promise<Frame> => {
    const id = `${workspaceId}-ask:${String(++asked)}`
    socket().send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    await until(() => frames.some((frame) => frame.id === id), `${workspaceId}'s answer to ${method}`)
    return frames.find((frame) => frame.id === id)!
  }
  const notify = (method: string, params: unknown) => socket().send(JSON.stringify({ jsonrpc: "2.0", method, params }))
  /** The proof the n-th initialize answer carried (default: the last). */
  const proof = async (n = opened.length): Promise<Proof> => {
    const id = `initialize:${String(n)}`
    await until(() => frames.some((frame) => frame.id === id), `${workspaceId}'s initialize answer ${String(n)}`)
    const answer = frames.find((frame) => frame.id === id)!
    return (answer.result as { _meta: Record<string, unknown> })._meta["x-hh/computer-installation"] as Proof
  }
  const door = mcpDoorUrl(origin, workspaceId)
  let sessions = 0
  /** createSession → subscribe → authenticate → turnStarted, as the Gateway drives a wake. Answers the steps' frames. */
  const wake = async (memberId: string, deliveryId: string) => {
    const session = `ahp-session:/${workspaceId}-s${String(++sessions)}`
    const turnId = `turn-${deliveryId}`
    const routing = {
      deliveryId,
      turnId,
      agentMemberId: memberId,
      threadRef: `hightea://thread/room-${workspaceId}/m1`,
      triggeringMessageIds: ["m1"],
    }
    const created = await ask("createSession", { channel: session, _meta: routing })
    if (created.error !== undefined) return { created }
    const subscribed = await ask("subscribe", { channel: session })
    const chat = (subscribed.result as { snapshot: { state: { defaultChat: string } } }).snapshot.state.defaultChat
    const authenticated = await ask("authenticate", {
      target: { kind: "mcpServer", session, customizationId: TRIBE_TOOLS_CUSTOMIZATION_ID },
      resource: door,
      token: `tok-${deliveryId}-AAAABBBBCCCCDDDD`,
    })
    notify("dispatchAction", {
      channel: chat,
      clientSeq: 1,
      action: { type: "chat/turnStarted", turnId, _meta: routing },
    })
    return { created, subscribed, authenticated, session, chat }
  }
  return {
    workspaceId,
    hostId,
    origin,
    door,
    frames,
    opened,
    authorizations,
    closes: () => closed,
    reply: (frame: Frame, result: unknown) => socket().send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })),
    ask,
    proof,
    wake,
  }
}
type Gateway = ReturnType<typeof fakeGateway>

/** A team folder written the way `tribe ahp join` leaves it, with its own seat file. */
function joinFolder(
  root: string,
  gateway: Gateway,
  options: { slug: string; home: boolean; seats: readonly Record<string, string>[] },
) {
  const paths = teamPaths(root, gateway.workspaceId)
  ensureHostSecret(paths)
  writeFileSync(
    joinPath(paths.dir, SEAT_FILE_NAME),
    JSON.stringify({ v: 1, workspaceId: gateway.workspaceId, seats: options.seats }),
  )
  writeJoinRecord(paths, {
    origin: gateway.origin,
    workspaceId: gateway.workspaceId,
    hostId: gateway.hostId,
    state: "registered",
    slug: options.slug,
    home: options.home,
  })
  return paths
}

const PRESENT = ["@dev/7", "@dev/4"]

/** The plugin as daemon-run.ts wires it (a seat lane per team), with recording fakes for the waker and the door. */
function startHost(root: string, options: { rescanMs?: number; pairing?: AhpHostPluginOptions["pairing"] } = {}) {
  const logs: string[] = []
  const alerts: Array<Record<string, unknown>> = []
  const changes: Array<{ up: boolean; workspaceId: string }> = []
  const wakes: Array<{ seat: string; deliveryId: string; content: string }> = []
  const posts: Array<{ url: string; deliveryId: string; authorization: string }> = []
  /** #40107's room read at wake goes to the same door: each one, so a test can say whose door and whose token. */
  const reads: Array<{ url: string; authorization: string }> = []
  const log = { info: (line: string) => logs.push(line), error: (line: string) => logs.push(line) }
  let balls = 0
  const waker: SeatWaker = {
    wake: async (seat, ids) => {
      wakes.push({ seat: seat.seat, deliveryId: ids.deliveryId, content: wakeLine(ids) })
      return `ball-${String(++balls)}`
    },
    redue: () => {},
    settle: () => {},
    wasRead: () => true,
    settleLeftover: () => 0,
  }
  const fetch: ReplyFetch = async (url, init) => {
    const body = JSON.parse(init.body) as { params: { name: string; arguments: { deliveryId: string } } }
    if (body.params.name === "thread_read") {
      reads.push({ url, authorization: init.headers.authorization ?? "" })
      const thread = {
        root: {
          id: "m1",
          at: "2026-12-12T09:00:00Z",
          from: { memberId: "mem_own", name: "Ann" },
          text: `Question from ${url}`,
        },
        replies: [],
        more: false,
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify(thread) }] },
          }),
      }
    }
    posts.push({ url, deliveryId: body.params.arguments.deliveryId, authorization: init.headers.authorization ?? "" })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }] } }),
    }
  }
  const api = {
    getActiveSessions: () => PRESENT.map((name, at) => ({ name, pid: at + 1, role: "member" })),
  } satisfies Partial<TribeClientApi> as TribeClientApi
  const lanes = new Map<string, ReturnType<typeof seatLane>>()
  const plugin = createAhpHostPlugin({
    dir: root,
    writeAlert: (line) => alerts.push(JSON.parse(line) as Record<string, unknown>),
    lane: (team) => {
      // As daemon-run.ts wires it: the team's own folder, and condition 4's alias recomputation with the one key.
      const lane = seatLane({ dir: team.dir, log, pollMs: 20, localAgentId: team.localAgentId })
      lanes.set(team.workspaceId, lane)
      return lane
    },
    onLinkChange: (up, workspaceId) => changes.push({ up, workspaceId }),
    link: { log, jitter: () => 0.5 },
    sessions: { waker, fetch },
    ...(options.rescanMs === undefined ? {} : { rescanMs: options.rescanMs }),
    ...(options.pairing === undefined ? {} : { pairing: options.pairing }),
  })
  expect(plugin.unavailableReason?.()).toBeUndefined()
  expect(plugin.available()).toBe(true)
  let dispose = plugin.start(api)
  const stop = () => {
    dispose?.()
    dispose = undefined
  }
  cleanups.push(stop)
  const upCount = (workspaceId: string) => changes.filter((c) => c.up && c.workspaceId === workspaceId).length
  return { plugin, logs, alerts, changes, wakes, posts, reads, lanes, stop, upCount }
}

/** Two origins share a team slug and seat @dev/7, with distinct workspace and member IDs. A also serves @dev/4. */
async function twoTeams() {
  const root = freshRoot()
  const a = fakeGateway("ws_team_a", "host_a")
  const b = fakeGateway("ws_team_b", "host_b")
  joinFolder(root, a, {
    slug: "team-a",
    home: true,
    seats: [
      { seat: "@dev/7", memberId: "mem_a7" },
      { seat: "@dev/4", memberId: "mem_a4" },
    ],
  })
  joinFolder(root, b, { slug: "team-a", home: false, seats: [{ seat: "@dev/7", memberId: "mem_b7" }] })
  const host = startHost(root)
  await until(() => [a, b].every((team) => team.frames.some((frame) => frame.id === "initialize:1")), "both links up")
  return { root, a, b, host }
}

describe("#44572 one Tribe, two Hightea teams", () => {
  it("enrolls a signed-in browser through the live team link alone, starting without keys", async () => {
    const { root, a, b, host } = await twoTeams()
    const hello = a.frames.find((f) => f.id === "initialize:1")?.result as { _meta: { capabilities: string[] } }
    const caps = hello._meta.capabilities
    expect(caps).toEqual(expect.arrayContaining(["member-signed-asks", "browser-approval-pending@1"]))
    expect(caps).not.toContain("agent-wakers@1")
    const pending = (change: Record<string, unknown> = {}) =>
      a.ask("x-hh/browserApprovals/pending", { workspaceId: a.workspaceId, hostId: a.hostId, ...change })
    for (const change of [{ hostId: b.hostId }, { workspaceId: b.workspaceId }, { filerAccountId: "acct_own" }]) {
      expect((await pending(change)).result).toEqual({ started: false })
    }
    const next = async (method: string) => {
      const find = () => a.frames.findIndex((f) => f.method === "x-hh/browserApprovals/" + method)
      await until(() => find() >= 0, method)
      return a.frames.splice(find(), 1)[0]!
    }
    const publicKey = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!
    const nonce = randomBytes(32)
    const raw = Buffer.from(publicKey, "base64url")
    const commit = createHash("sha256")
      .update("hightea-approval-commit-v1")
      .update(raw)
      .update(nonce)
      .digest("base64url")
    const filed = {
      id: "ap_a",
      publicKey,
      commit,
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      filerAccountId: "acct_own",
    }
    expect((await pending()).result).toEqual({ started: true })
    a.reply(await next("list"), { pending: [filed] })
    const answer = await next("answer")
    const opened = { ...filed, hostRandom: answer.params?.hostRandom, nonce: nonce.toString("base64url") }
    expect(loadTrustedKeys(teamPaths(root, a.workspaceId).dir)).toEqual([])
    expect((await pending()).result).toEqual({ started: true })
    a.reply(answer, opened)
    a.reply(await next("list"), { pending: [opened] })
    const spent = await next("approve")
    expect(spent.params).toEqual({ id: filed.id, keyFingerprint: createHash("sha256").update(raw).digest("base64url") })
    a.reply(spent, opened)
    expect(loadTrustedKeys(teamPaths(root, a.workspaceId).dir)).toMatchObject([{ publicKey, owner: true }])
    expect(loadTrustedKeys(teamPaths(root, b.workspaceId).dir)).toEqual([])
    const secret = readHostSecret(teamPaths(root, a.workspaceId))
    expect(a.authorizations.at(-1)).toBe(`Bearer ${secret}`)
    expect(host.logs.join("\n")).not.toContain(secret)
  })
  it("T1: each team links with its own secret and proves with the one installation key; only the home link asserts origin", async () => {
    const { root, a, b, host } = await twoTeams()
    expect(host.plugin.teams()).toEqual(["ws_team_a", "ws_team_b"])
    expect(a.authorizations).toEqual([`Bearer ${readHostSecret(teamPaths(root, a.workspaceId))}`])
    expect(b.authorizations).toEqual([`Bearer ${readHostSecret(teamPaths(root, b.workspaceId))}`])
    expect(a.authorizations[0]).not.toBe(b.authorizations[0])
    const proofA = await a.proof()
    const proofB = await b.proof()
    const key = ensureInstallationKey({ dir: root })
    const publicKey = createPublicKey(key).export({ format: "jwk" }).x
    expect(proofA.publicKey).toBe(publicKey)
    expect(proofB.publicKey).toBe(publicKey)
    // Condition 2: the home team's proof asserts its own workspace; the other team's proof carries no origin at all.
    expect(proofA.originWorkspaceId).toBe(a.workspaceId)
    expect(Object.keys(proofB).sort()).toEqual(["agentAliases", "publicKey", "signature"])
    expect("originWorkspaceId" in proofB).toBe(false)
    // Condition 3 (Tribe's side): each link aliases only its own seat file's members.
    expect(proofA.agentAliases?.map((alias) => alias.memberId)).toEqual(["mem_a4", "mem_a7"])
    expect(proofB.agentAliases?.map((alias) => alias.memberId)).toEqual(["mem_b7"])
  })

  it("condition 1: the installation key is one file at the root, 0600, never in a team folder, a left folder or a log", async () => {
    const { root, b, host } = await twoTeams()
    const keyFile = installationKeyPath({ dir: root })
    expect(statSync(keyFile).mode & 0o777).toBe(0o600)
    const keyText = readFileSync(keyFile, "utf8")
    expect(leaveTeam(root, b.workspaceId).workspaceId).toBe(b.workspaceId)
    /** Every file under the root but the key itself. */
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = joinPath(dir, name)
        return lstatSync(path).isDirectory() ? files(path) : [path]
      })
    const others = files(root).filter((path) => path !== keyFile)
    expect(others.filter((path) => path.endsWith("installation-key"))).toEqual([])
    for (const path of others) expect(readFileSync(path, "utf8"), relative(root, path)).not.toContain(keyText.trim())
    expect(readdirSync(leftDir(root))).toHaveLength(1)
    for (const line of host.logs) expect(line).not.toContain("PRIVATE KEY")
  })

  it("T2: a wake on A reaches only A's seats; B's member for the same seat wakes only through B", async () => {
    const { a, b, host } = await twoTeams()
    // A's member for @dev/7 wakes @dev/7 through A.
    const onA = await a.wake("mem_a7", "dA1")
    expect(onA.created.error).toBeUndefined()
    await until(() => host.wakes.length === 1, "A's wake")
    expect(host.wakes[0]).toMatchObject({ seat: "@dev/7", deliveryId: "dA1" })
    // B's member for the same seat is no seat on A: refused by name, nobody woken.
    expect((await a.wake("mem_b7", "dA2")).created.error?.message).toBe("AGENT_NOT_MAPPED")
    // A's members are no seats on B: refused by name, nobody woken, even for the seat B serves.
    expect((await b.wake("mem_a7", "dB1")).created.error?.message).toBe("AGENT_NOT_MAPPED")
    expect((await b.wake("mem_a4", "dB2")).created.error?.message).toBe("AGENT_NOT_MAPPED")
    // B's own member wakes @dev/7 through B, as its own turn beside A's.
    const onB = await b.wake("mem_b7", "dB3")
    expect(onB.created.error).toBeUndefined()
    await until(() => host.wakes.length === 2, "B's wake")
    expect(host.wakes.map((wake) => [wake.seat, wake.deliveryId])).toEqual([
      ["@dev/7", "dA1"],
      ["@dev/7", "dB3"],
    ])
    expect(host.plugin.sessions("ws_team_a")?.holds("dA1")).toBe("open")
    expect(host.plugin.sessions("ws_team_b")?.holds("dA1")).toBeUndefined()
    expect(host.plugin.sessions("ws_team_b")?.holds("dB3")).toBe("open")
    // A session one team holds is foreign on the other team's link.
    const foreign = await b.ask("authenticate", {
      target: { kind: "mcpServer", session: onA.session, customizationId: TRIBE_TOOLS_CUSTOMIZATION_ID },
      resource: b.door,
      token: "tok-cross-AAAABBBBCCCCDDDD",
    })
    expect(foreign.error?.message).toBe("FOREIGN_SESSION")
  })

  it("T3: teams with the same slug deliver their own questions, post their own replies and complete on their own links", async () => {
    const { a, b, host } = await twoTeams()
    await a.wake("mem_a7", "dA1")
    await b.wake("mem_b7", "dB1")
    await until(() => host.wakes.length === 2, "both wakes")
    // Each wake read its room at its own team's door under its own turn's token.
    await until(() => host.reads.length === 2, "both room reads")
    expect(host.reads).toContainEqual({ url: a.door, authorization: "Bearer tok-dA1-AAAABBBBCCCCDDDD" })
    expect(host.reads).toContainEqual({ url: b.door, authorization: "Bearer tok-dB1-AAAABBBBCCCCDDDD" })
    const wakeA = host.wakes.find((wake) => wake.deliveryId === "dA1")?.content
    const wakeB = host.wakes.find((wake) => wake.deliveryId === "dB1")?.content
    expect(wakeA).toContain(`Question from ${a.door}`)
    expect(wakeA).not.toContain(`Question from ${b.door}`)
    expect(wakeB).toContain(`Question from ${b.door}`)
    expect(wakeB).not.toContain(`Question from ${a.door}`)
    const completes = (gateway: Gateway) =>
      gateway.frames.filter(
        (frame) =>
          frame.method === "action" &&
          (frame.params?.action as { type?: string } | undefined)?.type === "chat/turnComplete",
      )
    expect(await endHighteaTurn("@dev/7", { deliveryId: "dA1", outcome: "done", text: "answer for A" })).toEqual({
      ended: "complete",
      posted: true,
    })
    expect(host.posts).toEqual([{ url: a.door, deliveryId: "dA1", authorization: "Bearer tok-dA1-AAAABBBBCCCCDDDD" }])
    await until(() => completes(a).length === 1, "A's turnComplete")
    expect(completes(b)).toEqual([])
    expect(host.plugin.sessions("ws_team_b")?.holds("dB1")).toBe("open")
    expect(await endHighteaTurn("@dev/7", { deliveryId: "dB1", outcome: "done", text: "answer for B" })).toEqual({
      ended: "complete",
      posted: true,
    })
    expect(host.posts.at(-1)).toEqual({
      url: b.door,
      deliveryId: "dB1",
      authorization: "Bearer tok-dB1-AAAABBBBCCCCDDDD",
    })
    await until(() => completes(b).length === 1, "B's turnComplete")
    expect(completes(a)).toHaveLength(1)
    // A delivery no team holds is refused by name, never sent to a default team.
    expect(await endHighteaTurn("@dev/7", { deliveryId: "dNone", outcome: "done", text: "x" })).toMatchObject({
      code: "AHP_TURN_UNKNOWN",
    })
    expect(host.posts).toHaveLength(2)
  })

  it("T3: a delivery two teams' hosts both hold is refused AHP_TURN_AMBIGUOUS and ended on neither", async () => {
    const { a, b, host } = await twoTeams()
    // Staging and production are separate databases: their delivery ids can collide.
    await a.wake("mem_a7", "dSame")
    await b.wake("mem_b7", "dSame")
    await until(() => host.wakes.length === 2, "both wakes")
    expect(await endHighteaTurn("@dev/7", { deliveryId: "dSame", outcome: "done", text: "x" })).toMatchObject({
      code: "AHP_TURN_AMBIGUOUS",
    })
    expect(host.posts).toEqual([])
    expect(host.plugin.sessions("ws_team_a")?.holds("dSame")).toBe("open")
    expect(host.plugin.sessions("ws_team_b")?.holds("dSame")).toBe("open")
  })

  it("handlers' ownsBall asks every team's host", async () => {
    const { a, b, host } = await twoTeams()
    await a.wake("mem_a7", "dA1")
    await b.wake("mem_b7", "dB1")
    await until(() => host.wakes.length === 2, "both wakes")
    await until(() => activeTurnEnder()?.ownsBall("ball-2") === true, "B's ball to be held")
    const ender = activeTurnEnder()
    expect(ender?.ownsBall("ball-1")).toBe(true)
    expect(ender?.ownsBall("ball-2")).toBe(true)
    expect(ender?.ownsBall("ball-3")).toBe(false)
  })

  it("keeps revocation alarms separate when staging and production share a slug", () => {
    expect(teamAlertSubject({ workspaceId: "ws_stage", slug: "hh" })).not.toBe(
      teamAlertSubject({ workspaceId: "ws_prod", slug: "hh" }),
    )
  })

  it("T4: A gets 4003; B stays up and keeps serving; only A's alert subject fires, naming A, and A is not redialed", async () => {
    const { a, b, host } = await twoTeams()
    const before = host.alerts.length
    a.opened[0]!.close(4003, "HOST_REVOKED")
    await until(() => host.changes.some((c) => !c.up && c.workspaceId === a.workspaceId), "A down")
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(a.opened).toHaveLength(1)
    expect(host.changes.filter((c) => c.workspaceId === b.workspaceId)).toEqual([
      { up: true, workspaceId: b.workspaceId },
    ])
    const fired = host.alerts.slice(before).filter((alert) => alert.state === "firing")
    expect(fired).toHaveLength(1)
    expect(fired[0]).toMatchObject({
      emitter: AHP_HOST_ALERT_EMITTER,
      subject: teamAlertSubject({ workspaceId: a.workspaceId, slug: "team-a" }),
      condition: "AHP_LINK_REVOKED",
    })
    expect(fired[0]!.subject).toBe("ahp-host ws_team_a")
    expect(String(fired[0]!.summary)).toContain("team team-a")
    expect(String(fired[0]!.summary)).toContain("host_a")
    expect(String(fired[0]!.summary)).not.toContain("host_b")
    // B still serves its own seats.
    expect((await b.wake("mem_b7", "dB9")).created.error).toBeUndefined()
    await until(() => host.wakes.some((wake) => wake.deliveryId === "dB9"), "B's wake after A's revoke")
    expect(b.opened).toHaveLength(1)
  })

  it("T7: a team joined while running starts its link within one rescan; leaving it stops that link alone", async () => {
    const root = freshRoot()
    const a = fakeGateway("ws_team_a", "host_a")
    joinFolder(root, a, { slug: "team-a", home: true, seats: [{ seat: "@dev/7", memberId: "mem_a7" }] })
    const host = startHost(root, { rescanMs: 30 })
    await until(() => host.upCount(a.workspaceId) === 1, "A up")
    const b = fakeGateway("ws_team_b", "host_b")
    const joined = await joinTeam({
      origin: b.origin,
      teamSlug: "team-b",
      code: "C0DE",
      paths: { dir: root },
      fetch: (async () =>
        new Response(JSON.stringify({ workspaceId: b.workspaceId, hostId: b.hostId, state: "registered" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    })
    expect(joined).toMatchObject({
      workspaceId: b.workspaceId,
      slug: "team-b",
      home: true,
      dir: teamPaths(root, b.workspaceId).dir,
    })
    writeFileSync(
      joinPath(joined.dir, SEAT_FILE_NAME),
      JSON.stringify({ v: 1, workspaceId: b.workspaceId, seats: [{ seat: "@dev/7", memberId: "mem_b7" }] }),
    )
    await until(() => host.upCount(b.workspaceId) === 1, "B up without a restart")
    expect(host.plugin.teams()).toEqual([a.workspaceId, b.workspaceId])
    expect(b.authorizations).toEqual([`Bearer ${readHostSecret(teamPaths(root, b.workspaceId))}`])
    expect((await b.wake("mem_b7", "dB1")).created.error).toBeUndefined()
    const left = leaveTeam(root, "team-b")
    expect(left).toMatchObject({ workspaceId: b.workspaceId, slug: "team-b", from: teamPaths(root, b.workspaceId).dir })
    expect(left.to).toMatch(/\/left\/ws_team_b-[0-9T:-]+Z$/u)
    // B's seat file arrived after B linked, so B's link may have redialed once for its new alias set (pmr-1211-J MED 4):
    // wait for the leave itself, then for B's last socket to close.
    await until(() => !host.plugin.teams().includes(b.workspaceId), "B stopped by the rescan")
    await until(() => b.closes() === b.opened.length, "B's link closed")
    expect(host.plugin.teams()).toEqual([a.workspaceId])
    expect(existsSync(teamPaths(root, b.workspaceId).dir)).toBe(false)
    expect(readdirSync(leftDir(root)).filter((name) => name.startsWith("ws_team_b-"))).toHaveLength(1)
    // A never saw a thing: one socket, still up, still serving.
    expect(a.opened).toHaveLength(1)
    expect(a.closes()).toBe(0)
    expect(host.changes.filter((c) => c.workspaceId === a.workspaceId)).toEqual([
      { up: true, workspaceId: a.workspaceId },
    ])
    expect((await a.wake("mem_a7", "dA1")).created.error).toBeUndefined()
    // B's delivery is gone with its host: a turn end for it is refused by name.
    expect(await endHighteaTurn("@dev/7", { deliveryId: "dB1", outcome: "done", text: "x" })).toMatchObject({
      code: "AHP_TURN_UNKNOWN",
    })
  })

  it("S3 seams: a pairing folder is no team; teamRegistered starts a completed folder at once and only once; joinedWorkspaceIds and the signer", async () => {
    const root = freshRoot()
    const a = fakeGateway("ws_team_a", "host_a")
    joinFolder(root, a, { slug: "team-a", home: true, seats: [{ seat: "@dev/7", memberId: "mem_a7" }] })
    // No rescan inside this test: only teamRegistered can start B.
    const host = startHost(root, { rescanMs: 60_000 })
    await until(() => host.upCount(a.workspaceId) === 1, "A up")
    const b = fakeGateway("ws_team_b", "host_b")
    const bPaths = teamPaths(root, b.workspaceId)
    mkdirSync(bPaths.dir, { recursive: true, mode: 0o700 })
    writeFileSync(joinPath(bPaths.dir, "pairing.json"), "{}", { mode: 0o600 })
    host.plugin.rescan()
    expect(scanTeams(root)).toMatchObject({
      teams: [{ workspaceId: a.workspaceId }],
      incomplete: [],
      pairing: [b.workspaceId],
    })
    expect(host.logs.filter((line) => line.includes("AHP_TEAM_INCOMPLETE"))).toEqual([])
    expect(host.plugin.joinedWorkspaceIds()).toEqual(new Set([a.workspaceId]))
    // Registered: the pairing writes host-secret, then host-join.json, then calls onRegistered.
    joinFolder(root, b, { slug: "team-b", home: false, seats: [{ seat: "@dev/7", memberId: "mem_b7" }] })
    host.plugin.teamRegistered({ workspaceId: b.workspaceId })
    host.plugin.teamRegistered({ workspaceId: b.workspaceId })
    await until(() => host.upCount(b.workspaceId) === 1, "B up at once")
    host.plugin.rescan()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(b.opened).toHaveLength(1)
    expect(host.plugin.joinedWorkspaceIds()).toEqual(new Set([a.workspaceId, b.workspaceId]))
    // The signer: built once, Hightea's computerId for the key, and signatures the key's public half verifies.
    const signer = host.plugin.installation()
    expect(host.plugin.installation()).toBe(signer)
    const key = ensureInstallationKey({ dir: root })
    const raw = Buffer.from(String(createPublicKey(key).export({ format: "jwk" }).x), "base64url")
    expect(signer.keyId).toBe(createHash("sha256").update(raw).digest("base64url"))
    expect(signer).not.toHaveProperty("privateKey")
    const bytes = new TextEncoder().encode("hightea/computer-share/v1 test")
    expect(verify(null, bytes, createPublicKey(key), signer.sign(bytes))).toBe(true)
  })
})

describe("#44572 invokeOperation dispatch", () => {
  it("routes by operationId, so pair registers beside agent-share; an unregistered one is refused naming what is served", async () => {
    const tables = createHostTables()
    registerOperation(tables, "agent-share", () => ({ status: "share" }))
    registerOperation(tables, "pair", (params) => ({ status: "pair", input: (params as { input: unknown }).input }))
    expect(() => registerOperation(tables, "pair", () => null)).toThrow(/pair is registered twice/u)
    const invoke = tables.handler("x-ahpd/invokeOperation")
    const ctx = {} as Parameters<NonNullable<typeof invoke>>[1]
    expect(await invoke?.({ channel: "x-hh-pairing://", operationId: "pair", input: { a: 1 } }, ctx)).toEqual({
      status: "pair",
      input: { a: 1 },
    })
    expect(await invoke?.({ channel: "x-hh-pairing://", operationId: "agent-share", input: {} }, ctx)).toEqual({
      status: "share",
    })
    expect(() => invoke?.({ channel: "x-hh-pairing://", operationId: "other" }, ctx)).toThrow(
      /OPERATION_NOT_ALLOWLISTED|serves only agent-share, pair/u,
    )
    expect(() => invoke?.({ channel: "x-other://", operationId: "pair" }, ctx)).toThrow()
  })
})

describe("#44572 join", () => {
  const receipt = (workspaceId: string, hostId: string) =>
    (async () =>
      new Response(JSON.stringify({ workspaceId, hostId, state: "registered" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch

  it("writes teams/<ws>/, home only for the first team of an origin, and refuses only the same team again", async () => {
    const root = freshRoot()
    const first = await joinTeam({
      origin: "https://h.example",
      teamSlug: "one",
      code: "c1",
      paths: { dir: root },
      fetch: receipt("ws_one", "host_1"),
    })
    const second = await joinTeam({
      origin: "https://h.example",
      teamSlug: "two",
      code: "c2",
      paths: { dir: root },
      fetch: receipt("ws_two", "host_2"),
    })
    const other = await joinTeam({
      origin: "https://staging.example",
      teamSlug: "one",
      code: "c3",
      paths: { dir: root },
      fetch: receipt("ws_stage", "host_3"),
    })
    expect([first.home, second.home, other.home]).toEqual([true, false, true])
    expect(readJoinRecord(teamPaths(root, "ws_two"))).toEqual({
      origin: "https://h.example",
      workspaceId: "ws_two",
      hostId: "host_2",
      state: "registered",
      slug: "two",
      home: false,
    } satisfies AhpHostJoinRecord)
    expect(scanTeams(root).teams.map((team) => team.workspaceId)).toEqual(["ws_one", "ws_stage", "ws_two"])
    // The same slug at the same origin is refused before the code is spent.
    let fetched = 0
    const counting = (async () => {
      fetched++
      return new Response("{}", { status: 500 })
    }) as unknown as typeof fetch
    await expect(
      joinTeam({ origin: "https://h.example", teamSlug: "two", code: "c4", paths: { dir: root }, fetch: counting }),
    ).rejects.toMatchObject({ code: "AHP_JOIN_ALREADY_JOINED" })
    expect(fetched).toBe(0)
    // A receipt naming a team already joined (a migrated folder has no slug) is refused, and the new host's secret kept aside.
    await expect(
      joinTeam({
        origin: "https://h.example",
        teamSlug: "alias-of-one",
        code: "c5",
        paths: { dir: root },
        fetch: receipt("ws_one", "host_9"),
      }),
    ).rejects.toMatchObject({ code: "AHP_JOIN_ALREADY_JOINED", message: expect.stringContaining("revoke host host_9") })
    expect(readJoinRecord(teamPaths(root, "ws_one")).hostId).toBe("host_1")
    expect(readdirSync(leftDir(root)).filter((name) => name.startsWith("ws_one-duplicate-"))).toHaveLength(1)
  })

  it("refuses while a one-team folder still waits for the daemon's migration", async () => {
    const root = freshRoot()
    ensureHostSecret(ahpHostPaths(root))
    writeJoinRecord(ahpHostPaths(root), {
      origin: "https://h.example",
      workspaceId: "ws_old",
      hostId: "host_old",
      state: "registered",
    })
    await expect(
      joinTeam({
        origin: "https://h.example",
        teamSlug: "new",
        code: "c",
        paths: { dir: root },
        fetch: receipt("ws_new", "host_new"),
      }),
    ).rejects.toMatchObject({ code: "AHP_JOIN_MIGRATION_PENDING" })
  })
})

describe("#44572 T6: migrating the one-team folder", () => {
  /** Today's hab1 layout: the team's four files and the installation key at the root. */
  function legacyRoot(origin = "https://hightea.example") {
    const root = freshRoot()
    const paths = ahpHostPaths(root)
    const secret = ensureHostSecret(paths)
    writeJoinRecord(paths, {
      origin,
      workspaceId: "ws_prod",
      hostId: "host_prod",
      state: "registered",
      agentMemberId: "mem_agent",
    })
    writeFileSync(
      joinPath(root, SEAT_FILE_NAME),
      JSON.stringify({ v: 1, workspaceId: "ws_prod", seats: [{ seat: "@dev/7", memberId: "mem_p7" }] }),
      { mode: 0o600 },
    )
    writeFileSync(bindingsPath(root), JSON.stringify({ v: 1, bindings: [] }), { mode: 0o600 })
    const key = readFileSync(installationKeyPath({ dir: (ensureInstallationKey({ dir: root }), root) }), "utf8")
    return { root, secret, key }
  }

  /** Every path under `dir` with its inode, size and mtime: what "changes nothing" compares. */
  function snapshot(dir: string): string[] {
    const walk = (at: string): string[] =>
      readdirSync(at).flatMap((name) => {
        const path = joinPath(at, name)
        const stat = lstatSync(path)
        const line = `${relative(dir, path)} ${String(stat.ino)} ${String(stat.size)} ${String(stat.mtimeMs)}`
        return stat.isDirectory() ? [line, ...walk(path)] : [line]
      })
    return walk(dir).sort()
  }

  it("the dry run (tribe ahp migrate --dry-run's plan) prints every move and changes nothing", () => {
    const { root } = legacyRoot()
    const before = snapshot(root)
    const out = formatMigrationPlan(root, planMigration(root))
    expect(snapshot(root)).toEqual(before)
    const team = teamPaths(root, "ws_prod").dir
    expect(out[0]).toBe(
      `would migrate team ws_prod into ${team} (the daemon does this at its next start, holding the host lock):`,
    )
    for (const name of ["host-secret", SEAT_FILE_NAME, "bindings.json"]) {
      expect(out).toContain(
        `  link   ${joinPath(root, name)} -> ${joinPath(team, name)}  (hard link: the same file under its team folder, nothing rewritten)`,
      )
    }
    expect(out).toContain(
      `  write  ${joinPath(root, "host-join.json")} -> ${joinPath(team, "host-join.json")}  (the same record with home: true, written last)`,
    )
    expect(out).toContain(
      `  keep   ${joinPath(root, "installation-key")}  (stays at the root: one key and one lock for every team)`,
    )
    // @cto/hightea 06da4169: after the first link-up each linked file keeps one name (the root's is unlinked); only the
    // root join record, a separate file with no secret, is renamed into left/.
    for (const name of ["host-secret", SEAT_FILE_NAME, "bindings.json"]) {
      expect(out).toContain(
        `  unlink ${joinPath(root, name)} -> ${joinPath(team, name)}  (kept until the moved team links once, then this second name is removed: the file keeps one name, its team folder's)`,
      )
    }
    expect(out.filter((line) => line.startsWith("  retire "))).toEqual([
      `  retire ${joinPath(root, "host-join.json")} -> ${joinPath(leftDir(root), "legacy-<ts>", "host-join.json")}  (kept until the moved team links once, then renamed into left/ (a separate record, no secret))`,
    ])
  })

  it("keeps the hostId, secret and key; is crash-idempotent; keeps the root files until retired; never migrates back", () => {
    const { root, secret, key } = legacyRoot()
    const team = teamPaths(root, "ws_prod")
    // A crash after the first link: the folder holds a secret but no record, so it is no team yet.
    const plan = planMigration(root)
    expect(plan.state).toBe("pending")
    const firstLink = plan.steps.find((step) => step.action === "link")!
    migrateLegacyLayoutPartially(firstLink.from!, firstLink.to)
    expect(scanTeams(root)).toMatchObject({ teams: [], incomplete: [{ name: "ws_prod" }] })
    // The next start finishes it.
    expect(migrateLegacyLayout(root).state).toBe("migrated")
    expect(readJoinRecord(team)).toEqual({
      origin: "https://hightea.example",
      workspaceId: "ws_prod",
      hostId: "host_prod",
      state: "registered",
      agentMemberId: "mem_agent",
      home: true,
    })
    expect(readHostSecret(team)).toBe(secret)
    expect(statSync(team.secret).mode & 0o777).toBe(0o600)
    expect(statSync(team.secret).ino).toBe(statSync(ahpHostPaths(root).secret).ino)
    expect(readFileSync(installationKeyPath({ dir: root }), "utf8")).toBe(key)
    expect(existsSync(joinPath(team.dir, "installation-key"))).toBe(false)
    expect(readFileSync(joinPath(team.dir, SEAT_FILE_NAME), "utf8")).toContain("mem_p7")
    // Again: nothing more happens, and the root's old files are still there.
    const after = snapshot(root)
    expect(migrateLegacyLayout(root).state).toBe("migrated")
    expect(snapshot(root)).toEqual(after)
    for (const name of ["host-secret", "host-join.json", SEAT_FILE_NAME, "bindings.json"]) {
      expect(existsSync(joinPath(root, name))).toBe(true)
    }
    // Retired once the team linked (06da4169: exactly one name per secret): each hard-linked root name is unlinked,
    // never renamed into left/; only the root join record (no secret) is renamed there.
    const moved = retireLegacyFiles(root, "ws_prod", new Date("2026-12-12T08:00:00Z"))
    expect(moved.map((move) => [move.action, relative(root, move.from), relative(root, move.to)])).toEqual([
      ["unlinked", "host-secret", "teams/ws_prod/host-secret"],
      ["unlinked", SEAT_FILE_NAME, `teams/ws_prod/${SEAT_FILE_NAME}`],
      ["unlinked", "bindings.json", "teams/ws_prod/bindings.json"],
      ["renamed", "host-join.json", "left/legacy-2026-12-12T08-00-00Z/host-join.json"],
    ])
    expectOneNamePerSecret(root, "ws_prod")
    expect(planMigration(root).state).toBe("none")
    expect(migrateLegacyLayout(root).state).toBe("none")
    expect(readHostSecret(team)).toBe(secret)
    expect(readFileSync(installationKeyPath({ dir: root }), "utf8")).toBe(key)
  })

  it("the plugin migrates at start, links as the same host with the same secret and key, then retires the root files", async () => {
    const gateway = fakeGateway("ws_prod", "host_prod")
    const { root, secret, key } = legacyRoot(gateway.origin)
    const host = startHost(root)
    await until(() => host.upCount("ws_prod") === 1, "the migrated team's link")
    expect(gateway.authorizations).toEqual([`Bearer ${secret}`])
    const proof = await gateway.proof()
    expect(proof.publicKey).toBe(
      createPublicKey(readFileSync(installationKeyPath({ dir: root }), "utf8")).export({ format: "jwk" }).x,
    )
    expect(readFileSync(installationKeyPath({ dir: root }), "utf8")).toBe(key)
    // Home: the migrated team still asserts its origin and its seat file's members.
    expect(proof.originWorkspaceId).toBe("ws_prod")
    expect(proof.agentAliases?.map((alias) => alias.memberId)).toEqual(["mem_p7"])
    expect(host.logs.some((line) => line.startsWith("ahp-host: AHP_HOST_MIGRATED: "))).toBe(true)
    await until(() => !existsSync(ahpHostPaths(root).join), "the root's old files retired")
    expect(host.logs.some((line) => line.startsWith("ahp-host: AHP_HOST_LEGACY_RETIRED: "))).toBe(true)
    expect(readdirSync(leftDir(root)).filter((name) => name.startsWith("legacy-"))).toHaveLength(1)
    // @cto/hightea 06da4169 (condition 6): after migration and the first link-up, exactly one name per secret.
    expectOneNamePerSecret(root, "ws_prod")
    expect(readHostSecret(teamPaths(root, "ws_prod"))).toBe(secret)
  })
})

/**
 * Condition 6 (06da4169): every file in teams/<ws>/ has exactly one name (nlink 1), no team file is left at the root,
 * and left/legacy-<ts>/ holds no secret: only records that differ from the team's (the old join record, bindings the
 * running team rewrote), or nothing.
 */
function expectOneNamePerSecret(root: string, workspaceId: string): void {
  const team = teamPaths(root, workspaceId).dir
  for (const name of readdirSync(team)) {
    expect(statSync(joinPath(team, name)).nlink, `${name} has one name`).toBe(1)
  }
  for (const name of ["host-secret", "host-join.json", SEAT_FILE_NAME, "bindings.json"]) {
    expect(existsSync(joinPath(root, name)), `no root ${name}`).toBe(false)
  }
  const legacy = existsSync(leftDir(root))
    ? readdirSync(leftDir(root)).filter((name) => name.startsWith("legacy-"))
    : []
  for (const folder of legacy) {
    const kept = readdirSync(joinPath(leftDir(root), folder))
    expect(kept).not.toContain("host-secret")
    expect(
      kept.every((name) => ["host-join.json", "bindings.json", SEAT_FILE_NAME].includes(name)),
      kept.join(),
    ).toBe(true)
  }
  // The installation key keeps its one root name too.
  expect(statSync(installationKeyPath({ dir: root })).nlink).toBe(1)
}

/** A crash midway through the migration: one link made, nothing else. */
function migrateLegacyLayoutPartially(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
  linkSync(from, to)
}

/**
 * T5's one fake Hightea origin: the Gateway for every workspace at /gateway/<ws>/host (each challenges for its own
 * workspace and host), and the computer-approvals routes (device request, share, register) a pair runs against.
 */
function fakeHighteaOrigin(
  hosts: Record<string, string>,
  registered: { workspaceId: string; workspaceSlug: string; hostId: string },
) {
  const sockets = new Map<string, Array<Bun.ServerWebSocket<{ workspaceId: string }>>>()
  const frames = new Map<string, Frame[]>()
  const authorizations = new Map<string, Array<string | null>>()
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  let registers = 0
  let asked = 0
  const server = Bun.serve<{ workspaceId: string }>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, srv) {
      const path = new URL(request.url).pathname
      const gateway = /^\/gateway\/([^/]+)\/host$/u.exec(path)
      if (gateway !== null) {
        const workspaceId = decodeURIComponent(gateway[1]!)
        if (hosts[workspaceId] === undefined) return new Response("no such workspace", { status: 404 })
        authorizations.set(workspaceId, [
          ...(authorizations.get(workspaceId) ?? []),
          request.headers.get("authorization"),
        ])
        return srv.upgrade(request, { data: { workspaceId } }) ? undefined : new Response("no", { status: 400 })
      }
      const body = (await request.json()) as Record<string, unknown>
      calls.push({ path, body })
      if (path === "/api/computer-approvals") {
        return Response.json({
          requestId: "car_RRRRRRRRRRRRRRRRRRRRRRRR",
          deviceSecret: "S".repeat(43),
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        })
      }
      if (path === "/api/computer-approvals/share") return Response.json({ ok: true })
      if (path === "/api/computer-approvals/register") {
        // The first poll finds the share not settled yet, as Hightea answers while the approval commits.
        if (++registers === 1) return Response.json({ error: { code: "HOST_REGISTRATION_UNSETTLED" } }, { status: 503 })
        return Response.json({ ...registered, state: "registered" })
      }
      return new Response("not found", { status: 404 })
    },
    websocket: {
      open(ws) {
        const { workspaceId } = ws.data
        const list = [...(sockets.get(workspaceId) ?? []), ws]
        sockets.set(workspaceId, list)
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: `initialize:${String(list.length)}`,
            method: "initialize",
            params: {
              protocolVersions: ["1.1.0"],
              _meta: {
                "x-hh/computer-installation": {
                  challenge: `conn-${workspaceId}-${String(list.length)}`,
                  workspaceId,
                  hostId: hosts[workspaceId],
                },
              },
            },
          }),
        )
      },
      message(ws, message) {
        if (String(message) === HOST_PING) return void ws.send(HOST_PONG)
        const { workspaceId } = ws.data
        frames.set(workspaceId, [...(frames.get(workspaceId) ?? []), JSON.parse(String(message)) as Frame])
      },
    },
  })
  cleanups.push(() => void server.stop(true))
  const origin = `http://127.0.0.1:${String(server.port)}`
  const framesOf = (workspaceId: string) => frames.get(workspaceId) ?? []
  const ask = async (workspaceId: string, method: string, params: unknown): Promise<Frame> => {
    const ws = sockets.get(workspaceId)?.at(-1)
    if (ws === undefined) throw new Error(`${workspaceId} has no socket`)
    const id = `${workspaceId}-ask:${String(++asked)}`
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    await until(() => framesOf(workspaceId).some((frame) => frame.id === id), `${workspaceId}'s answer to ${method}`)
    return framesOf(workspaceId).find((frame) => frame.id === id)!
  }
  return { origin, sockets, framesOf, authorizations, calls, ask }
}

const APPROVAL_REF = `csa_${"A".repeat(32)}`
const pairOp = (input: Record<string, unknown>) => ({ channel: "x-hh-pairing://", operationId: "pair", input })

describe("#44572 S3: pairing a second team from the first team's link", () => {
  it("T5: a pair op on team A's link pairs team B through the approvals routes, writes teams/B and dials B at once, no restart", async () => {
    const root = freshRoot()
    const hightea = fakeHighteaOrigin(
      { ws_team_a: "host_a", ws_team_b: "host_b" },
      { workspaceId: "ws_team_b", workspaceSlug: "team-b", hostId: "host_b" },
    )
    joinFolder(root, { workspaceId: "ws_team_a", hostId: "host_a", origin: hightea.origin } as Gateway, {
      slug: "team-a",
      home: true,
      seats: [{ seat: "@dev/7", memberId: "mem_a7" }],
    })
    // No rescan inside this test: only the pairing's onRegistered can start B.
    const host = startHost(root, { rescanMs: 60_000, pairing: { sleep: async () => {} } })
    await until(() => hightea.framesOf("ws_team_a").some((frame) => frame.id === "initialize:1"), "A up")
    const initialize = hightea.framesOf("ws_team_a").find((frame) => frame.id === "initialize:1")
    expect((initialize?.result as { _meta: { capabilities: string[] } })._meta.capabilities).toContain(
      COMPUTER_PAIRING_CAPABILITY,
    )
    const signer = host.plugin.installation()
    const input = {
      approvalRef: APPROVAL_REF,
      accountId: "acct_owner",
      computerId: signer.keyId,
      workspaceId: "ws_team_b",
      workspaceSlug: "team-b",
    }
    const answer = await hightea.ask("ws_team_a", "x-ahpd/invokeOperation", pairOp(input))
    // gateway.ts #relayWorkspacePairing reads exactly {status: "accepted"}.
    expect(answer).toMatchObject({ result: { status: "accepted" } })
    await until(() => host.upCount("ws_team_b") === 1, "B linked without a restart", 5_000)
    expect(host.plugin.teams()).toEqual(["ws_team_a", "ws_team_b"])
    // The share was signed over Hightea's exact tuple by the one installation key.
    const share = hightea.calls.find((call) => call.path === "/api/computer-approvals/share")!.body
    expect(share).not.toHaveProperty("workspaceSlug")
    const bytes = computerShareProofBytes({
      accountId: "acct_owner",
      computerId: signer.keyId,
      workspaceId: "ws_team_b",
      approvalRef: APPROVAL_REF,
      requestId: "car_RRRRRRRRRRRRRRRRRRRRRRRR",
      credentialDigest: String(share.credentialDigest),
    })
    const key = ensureInstallationKey({ dir: root })
    expect(verify(null, bytes, createPublicKey(key), Buffer.from(String(share.signature), "base64url"))).toBe(true)
    // B's folder: its own secret (the credential the register presented), a non-home record, no pending pair left.
    const b = teamPaths(root, "ws_team_b")
    const registerBody = hightea.calls.filter((call) => call.path === "/api/computer-approvals/register").at(-1)!.body
    const credential = (registerBody.registration as { credentialSecret: string }).credentialSecret
    expect(credential).toBe(`Bearer ${readHostSecret(b)}`)
    expect((registerBody.registration as { name?: string }).name).toBe(tribeHostName()?.name ?? "This host")
    expect(`sha256:${createHash("sha256").update(readHostSecret(b)).digest("hex")}`).toBe(share.credentialDigest)
    expect(readJoinRecord(b)).toMatchObject({ workspaceId: "ws_team_b", hostId: "host_b", slug: "team-b", home: false })
    expect(existsSync(joinPath(b.dir, "pairing.json"))).toBe(false)
    expect(existsSync(joinPath(b.dir, "installation-key"))).toBe(false)
    expect(statSync(b.secret).mode & 0o777).toBe(0o600)
    expect(hightea.authorizations.get("ws_team_b")).toEqual([credential])
    // B proves with the same key and asserts no origin (A is home); A's link never moved.
    await until(
      () => hightea.framesOf("ws_team_b").some((frame) => frame.id === "initialize:1"),
      "B's initialize answer",
    )
    const proofB = hightea.framesOf("ws_team_b").find((frame) => frame.id === "initialize:1")
    const installation = (proofB?.result as { _meta: Record<string, Proof> })._meta["x-hh/computer-installation"]!
    expect(installation.publicKey).toBe(signer.publicKey)
    expect(installation.originWorkspaceId).toBeUndefined()
    expect(hightea.sockets.get("ws_team_a")).toHaveLength(1)
    // No line names the device secret or the bearer.
    for (const line of host.logs) {
      expect(line).not.toContain("S".repeat(43))
      expect(line).not.toContain(readHostSecret(b))
    }
  })

  it("condition 7 end to end: a pair naming another computer, the receiving team, or a joined team is refused by name; nothing is asked or written", async () => {
    const { root, a, b, host } = await twoTeams()
    const signer = host.plugin.installation()
    const base = {
      approvalRef: APPROVAL_REF,
      accountId: "acct_owner",
      computerId: signer.keyId,
      workspaceSlug: "team-c",
    }
    const foreign = await a.ask(
      "x-ahpd/invokeOperation",
      pairOp({ ...base, computerId: `${"B".repeat(42)}A`, workspaceId: "ws_team_c" }),
    )
    expect(foreign.error).toMatchObject({ code: -32000, message: "COMPUTER_PAIRING_SCOPE_MISMATCH" })
    const own = await a.ask("x-ahpd/invokeOperation", pairOp({ ...base, workspaceId: a.workspaceId }))
    expect(own.error).toMatchObject({ code: -32000, message: "COMPUTER_PAIRING_OWN_WORKSPACE" })
    const joined = await a.ask("x-ahpd/invokeOperation", pairOp({ ...base, workspaceId: b.workspaceId }))
    expect(joined.error).toMatchObject({ code: -32000, message: "COMPUTER_PAIRING_OWN_WORKSPACE" })
    expect(existsSync(teamPaths(root, "ws_team_c").dir)).toBe(false)
    expect(readdirSync(joinPath(root, "teams")).sort()).toEqual([a.workspaceId, b.workspaceId])
  })
})

describe("#44572 condition 4: a share naming a local agent alias", () => {
  const share = (memberId: string, local: string) => ({
    channel: "x-hh-pairing://",
    operationId: "agent-share",
    input: { action: "bind", memberId, localAgentId: local },
  })

  it("binds only on an exact recomputation of localAgentId(key, memberId) over this team's seats", async () => {
    const { root, a, host } = await twoTeams()
    const key = ensureInstallationKey({ dir: root })
    const answer = await a.ask("x-ahpd/invokeOperation", share("mem_share", localAgentId(key, "mem_a7")))
    expect(answer).toMatchObject({ result: { status: "accepted" } })
    // The alias named seat @dev/7 (mem_a7's seat in A's seat file). The binding takes the seat from the seat file's
    // member, so A's proof set moves and MED4 redials; this fake Gateway's next initialize carries no bindings, so the
    // store is read from the log line the bind wrote, not from the file after the redial.
    expect(host.logs).toContain("ahp-host: Hightea bound member mem_share to seat @dev/7")
    await until(() => a.opened.length === 2, "A redials for the moved alias set")
  })

  it("refuses LOCAL_AGENT_UNKNOWN for another team's member's alias, a near miss, or an alias no seat has; binds nothing", async () => {
    const { root, a, b, host } = await twoTeams()
    const key = ensureInstallationKey({ dir: root })
    const exact = localAgentId(key, "mem_a7")
    const nearMiss = `${exact.slice(0, -1)}${exact.endsWith("A") ? "B" : "A"}`
    for (const local of [localAgentId(key, "mem_b7"), nearMiss, localAgentId(key, "mem_nobody"), exact.toLowerCase()]) {
      const answer = await a.ask("x-ahpd/invokeOperation", share("mem_x", local))
      expect(answer.result, local).toBeUndefined()
      expect(answer.error, local).toMatchObject({ code: -32000, message: "LOCAL_AGENT_UNKNOWN" })
    }
    // B's own member's alias binds on B, never on A: aliases resolve only within the receiving team.
    expect(await b.ask("x-ahpd/invokeOperation", share("mem_y", localAgentId(key, "mem_b7")))).toMatchObject({
      result: { status: "accepted" },
    })
    const held = (dir: string) =>
      existsSync(bindingsPath(dir))
        ? (JSON.parse(readFileSync(bindingsPath(dir), "utf8")) as { bindings: unknown[] }).bindings
        : []
    expect(held(teamPaths(root, a.workspaceId).dir)).toEqual([])
    expect(host.logs.filter((line) => line.includes("Hightea bound member"))).toEqual([
      "ahp-host: Hightea bound member mem_y to seat @dev/7",
    ])
  })
})
