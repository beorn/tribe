/**
 * @failure #44360 S2: the seat's `hightea.turn.end` call. A wrong seat ends another seat's turn; the delivery token
 *          leaks into the tool result, a Tribe row or a log line; the wake ball outlives its turn or settles through a
 *          plain Tribe reply that posts nothing to Hightea.
 * @level l2
 * @consumer the seat's Tribe MCP connection (handlers.ts tribe.hightea.turn.end), the ahp-host session host, and the
 *           ball tracker (pending_request, ball.settled facts, the seat's attention projection).
 * @testonly none: real SQLite statements, real handleToolCall and sendMessage, the real session host and waker; only
 *           the Gateway (frames driven by hand) and Hightea's door (a recording poster) are fakes.
 */
import type { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ensureHostSecret, writeJoinRecord, ahpHostPaths } from "tribe-wire/lib/ahp-host-join"

import { createTribeContext, type TribeContext } from "../context.ts"
import { createStatements, openDatabase, type TribeStatements } from "../database.ts"
import { handleToolCall, readAttentionProjection, TRIBE_COORD_METHODS, type HandlerOpts } from "../handlers.ts"
import { createHostRequests } from "../host-requests.ts"
import type { TribeClientApi } from "../plugin-api.ts"
import { registerSession } from "../session.ts"
import type { AhpSeat, HostContext, ReplyPost, SeatRoster, SeatWaker } from "./contract.ts"
import { createAhpHostPlugin } from "./index.ts"
import type { LinkSocket } from "./link.ts"
import { mcpDoorUrl } from "./reply-poster.ts"
import {
  ballSettleText,
  createSessionHost,
  type SessionHost,
  TRIBE_TOOLS_CUSTOMIZATION_ID,
  tribeSeatWaker,
  WAKE_SENDER,
  WAKE_TOPIC,
} from "./sessions.ts"
import { createHostTables } from "./tables.ts"
import { activeTurnEnder, publishTurnEnder } from "./turn-end.ts"

const TOKEN = "tok-SECRET-44360-ZZZZYYYYXXXXWWWW"
const SESSION = "ahp-session:/7d1c2f8e-0000-4000-8000-0000000000aa"
const THREAD = "hightea://thread/room-1/msg-1"
const DOOR = mcpDoorUrl("https://hightea.example", "hf-44360")
const SEAT: AhpSeat = { seat: "@dev/30", memberId: "agent-seat", nativeAgentId: "tribe:@dev/30" }
const ROUTING = { deliveryId: "d1", turnId: "turn-1", agentMemberId: SEAT.memberId, threadRef: THREAD }
const NAMES = new Map([
  ["sess-dev30", "@dev/30"],
  ["sess-dev31", "@dev/31"],
])

function makeOpts(): HandlerOpts {
  const ids = [...NAMES.keys()]
  return {
    cleanup: () => undefined,
    userRenamed: false,
    setUserRenamed: () => undefined,
    getActiveSessionIds: () => new Set(ids),
    hasActiveTransport: (sessionId) => ids.includes(sessionId),
    isReconnectGraceProtected: () => false,
    getActiveSessionInfo: () =>
      ids.map((id) => ({
        id,
        name: NAMES.get(id) ?? id,
        pid: process.pid,
        cwd: "/repo",
        role: "member",
        claudeSessionId: null,
        registeredAt: Date.now(),
        launchId: null,
        launchParentPid: null,
        transportPids: [process.pid],
        pushTransportPids: [],
      })),
  }
}

const json = (result: unknown): Record<string, unknown> =>
  JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}") as Record<string, unknown>

/** The daemon's WARN lines for a refused turn end, captured instead of printed (the suite fails on stray output). */
function refusalWarnings(): () => string[] {
  const lines: string[] = []
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    const text = args.map(String).find((arg) => arg.startsWith("tribe.hightea.turn.end refused"))
    if (text === undefined) throw new Error(`unexpected console.warn: ${args.map(String).join(" ")}`)
    lines.push(text)
  })
  return () => lines
}

describe("hightea.turn.end: the seat ends its own Hightea turn (#44360 S2)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements
  let daemon: TribeContext
  let dev30: TribeContext
  let dev31: TribeContext
  let host: SessionHost
  let logs: string[]
  let posts: ReplyPost[]
  let sent: Array<{ method: string; params: unknown }>
  let withdraw: () => void

  const roster: SeatRoster = {
    seats: () => [SEAT],
    byMember: (memberId) => (memberId === SEAT.memberId ? SEAT : undefined),
    bySeat: (seat) => (seat === SEAT.seat ? SEAT : undefined),
    wakeOf: (_seat, up) => (up ? "awake" : "unwakable"),
    onChange: () => () => {},
  }

  function seatContext(name: string, sessionId: string, pid: number): TribeContext {
    const ctx = createTribeContext({
      db,
      stmts,
      sessionId,
      sessionRole: "member",
      initialName: name,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
    registerSession(ctx, "44360-turn-end", () => true, null, pid, "push", "/repo", null, "claude", null, null)
    db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(`sid-${sessionId}`, sessionId)
    return ctx
  }

  /** createSession → subscribe → authenticate (the known token) → the id-less turnStarted, as the Gateway drives it. */
  async function openTurn(): Promise<{ chat: string; ballId: string }> {
    const tables = createHostTables()
    host.register(tables)
    const ctx: HostContext = {
      notify: (method, params) => void sent.push({ method, params }),
      linkUp: () => true,
      meta: undefined,
    }
    await tables.handler("createSession")!({ channel: SESSION, _meta: ROUTING }, ctx)
    const snapshot = (await tables.handler("subscribe")!({ channel: SESSION }, ctx)) as {
      snapshot: { state: { defaultChat: string } }
    }
    const chat = snapshot.snapshot.state.defaultChat
    await tables.handler("authenticate")!(
      {
        target: { kind: "mcpServer", session: SESSION, customizationId: TRIBE_TOOLS_CUSTOMIZATION_ID },
        resource: DOOR,
        token: TOKEN,
      },
      ctx,
    )
    await tables.notificationHandler("dispatchAction")!(
      { channel: chat, clientSeq: 1, action: { type: "chat/turnStarted", turnId: "turn-1", _meta: ROUTING } },
      ctx,
    )
    const wake = db.prepare("SELECT id FROM messages WHERE topic = ? AND type = 'request'").get(WAKE_TOPIC) as {
      id: string
    } | null
    if (wake === null) throw new Error("no wake row was stored")
    return { chat, ballId: wake.id }
  }

  const openBalls = (ballId: string) =>
    db.prepare("SELECT recipient, sender FROM pending_request WHERE request_id = ?").all(ballId) as Array<{
      recipient: string
      sender: string
    }>

  function settledFacts(ballId: string): Array<{ settlement: string; settled_by: string }> {
    return (
      db.prepare("SELECT content FROM messages WHERE type = 'event.ball.settled' AND ref = ?").all(ballId) as Array<{
        content: string
      }>
    ).map((row) => JSON.parse(row.content) as { settlement: string; settled_by: string })
  }

  /** The token is in no Tribe row (any column), no host log line, and no Gateway frame. */
  function expectTokenNowhere(...extra: unknown[]) {
    const rows = db.prepare("SELECT * FROM messages").all()
    for (const value of [...rows, ...logs, ...sent, ...extra]) expect(JSON.stringify(value)).not.toContain(TOKEN)
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "44360-turn-end-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
    daemon = createTribeContext({
      db,
      stmts,
      sessionId: "sess-daemon",
      sessionRole: "daemon",
      initialName: "daemon",
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
    dev30 = seatContext("@dev/30", "sess-dev30", 1001)
    dev31 = seatContext("@dev/31", "sess-dev31", 1002)
    logs = []
    posts = []
    sent = []
    host = createSessionHost({
      roster,
      waker: tribeSeatWaker({ hostRequests: createHostRequests(daemon) }),
      poster: {
        async post(reply) {
          posts.push(reply)
          return { ok: true }
        },
      },
      toolsResource: DOOR,
      log: { info: (line) => logs.push(line), error: (line) => logs.push(line) },
    })
    withdraw = publishTurnEnder(host)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    withdraw()
    host.linkChanged(false)
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("the wake is a request from the host identity that opens one ball the seat owns, due at the turn deadline", async () => {
    const { ballId } = await openTurn()
    expect(openBalls(ballId)).toEqual([{ recipient: "@dev/30", sender: WAKE_SENDER }])
    const unread = readAttentionProjection(dev30, "@dev/30").unreadRows.map((row) => row.id)
    expect(unread).toContain(ballId)
  })

  it.each(["default", "by id"])("records the owner's delivered %s read without settling the wake", async (route) => {
    const { ballId } = await openTurn()
    const requests = createHostRequests(daemon)
    const read = () => requests.wasRead(ballId, SEAT.seat)
    expect(() => requests.wasRead(ballId, "@dev/31")).toThrow("no open request")
    expect(() => requests.wasRead("missing", SEAT.seat)).toThrow("no open request")
    const args = route === "default" ? {} : { ids: [ballId] }
    await handleToolCall(dev31, TRIBE_COORD_METHODS.fetch, args, makeOpts())
    await handleToolCall(dev30, TRIBE_COORD_METHODS.pending, {}, makeOpts())
    await handleToolCall(dev30, TRIBE_COORD_METHODS.fetch, { ...args, receipt: false }, makeOpts())
    expect(read()).toBe(false)
    const acknowledgements: Array<() => void> = []
    const result = await handleToolCall(dev30, TRIBE_COORD_METHODS.fetch, args, {
      ...makeOpts(),
      onDelivered: (acknowledge) => acknowledgements.push(acknowledge),
    })
    expect(JSON.stringify(json(result))).toContain(ballId)
    expect(read()).toBe(false)
    for (const acknowledge of acknowledgements) acknowledge()
    expect(read()).toBe(true)
    expect(openBalls(ballId)).toHaveLength(1)
  })

  it("the delivery's seat ends it: the reply posts under the token, turnComplete goes out, the ball settles as the seat", async () => {
    const { chat, ballId } = await openTurn()
    const result = await handleToolCall(
      dev30,
      TRIBE_COORD_METHODS.highteaTurnEnd,
      { deliveryId: "d1", outcome: "done", text: "Fixed in a3088f0b." },
      makeOpts(),
    )
    expect(json(result)).toEqual({ ended: "complete", posted: true })
    expect((result as { isError?: boolean }).isError).toBeUndefined()
    // finishTurn ran with the caller from the connection's identity, and the token from the host's memory.
    expect(posts).toEqual([
      {
        authorMemberId: SEAT.memberId,
        roomId: "room-1",
        rootMessageId: "msg-1",
        deliveryId: "d1",
        text: "Fixed in a3088f0b.",
        token: TOKEN,
      },
    ])
    expect(sent.at(-1)).toMatchObject({ params: { channel: chat, action: { type: "chat/turnComplete" } } })
    // The ball is settled, answered by the seat, and its wake row counts as read (#43321 rule a).
    expect(openBalls(ballId)).toEqual([])
    expect(settledFacts(ballId)).toEqual([expect.objectContaining({ settlement: "answered", settled_by: "@dev/30" })])
    const answer = db.prepare("SELECT sender, recipient, type, content FROM messages WHERE reply = ?").get(ballId)
    expect(answer).toEqual({
      sender: "@dev/30",
      recipient: WAKE_SENDER,
      type: "response",
      content: ballSettleText("done, posted"),
    })
    expect(readAttentionProjection(dev30, "@dev/30").unreadRows.map((row) => row.id)).not.toContain(ballId)
    expectTokenNowhere(result)
  })

  it("another seat is refused AHP_TURN_NOT_YOURS, and the turn and its ball stay as they were", async () => {
    const warned = refusalWarnings()
    const { ballId } = await openTurn()
    const result = await handleToolCall(
      dev31,
      TRIBE_COORD_METHODS.highteaTurnEnd,
      { deliveryId: "d1", outcome: "done", text: "not mine" },
      makeOpts(),
    )
    expect((result as { isError?: boolean }).isError).toBe(true)
    expect(json(result)).toMatchObject({ code: "AHP_TURN_NOT_YOURS" })
    expect(posts).toEqual([])
    expect(host.stats()).toMatchObject({ turns: 1, tokens: 1 })
    expect(openBalls(ballId)).toHaveLength(1)
    // A claimed argument is no identity: the call has no caller field to claim with.
    const claimed = await handleToolCall(
      dev31,
      TRIBE_COORD_METHODS.highteaTurnEnd,
      { deliveryId: "d1", outcome: "done", caller: "@dev/30", seat: "@dev/30" },
      makeOpts(),
    )
    expect(json(claimed)).toMatchObject({ code: "AHP_TURN_NOT_YOURS" })
    expectTokenNowhere(result, claimed)
    // Each refusal is said once by name in the daemon log, naming the caller and the seat it was given to.
    expect(warned()).toEqual([
      "tribe.hightea.turn.end refused for @dev/31: AHP_TURN_NOT_YOURS: delivery d1 was given to @dev/30, not @dev/31",
      "tribe.hightea.turn.end refused for @dev/31: AHP_TURN_NOT_YOURS: delivery d1 was given to @dev/30, not @dev/31",
    ])
  })

  it("refuses AHP_HOST_NOT_ACTIVE by name when no ahp-host runs, and bad input AHP_TURN_END_INVALID", async () => {
    const warned = refusalWarnings()
    withdraw()
    expect(activeTurnEnder()).toBeUndefined()
    const none = await handleToolCall(
      dev30,
      TRIBE_COORD_METHODS.highteaTurnEnd,
      { deliveryId: "d1", outcome: "done" },
      makeOpts(),
    )
    expect((none as { isError?: boolean }).isError).toBe(true)
    expect(json(none)).toMatchObject({ code: "AHP_HOST_NOT_ACTIVE" })
    expect(String(json(none).error)).toMatch(/^AHP_HOST_NOT_ACTIVE: /u)
    const bad = await handleToolCall(
      dev30,
      TRIBE_COORD_METHODS.highteaTurnEnd,
      { deliveryId: "d1", outcome: "ok" },
      makeOpts(),
    )
    expect(json(bad)).toMatchObject({ code: "AHP_TURN_END_INVALID" })
    expect(warned().map((line) => line.split(": ")[1])).toEqual(["AHP_HOST_NOT_ACTIVE", "AHP_TURN_END_INVALID"])
  })

  it("an ordinary Tribe reply to the wake is refused by name and the ball stays open", async () => {
    const { ballId } = await openTurn()
    for (const shortId of [ballId, ballId.slice(0, 8)]) {
      const reply = handleToolCall(
        dev30,
        TRIBE_COORD_METHODS.send,
        { to: WAKE_SENDER, type: "response", reply: shortId, message: "done, posted the fix in the thread myself" },
        makeOpts(),
      )
      expect(String(json(reply).error)).toContain("answer through finishTurn; a Tribe reply posts nothing to Hightea")
    }
    expect(openBalls(ballId)).toHaveLength(1)
  })

  // @cto pmr-1211-D MED 1: only `tribe send` refused the wake ball; a manual close or prune settled it and posted nothing.
  it("a manual tribe pending close (single or batch) or prune of the wake ball is refused by name; the ball stays open", async () => {
    const { ballId } = await openTurn()
    const only = "hightea.turn.end is the only way to end a Hightea turn"
    const single = json(await handleToolCall(dev30, TRIBE_COORD_METHODS.pending, { close: ballId }, makeOpts()))
    expect(String(single.error)).toContain(`AHP_WAKE_BALL_CLOSE_REFUSED: ${ballId}`)
    expect(String(single.error)).toContain(only)
    const batch = json(await handleToolCall(dev30, TRIBE_COORD_METHODS.pending, { close: [ballId] }, makeOpts()))
    expect(batch).toMatchObject({ closed: 0, results: [{ request_id: ballId, closed: 0 }] })
    expect(String((batch.results as Array<{ reason?: string }>)[0]!.reason)).toContain(only)
    db.prepare("UPDATE pending_request SET opened_at = opened_at - 3600000 WHERE request_id = ?").run(ballId)
    const pruned = json(
      await handleToolCall(dev30, TRIBE_COORD_METHODS.pending, { prune: true, stale_ms: 60_000 }, makeOpts()),
    )
    expect(pruned).toMatchObject({ pruned: 0, kept: [{ request_id: ballId }] })
    expect(String(pruned.warning)).toContain(only)
    expect(openBalls(ballId)).toHaveLength(1)
    expect(host.stats()).toMatchObject({ turns: 1, tokens: 1 })
  })

  // @cto 8782f679 row 7 (pmr-1211-G MED 7): the refusal holds only while a live AHP host owns the wake. With no host
  // running (not joined, host lock refused, not started), or a host whose start could not sweep an earlier run's balls,
  // nobody else could ever settle it, so a manual close goes through and records why.
  const UNOWNED = "AHP_WAKE_BALL_UNOWNED: no live AHP host owns this Hightea wake"
  const NO_HOST = "no ahp-host runs in this daemon"
  const NOT_ITS_TURN = "the running ahp-host holds no open turn for it"
  const closeEvidenceOf = (ballId: string) =>
    (
      db.prepare("SELECT content FROM messages WHERE type = 'event.ball.settled' AND ref = ?").all(ballId) as Array<{
        content: string
      }>
    ).map((row) => JSON.parse(row.content) as { settlement: string; close_evidence?: string })

  it.each(["single", "batch", "prune"] as const)(
    "with no AHP host running, a manual %s close of a wake ball goes through and records why",
    async (path) => {
      const { ballId } = await openTurn()
      withdraw()
      expect(activeTurnEnder()).toBeUndefined()
      if (path === "prune") {
        db.prepare("UPDATE pending_request SET opened_at = opened_at - 3600000 WHERE request_id = ?").run(ballId)
      }
      const args =
        path === "single"
          ? { close: ballId }
          : path === "batch"
            ? { close: [ballId] }
            : { prune: true, stale_ms: 60_000 }
      const answer = json(await handleToolCall(dev30, TRIBE_COORD_METHODS.pending, args, makeOpts()))
      const note =
        path === "single"
          ? answer.note
          : path === "batch"
            ? (answer.results as Array<{ note?: string }>)[0]?.note
            : (answer.unowned_wakes as Array<{ request_id: string; reason: string }>)[0]?.reason
      if (path === "single") expect(answer).toMatchObject({ request_id: ballId, closed: 1 })
      if (path === "batch") expect(answer).toMatchObject({ closed: 1, results: [{ request_id: ballId, closed: 1 }] })
      if (path === "prune") {
        expect(answer).toMatchObject({ pruned: 1, unowned_wakes: [{ request_id: ballId }] })
        expect(answer.kept).toBeUndefined()
      }
      expect(String(note)).toContain(UNOWNED)
      expect(String(note)).toContain(NO_HOST)
      expect(openBalls(ballId)).toEqual([])
      const facts = closeEvidenceOf(ballId)
      expect(facts).toHaveLength(1)
      expect(facts[0]!.close_evidence).toContain(UNOWNED)
    },
  )

  it("a running host that does not own the wake (an earlier run's ball its start could not sweep) lets a manual close through", async () => {
    const { ballId } = await openTurn()
    // The daemon restarted: a new host runs, holding no turn, and its startup sweep failed (AHP_TURN_BALL_UNSETTLED).
    withdraw()
    const nextRun = createSessionHost({
      roster,
      waker: tribeSeatWaker({ hostRequests: createHostRequests(daemon) }),
      toolsResource: DOOR,
      log: { info: (line) => logs.push(line), error: (line) => logs.push(line) },
    })
    withdraw = publishTurnEnder(nextRun)
    const answer = json(await handleToolCall(dev30, TRIBE_COORD_METHODS.pending, { close: ballId }, makeOpts()))
    expect(answer).toMatchObject({ request_id: ballId, closed: 1 })
    expect(String(answer.note)).toContain(UNOWNED)
    expect(String(answer.note)).toContain(NOT_ITS_TURN)
    expect(openBalls(ballId)).toEqual([])
  })

  it("the host says AHP_TURN_BALL_GONE by name when the ball it moves or settles is no longer open", async () => {
    const { ballId } = await openTurn()
    // Closed behind the host's back (an older daemon, or a write outside these tools).
    expect(createHostRequests(daemon).settleAs(ballId, "@dev/30", "closed elsewhere")).toBe(true)
    const tables = createHostTables()
    host.register(tables)
    const ctx: HostContext = { notify: () => {}, linkUp: () => true, meta: undefined }
    await tables.handler("authenticate")!(
      {
        target: { kind: "mcpServer", session: SESSION, customizationId: TRIBE_TOOLS_CUSTOMIZATION_ID },
        resource: DOOR,
        token: "tok-2-renewed",
      },
      ctx,
    )
    await handleToolCall(dev30, TRIBE_COORD_METHODS.highteaTurnEnd, { deliveryId: "d1", outcome: "done" }, makeOpts())
    expect(logs.filter((line) => line.startsWith("ahp-host: AHP_TURN_BALL_GONE: delivery d1"))).toEqual([
      expect.stringContaining(`ball ${ballId} kept no due`),
      expect.stringContaining(`ball ${ballId} was not settled (done)`),
    ])
  })

  it("a Gateway-ended turn (member removal or timeout cancel) closes the ball, on the seat's behalf", async () => {
    const { chat, ballId } = await openTurn()
    const tables = createHostTables()
    host.register(tables)
    const ctx: HostContext = { notify: () => {}, linkUp: () => true, meta: undefined }
    await tables.handler("dispatchAction")!(
      { channel: chat, action: { type: "chat/turnCancelled", turnId: "turn-1" }, _meta: ROUTING },
      ctx,
    )
    expect(openBalls(ballId)).toEqual([])
    expect(settledFacts(ballId)).toEqual([expect.objectContaining({ settlement: "answered", settled_by: "@dev/30" })])
    const answer = db.prepare("SELECT content FROM messages WHERE reply = ?").get(ballId) as { content: string }
    expect(answer.content).toBe(ballSettleText("AHP_TURN_REMOVED"))
  })

  it("a lost link closes the ball AHP_SESSIONS_DROPPED", async () => {
    const { ballId } = await openTurn()
    host.linkChanged(false)
    expect(openBalls(ballId)).toEqual([])
    expect(
      (db.prepare("SELECT content FROM messages WHERE reply = ?").get(ballId) as { content: string }).content,
    ).toBe(ballSettleText("AHP_SESSIONS_DROPPED"))
  })

  it("a daemon restart closes every wake ball a previous run left open AHP_HOST_RESTARTED", async () => {
    const { ballId } = await openTurn()
    // The process died: no stop ran, so the ball is still open when the next run's host starts.
    const nextRun = tribeSeatWaker({ hostRequests: createHostRequests(daemon) })
    expect(nextRun.settleLeftover("AHP_HOST_RESTARTED")).toBe(1)
    expect(openBalls(ballId)).toEqual([])
    expect(
      (db.prepare("SELECT content FROM messages WHERE reply = ?").get(ballId) as { content: string }).content,
    ).toBe(ballSettleText("AHP_HOST_RESTARTED"))
    expect(nextRun.settleLeftover("AHP_HOST_RESTARTED")).toBe(0)
  })
})

describe("the ahp-host plugin publishes its turn ender and sweeps a restart's balls", () => {
  it("start settles leftover wake balls and publishes the host; stop withdraws it and stops the seat-roster poll", () => {
    const root = mkdtempSync(join(tmpdir(), "44360-plugin-"))
    try {
      const paths = ahpHostPaths(join(root, "ahp-host"))
      mkdirSync(join(root, "ahp-host"), { recursive: true })
      ensureHostSecret(paths)
      writeJoinRecord(paths, {
        origin: "https://h.example",
        workspaceId: "ws_a",
        hostId: "host_a",
        state: "registered",
      })
      const logs: string[] = []
      const swept: string[] = []
      const waker: SeatWaker = {
        wake: async () => "b",
        redue: () => {},
        settle: () => {},
        wasRead: () => true,
        settleLeftover: (outcome) => {
          swept.push(outcome)
          return 2
        },
      }
      const socket: LinkSocket = { readyState: 0, send: () => {}, close: () => {}, addEventListener: () => {} }
      // @cto pmr-1211-D: the seat roster re-reads its file on a timer, which a stopped plugin must not leave running.
      let closed = 0
      const plugin = createAhpHostPlugin({
        dir: paths.dir,
        writeAlert: () => {},
        lane: () => ({
          roster: () => ({
            seats: () => [],
            byMember: () => undefined,
            bySeat: () => undefined,
            wakeOf: () => "unwakable",
            onChange: () => () => {},
            close: () => void (closed += 1),
          }),
        }),
        sessions: { waker },
        link: { log: { info: (line) => logs.push(line), error: (line) => logs.push(line) }, dial: () => socket },
      })
      const dispose = plugin.start({} as TribeClientApi)
      expect(swept).toEqual(["AHP_HOST_RESTARTED"])
      expect(logs).toContain("ahp-host: AHP_HOST_RESTARTED: settled 2 wake balls a previous run left open")
      // #44572: the registry routes to the one team's host; the plugin names it by workspace.
      expect(plugin.sessions()).toBe(plugin.sessions("ws_a"))
      expect(activeTurnEnder()).toBeDefined()
      expect(closed).toBe(0)
      dispose?.()
      expect(activeTurnEnder()).toBeUndefined()
      expect(closed).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // @cto 8782f679 row 10 (pmr-1211-G LOW 10): a crash between a host file's temp write and its unlink left a second copy
  // of the host secret or installation key in the folder, which nothing read or cleaned.
  it("start removes the host files' temp copies a crashed write left, naming each, and keeps one a live writer holds", () => {
    const root = mkdtempSync(join(tmpdir(), "44360-plugin-tmp-"))
    try {
      const dir = join(root, "ahp-host")
      const paths = ahpHostPaths(dir)
      mkdirSync(dir, { recursive: true })
      ensureHostSecret(paths)
      writeJoinRecord(paths, {
        origin: "https://h.example",
        workspaceId: "ws_a",
        hostId: "host_a",
        state: "registered",
      })
      const dead = Bun.spawnSync(["true"]).pid
      const live = process.ppid
      const stray = [`host-secret.${String(dead)}.tmp`, `installation-key.${String(dead)}.tmp`]
      const held = `installation-key.${String(live)}.tmp`
      const other = "notes.tmp"
      for (const name of [...stray, held, other]) writeFileSync(join(dir, name), "copy", { mode: 0o600 })
      const logs: string[] = []
      const socket: LinkSocket = { readyState: 0, send: () => {}, close: () => {}, addEventListener: () => {} }
      const plugin = createAhpHostPlugin({
        dir,
        writeAlert: () => {},
        sessions: {
          waker: {
            wake: async () => "b",
            redue: () => {},
            settle: () => {},
            wasRead: () => true,
            settleLeftover: () => 0,
          },
        },
        link: { log: { info: (line) => logs.push(line), error: (line) => logs.push(line) }, dial: () => socket },
      })
      const dispose = plugin.start({} as TribeClientApi)
      try {
        expect([...stray, held, other].filter((name) => existsSync(join(dir, name)))).toEqual([held, other])
        for (const name of stray) {
          expect(logs).toContain(
            `ahp-host: AHP_HOST_TEMP_REMOVED: removed ${join(dir, name)}, a copy of a host file that a write which did not finish left behind`,
          )
        }
        expect(logs).toContain(
          `ahp-host: AHP_HOST_TEMP_KEPT: kept ${join(dir, held)}: process ${String(live)}, which writes it, is still running`,
        )
        expect(logs.some((line) => line.includes(other))).toBe(false)
      } finally {
        dispose?.()
      }
    } finally {
      // raw-delete-allow: this test's own mkdtemp root.
      rmSync(root, { recursive: true, force: true })
    }
  })
})
