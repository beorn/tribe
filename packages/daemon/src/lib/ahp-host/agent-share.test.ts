/**
 * @failure #40107: a host agent shared from Hightea never wakes (the bind is refused or forgotten), a stale or seat-file member routes to a seat Hightea moved, an unbound seat breaks the agents read, or a bind is lost on a restart.
 * @level l2
 * @consumer the ahp-host plugin wired by daemon-run.ts (seat-lane.ts, bindings.ts) and Hightea's Gateway agent share (gateway.ts prepareComputerAgent, removeComputerAgent, initialize agentBindings).
 * @testonly none
 *
 * #40107 agent share: an owner lists a Tribe seat in "Your agents" (a native row, no member), shares it into a team,
 * and Hightea tells this host the member it made: `x-ahpd/invokeOperation` agent-share bind/unbind, and the whole
 * active set in every initialize's `_meta["x-hh/computer-installation"].agentBindings`. Hightea is the authority: its
 * bindings replace the store, win over a seat file's memberId (said once, SEAT_MEMBER_CONFLICT), and persist in
 * `<stateDir>/bindings.json` across a restart. A createSession for a member no seat holds is refused AGENT_NOT_MAPPED.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join as joinPath } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { TribeClientApi } from "../plugin-api.ts"
import { bindingsPath } from "./bindings.ts"
import { HOST_PING, HOST_PONG } from "./frames.ts"
import { createAhpHostPlugin } from "./index.ts"
import { seatLane } from "./seat-lane.ts"
import { SEAT_FILE_NAME } from "./seats.ts"
import { ensureHostSecret, teamPaths, writeJoinRecord } from "tribe-wire/lib/ahp-host-join"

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

type Frame = { id?: string; result?: unknown; error?: { code?: number; message?: string; data?: unknown } }
type Listed = {
  rows: { id: string; name: string; revision: number; state: string; operations: string[] }[]
  configuredAgents: { kind: string; entries: { memberId: string; nativeAgentId: string }[] }
}

const WORKSPACE = "ws_share"
const HOST = "host_share"

/**
 * A joined Tribe host with the seat lane, linked to an in-process fake Gateway (never staging). `challenge` is what the
 * Gateway's initialize carries in `_meta["x-hh/computer-installation"]` beside the challenge itself: absent, the
 * initialize carries no challenge at all (a Gateway without computer approvals).
 */
async function sharedHost(seats: readonly Record<string, string>[], options: { root?: string } = {}) {
  const root = options.root ?? mkdtempSync(joinPath(tmpdir(), "ahp-agent-share-"))
  if (options.root === undefined) cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  // #44572: the team's own folder, teams/<workspaceId>/, under the host root.
  const paths = teamPaths(joinPath(root, "ahp-host"), WORKSPACE)
  ensureHostSecret(paths)
  writeFileSync(joinPath(paths.dir, SEAT_FILE_NAME), JSON.stringify({ v: 1, workspaceId: WORKSPACE, seats }))
  const frames: Frame[] = []
  let socket: Bun.ServerWebSocket<unknown> | undefined
  let installation: Record<string, unknown> | undefined = { agentBindings: undefined }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open(ws) {
        socket = ws
        const meta =
          installation === undefined
            ? {}
            : {
                "x-hh/computer-installation": {
                  challenge: "connection-1",
                  workspaceId: WORKSPACE,
                  hostId: HOST,
                  ...Object.fromEntries(Object.entries(installation).filter(([, value]) => value !== undefined)),
                },
              }
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "initialize:1",
            method: "initialize",
            params: { protocolVersions: ["1.1.0"], _meta: meta },
          }),
        )
      },
      message(ws, message) {
        if (String(message) === HOST_PING) return void ws.send(HOST_PONG)
        frames.push(JSON.parse(String(message)) as Frame)
      },
    },
  })
  cleanups.push(() => void server.stop(true))
  writeJoinRecord(paths, {
    origin: `http://127.0.0.1:${String(server.port)}`,
    workspaceId: WORKSPACE,
    hostId: HOST,
    state: "registered",
    home: true,
  })
  const logs: string[] = []
  const log = { info: (line: string) => logs.push(line), error: (line: string) => logs.push(line) }
  const lane = seatLane({ dir: paths.dir, log, pollMs: 20 })
  const api = {
    getActiveSessions: () => [
      { name: "@dev/4", pid: 1, role: "member" },
      { name: "@dev/7", pid: 2, role: "member" },
      { name: "@dev/99", pid: 3, role: "member" },
    ],
  } satisfies Partial<TribeClientApi> as TribeClientApi
  const changes: boolean[] = []
  const alerts: Array<{ condition?: string; state: string; owner?: string; summary?: string }> = []
  let dispose: ReturnType<ReturnType<typeof createAhpHostPlugin>["start"]> | undefined
  let asked = 0
  const start = async () => {
    frames.length = 0
    const ups = changes.filter(Boolean).length
    const plugin = createAhpHostPlugin({
      dir: joinPath(root, "ahp-host"),
      writeAlert: (line) => void alerts.push(JSON.parse(line) as (typeof alerts)[number]),
      lane: () => lane,
      onLinkChange: (up) => changes.push(up),
      link: { log, jitter: () => 0.5 },
    })
    dispose = plugin.start(api)
    await until(() => changes.filter(Boolean).length > ups, "link up")
  }
  const stop = () => {
    dispose?.()
    dispose = undefined
    lane.current()?.close()
  }
  cleanups.push(stop)
  const ask = async (method: string, params: unknown): Promise<Frame> => {
    const id = `ask:${String(++asked)}`
    socket!.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    await until(() => frames.some((frame) => frame.id === id), `the answer to ${method} ${id}`)
    return frames.find((frame) => frame.id === id)!
  }
  const share = (action: "bind" | "unbind", nativeAgentId: string, memberId: string) =>
    ask("x-ahpd/invokeOperation", {
      channel: "x-hh-pairing://",
      operationId: "agent-share",
      input: { action, nativeAgentId, memberId },
    })
  let sessions = 0
  const createSession = (memberId: string) =>
    ask("createSession", {
      channel: `ahp-session:/s${String(++sessions)}`,
      _meta: { agentMemberId: memberId, turnId: `turn-${String(sessions)}` },
    })
  const list = async () => (await ask("x-hh/agents/list", {})).result as Listed
  /** The installation proof the last initialize answer carried. */
  const proof = async () => {
    await until(() => frames.some((frame) => frame.id === "initialize:1"), "the initialize answer")
    const answer = frames.filter((frame) => frame.id === "initialize:1").at(-1)!
    return (answer.result as { _meta: Record<string, unknown> })._meta["x-hh/computer-installation"] as {
      agentAliases?: { memberId: string; localAgentId: string }[]
      originWorkspaceId?: string
    }
  }
  return {
    proof,
    paths,
    root,
    frames,
    logs,
    alerts,
    ask,
    share,
    createSession,
    list,
    start,
    stop,
    /** What the next initialize's installation meta carries beside its challenge; undefined sends no challenge. */
    setInstallation: (next: Record<string, unknown> | undefined) => (installation = next),
  }
}

/** A refusal as the Gateway's hostRequestOutcome reads it: `refused` with the code as its message. */
const refusedWith = (frame: Frame) => (frame.error === undefined ? undefined : frame.error.message)

it("a bind from the Gateway maps the member: createSession, before refused AGENT_NOT_MAPPED, then opens the session", async () => {
  const host = await sharedHost([{ seat: "@dev/7", name: "Seven" }])
  await host.start()
  expect(refusedWith(await host.createSession("mem_new"))).toBe("AGENT_NOT_MAPPED")
  const bound = await host.share("bind", "@dev/7", "mem_new")
  expect(bound.error).toBeUndefined()
  expect(bound.result).toEqual({ status: "accepted" })
  const created = await host.createSession("mem_new")
  expect(created.error).toBeUndefined()
  const listed = await host.list()
  expect(listed.configuredAgents.entries).toEqual([{ memberId: "mem_new", nativeAgentId: "@dev/7" }])
  // A repeated bind (the Gateway's idempotent re-ask) is accepted again.
  expect((await host.share("bind", "@dev/7", "mem_new")).result).toEqual({ status: "accepted" })
})

it("an unbind from the Gateway unmaps the member: the next createSession is refused, never routed to another seat", async () => {
  const host = await sharedHost([{ seat: "@dev/7" }, { seat: "@dev/4", memberId: "mem_dev4" }])
  await host.start()
  expect((await host.share("bind", "@dev/7", "mem_new")).result).toEqual({ status: "accepted" })
  expect((await host.share("unbind", "@dev/7", "mem_new")).result).toEqual({ status: "accepted" })
  expect(refusedWith(await host.createSession("mem_new"))).toBe("AGENT_NOT_MAPPED")
  expect((await host.list()).configuredAgents.entries).toEqual([{ memberId: "mem_dev4", nativeAgentId: "@dev/4" }])
})

it("initialize's agentBindings replace the stored set whole: a stale binding stops routing", async () => {
  const host = await sharedHost([{ seat: "@dev/7" }])
  writeFileSync(
    bindingsPath(host.paths.dir),
    JSON.stringify({ v: 1, bindings: [{ memberId: "mem_old", nativeAgentId: "@dev/7" }] }),
  )
  host.setInstallation({ agentBindings: [{ memberId: "mem_now", nativeAgentId: "@dev/7" }] })
  await host.start()
  expect(refusedWith(await host.createSession("mem_old"))).toBe("AGENT_NOT_MAPPED")
  expect((await host.createSession("mem_now")).error).toBeUndefined()
  expect(JSON.parse(readFileSync(bindingsPath(host.paths.dir), "utf8"))).toEqual({
    v: 1,
    bindings: [{ memberId: "mem_now", nativeAgentId: "@dev/7" }],
  })
})

it("initialize drops a binding to an absent seat, says it once, and a seat added later does not inherit it", async () => {
  const host = await sharedHost([{ seat: "@dev/7" }])
  host.setInstallation({
    agentBindings: [
      { memberId: "mem_7", nativeAgentId: "@dev/7" },
      { memberId: "mem_gone", nativeAgentId: "@dev/8" },
    ],
  })
  await host.start()
  const dropped = host.logs.filter((line) => line.includes("mem_gone"))
  expect(dropped).toHaveLength(1)
  expect(dropped[0]).toContain("mem_gone→@dev/8")
  expect(JSON.parse(readFileSync(bindingsPath(host.paths.dir), "utf8"))).toEqual({
    v: 1,
    bindings: [{ memberId: "mem_7", nativeAgentId: "@dev/7" }],
  })
  writeFileSync(
    joinPath(host.paths.dir, SEAT_FILE_NAME),
    JSON.stringify({ v: 1, workspaceId: WORKSPACE, seats: [{ seat: "@dev/7" }, { seat: "@dev/8" }] }),
  )
  const deadline = Date.now() + 3_000
  while (!(await host.list()).rows.some((row) => row.id === "@dev/8")) {
    if (Date.now() > deadline) throw new Error("the seat file re-read never listed @dev/8")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  expect(refusedWith(await host.createSession("mem_gone"))).toBe("AGENT_NOT_MAPPED")
  expect((await host.createSession("mem_7")).error).toBeUndefined()
})

it("#45350: initialize keeps a binding to a live session the seat file does not list; it reads, it never routes", async () => {
  const host = await sharedHost([{ seat: "@cpo/hightea", memberId: "mem_cpo" }])
  host.setInstallation({
    agentBindings: [
      { memberId: "mem_cpo", nativeAgentId: "@cpo/hightea" },
      { memberId: "mem_dev7", nativeAgentId: "@dev/7" },
      { memberId: "mem_gone", nativeAgentId: "@dev/8" },
    ],
  })
  await host.start()
  expect(JSON.parse(readFileSync(bindingsPath(host.paths.dir), "utf8"))).toEqual({
    v: 1,
    bindings: [
      { memberId: "mem_cpo", nativeAgentId: "@cpo/hightea" },
      { memberId: "mem_dev7", nativeAgentId: "@dev/7" },
    ],
  })
  const keptLine = host.logs.find((line) => line.includes("kept 1 binding(s) for live sessions"))
  expect(keptLine).toContain("mem_dev7→@dev/7")
  expect(host.logs.some((line) => line.includes("dropped") && line.includes("mem_gone→@dev/8"))).toBe(true)
  // Retention is a read path only: the unlisted session is no seat, so its member routes nowhere.
  expect(refusedWith(await host.createSession("mem_dev7"))).toBe("AGENT_NOT_MAPPED")
  expect((await host.createSession("mem_cpo")).error).toBeUndefined()
})

it("an initialize challenge with no agentBindings is the empty set: every stored binding is dropped", async () => {
  const host = await sharedHost([{ seat: "@dev/7" }])
  writeFileSync(
    bindingsPath(host.paths.dir),
    JSON.stringify({ v: 1, bindings: [{ memberId: "mem_old", nativeAgentId: "@dev/7" }] }),
  )
  await host.start()
  expect(refusedWith(await host.createSession("mem_old"))).toBe("AGENT_NOT_MAPPED")
})

it("a binding wins over the seat file's memberId, said once as SEAT_MEMBER_CONFLICT naming both", async () => {
  const host = await sharedHost([{ seat: "@dev/4", memberId: "mem_file" }])
  host.setInstallation({ agentBindings: [{ memberId: "mem_bound", nativeAgentId: "@dev/4" }] })
  await host.start()
  expect((await host.createSession("mem_bound")).error).toBeUndefined()
  expect(refusedWith(await host.createSession("mem_file"))).toBe("AGENT_NOT_MAPPED")
  await host.list()
  await host.list()
  const conflicts = host.logs.filter((line) => line.includes("SEAT_MEMBER_CONFLICT"))
  expect(conflicts).toHaveLength(1)
  expect(conflicts[0]).toContain("@dev/4")
  expect(conflicts[0]).toContain("mem_file")
  expect(conflicts[0]).toContain("mem_bound")
  expect((await host.list()).configuredAgents.entries).toEqual([{ memberId: "mem_bound", nativeAgentId: "@dev/4" }])
})

it("an unbound seat is a native row with its display name and no configuredAgents entry; a seat-file member still is one", async () => {
  const host = await sharedHost([
    { seat: "@dev/7", name: "Seven" },
    { seat: "@dev/4", memberId: "mem_dev4" },
  ])
  await host.start()
  const listed = await host.list()
  expect(listed.rows).toEqual([
    { id: "@dev/4", name: "@dev/4", revision: 0, state: "ready", operations: [] },
    { id: "@dev/7", name: "Seven", revision: 0, state: "ready", operations: [] },
  ])
  expect(listed.configuredAgents).toEqual({
    kind: "ok",
    entries: [{ memberId: "mem_dev4", nativeAgentId: "@dev/4" }],
  })
  // The seat-file member Hightea sent no binding for keeps waking (staging's @dev/4).
  expect((await host.createSession("mem_dev4")).error).toBeUndefined()
})

// pmr-1211-J LOW 2: the answer for an unlisted name never says whether it is a live Tribe session (the Gateway could
// enumerate @chief, @cto, ...); that detail stays in this host's log.
it("agent-share refuses by Hightea's own codes: unknown native (live session or not, alike), and conflict", async () => {
  const host = await sharedHost([{ seat: "@dev/7" }, { seat: "@dev/4" }])
  await host.start()
  const unknown = await host.share("bind", "@dev/nobody", "mem_x")
  expect(unknown.result).toBeUndefined()
  expect(unknown.error).toMatchObject({ code: -32000, message: "LOCAL_AGENT_UNKNOWN" })
  const live = await host.share("bind", "@dev/99", "mem_x")
  expect(
    JSON.stringify(live.error).replaceAll("@dev/99", "@dev/nobody"),
    "a live but unlisted session reads exactly as an unknown name",
  ).toBe(JSON.stringify(unknown.error))
  expect(JSON.stringify(live)).not.toContain("Tribe session")
  expect(host.logs.filter((line) => line.includes("AGENT_SHARE_NOT_LISTED"))).toEqual([
    "ahp-host: AGENT_SHARE_NOT_LISTED: Hightea asked to bind member mem_x to @dev/99, a Tribe session here that the seat file does not list for this team; answered LOCAL_AGENT_UNKNOWN",
  ])
  expect((await host.share("bind", "@dev/7", "mem_a")).result).toEqual({ status: "accepted" })
  expect(refusedWith(await host.share("bind", "@dev/7", "mem_b")), "seat bound to another member").toBe(
    "AGENT_SHARE_CONFLICT",
  )
  expect(refusedWith(await host.share("bind", "@dev/4", "mem_a")), "member bound to another seat").toBe(
    "AGENT_SHARE_CONFLICT",
  )
  expect(
    refusedWith(
      await host.ask("x-ahpd/invokeOperation", { channel: "x-hh-pairing://", operationId: "unpair", input: {} }),
    ),
  ).toBe("OPERATION_NOT_ALLOWLISTED")
})

// pmr-1211-J LOW 1: a daemon that started with the seat file missing or invalid filtered every binding against no seats
// and persisted [], so each shared seat read AGENT_NOT_MAPPED until the next reconnect.
it("an initialize while the seat file cannot be read keeps its bindings whole, and filters them on the next good read", async () => {
  const host = await sharedHost([{ seat: "@dev/7" }])
  const seatFile = joinPath(host.paths.dir, SEAT_FILE_NAME)
  writeFileSync(seatFile, "{ not json")
  host.setInstallation({
    agentBindings: [
      { memberId: "mem_7", nativeAgentId: "@dev/7" },
      { memberId: "mem_gone", nativeAgentId: "@dev/gone" },
    ],
  })
  await host.start()
  const stored = () =>
    (JSON.parse(readFileSync(bindingsPath(host.paths.dir), "utf8")) as { bindings: { memberId: string }[] }).bindings
      .map((binding) => binding.memberId)
      .sort()
  expect(stored()).toEqual(["mem_7", "mem_gone"])
  writeFileSync(seatFile, JSON.stringify({ v: 1, workspaceId: WORKSPACE, seats: [{ seat: "@dev/7" }] }))
  await until(() => stored().length === 1, "the bindings filtered on the good read")
  expect(stored()).toEqual(["mem_7"])
  expect((await host.createSession("mem_7")).error).toBeUndefined()
  expect(host.logs.some((line) => line.includes("mem_gone→@dev/gone"))).toBe(true)
})

it("a bind persists in <stateDir>/bindings.json (0600) and maps again after a plugin restart", async () => {
  const host = await sharedHost([{ seat: "@dev/7" }])
  await host.start()
  expect((await host.share("bind", "@dev/7", "mem_kept")).result).toEqual({ status: "accepted" })
  const path = bindingsPath(host.paths.dir)
  expect(path).toBe(joinPath(host.paths.dir, "bindings.json"))
  expect(statSync(path).mode & 0o777).toBe(0o600)
  host.stop()
  // The next connection carries no installation challenge, so nothing replaces the stored set: it is read back.
  host.setInstallation(undefined)
  await host.start()
  expect((await host.createSession("mem_kept")).error).toBeUndefined()
})

it("#40107: the proof aliases each seat-file member it serves and names its home team; never a shared member or a seat with no member", async () => {
  const host = await sharedHost([
    { seat: "@dev/4", memberId: "mem_dev4" },
    { seat: "@dev/5", memberId: "mem_dev5" },
    { seat: "@dev/7", memberId: "mem_file7" },
    { seat: "@dev/9" },
  ])
  // Hightea shares @dev/7 as mem_bound: the binding wins over the seat file's mem_file7, so that seat's member is a
  // share (proved by the Gateway's share row) and gets no alias. An alias beside a native share makes Hightea's reader
  // see a binding whose localAgentId its share does not carry (computer-agent-access.ts binding-disagrees).
  host.setInstallation({ agentBindings: [{ memberId: "mem_bound", nativeAgentId: "@dev/7" }] })
  await host.start()
  const proof = await host.proof()
  expect(proof.originWorkspaceId).toBe(WORKSPACE)
  expect(proof.agentAliases?.map((alias) => alias.memberId)).toEqual(["mem_dev4", "mem_dev5"])
  // The configured set is the same effective one: the seat-file members and the share.
  expect((await host.list()).configuredAgents.entries.map((entry) => entry.memberId).sort()).toEqual([
    "mem_bound",
    "mem_dev4",
    "mem_dev5",
  ])
})

it("#40107: a mid-connection bind needs no new proof (Hightea proves a share by its own row), and the link stays up", async () => {
  const host = await sharedHost([{ seat: "@dev/4", memberId: "mem_dev4" }, { seat: "@dev/7" }])
  await host.start()
  expect((await host.proof()).agentAliases?.map((alias) => alias.memberId)).toEqual(["mem_dev4"])
  expect((await host.share("bind", "@dev/7", "mem_new")).result).toEqual({ status: "accepted" })
  await host.list()
  expect(host.frames.filter((frame) => frame.id === "initialize:1")).toHaveLength(1)
  expect(host.logs.some((line) => line.includes("AHP_ALIASES_STALE"))).toBe(false)
})

const initializes = (host: { frames: readonly Frame[] }) => host.frames.filter((frame) => frame.id === "initialize:1")

// pmr-1211-J MED 4: a stale alias set left the computer AGENT_IDENTITY_UNREAD until someone restarted the daemon.
it("#40107: an unbind that hands a seat back its seat-file member redials once, and the next proof aliases it", async () => {
  const host = await sharedHost([{ seat: "@dev/7", memberId: "mem_file7" }])
  host.setInstallation({ agentBindings: [{ memberId: "mem_bound", nativeAgentId: "@dev/7" }] })
  await host.start()
  expect((await host.proof()).agentAliases).toEqual([])
  // The Gateway's next initialize re-sends the active set, which no longer holds the share.
  host.setInstallation({ agentBindings: [] })
  expect((await host.share("unbind", "@dev/7", "mem_bound")).result).toEqual({ status: "accepted" })
  await until(() => initializes(host).length === 2, "the redial's initialize answer")
  expect((await host.proof()).agentAliases?.map((alias) => alias.memberId)).toEqual(["mem_file7"])
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(initializes(host), "one redial per change of the alias set").toHaveLength(2)
  const stale = host.logs.filter((line) => line.includes("AHP_ALIASES_STALE"))
  expect(stale).toHaveLength(1)
  expect(stale[0]).toContain("mem_file7")
  expect(host.alerts.filter((alert) => alert.condition === "AHP_ALIASES_STALE" && alert.state === "firing")).toEqual([])
})

it("#40107: a redial that does not cure the stale aliases raises AHP_ALIASES_STALE on the alert emitter and redials no more", async () => {
  const host = await sharedHost([{ seat: "@dev/7", memberId: "mem_file7" }])
  host.setInstallation({ agentBindings: [{ memberId: "mem_bound", nativeAgentId: "@dev/7" }] })
  await host.start()
  // The redial's initialize asks no proof, so Hightea still holds the old set.
  host.setInstallation(undefined)
  expect((await host.share("unbind", "@dev/7", "mem_bound")).result).toEqual({ status: "accepted" })
  await until(
    () => host.alerts.some((alert) => alert.condition === "AHP_ALIASES_STALE" && alert.state === "firing"),
    "the stale-alias alert",
  )
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(initializes(host)).toHaveLength(2)
  // The first link up clears any stale-alias alarm a previous run left (an edge from absent to resolved).
  const raised = host.alerts.filter((alert) => alert.condition === "AHP_ALIASES_STALE" && alert.state === "firing")
  expect(raised).toHaveLength(1)
  expect(raised[0]).toMatchObject({ state: "firing", owner: "@chief" })
  expect(raised[0]!.summary).toContain("mem_file7")
})

// @cto dcca4452: the redial latch held a failed set B after the seats went back to the proven set A, so a new move to
// B got no fresh redial. Back on A ends the mismatch; the next move to B redials once again.
it("#40107: after a failed redial for B and a return to the proven A, a new move to B redials once more", async () => {
  const host = await sharedHost([{ seat: "@dev/7", memberId: "mem_file7" }])
  host.setInstallation({ agentBindings: [{ memberId: "mem_bound", nativeAgentId: "@dev/7" }] })
  await host.start()
  // Redials ask no proof, so Hightea keeps the proven set A (no aliases) throughout.
  host.setInstallation(undefined)
  const firing = () =>
    host.alerts.filter((alert) => alert.condition === "AHP_ALIASES_STALE" && alert.state === "firing").length
  expect((await host.share("unbind", "@dev/7", "mem_bound")).result).toEqual({ status: "accepted" })
  await until(() => firing() === 1, "the first stale-alias alert, for B")
  await until(() => initializes(host).length >= 2, "the first redial answer at the Gateway")
  expect(initializes(host)).toHaveLength(2)
  // Back to A: the bound member serves the seat again, so the seats match the proof.
  const beforeBind = host.alerts.length
  expect((await host.share("bind", "@dev/7", "mem_bound")).result).toEqual({ status: "accepted" })
  await until(
    () =>
      host.alerts
        .slice(beforeBind)
        .some((alert) => alert.condition === "AHP_ALIASES_STALE" && alert.state === "resolved"),
    "the stale-alias alert resolved on A",
  )
  // B again: a fresh mismatch, so one fresh redial.
  expect((await host.share("unbind", "@dev/7", "mem_bound")).result).toEqual({ status: "accepted" })
  await until(() => initializes(host).length === 3, "the fresh redial for B")
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(initializes(host), "one redial per continuous mismatch").toHaveLength(3)
})
