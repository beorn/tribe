/**
 * @failure A response or verdict whose `reply` settles a ball is addressed to someone other than the ball's
 *          requester (a dropped sigil, "dev/4" for "@dev/4", or a live wrong seat): the ball closes for the
 *          sender and the answer lands in a mailbox the requester never reads.
 * @level l2
 * @consumer The ball tracker: reply settlement in handlers.ts handleSend.
 * @testonly none
 * #42344 (@cto 5a105f90): a reply that settles a ball must reach the one who asked. Live specimen
 * (2026-12-08 17:04Z): @dev/2 answered @dev/4's assign 2ba9134d with to "dev/4"; tracker closed 1, delivered to nobody.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"
import { registerSession } from "./session.ts"

const PROJECT_ID = "42344-reply-reaches-requester"
const NAMES = new Map([
  ["sess-dev4", "@dev/4"],
  ["sess-dev2", "@dev/2"],
  ["sess-dev14", "@dev/14"],
])

function makeContext(db: Database, stmts: TribeStatements, name: string, sessionId: string): TribeContext {
  return createTribeContext({
    db,
    stmts,
    sessionId,
    sessionRole: "member",
    initialName: name,
    domains: [],
    claudeSessionId: null,
    claudeSessionName: null,
  })
}

function makeOpts(activeIds: readonly string[]): HandlerOpts {
  return {
    cleanup: () => undefined,
    userRenamed: false,
    setUserRenamed: () => undefined,
    getActiveSessionIds: () => new Set(activeIds),
    hasActiveTransport: (sessionId) => activeIds.includes(sessionId),
    isReconnectGraceProtected: () => false,
    getActiveSessionInfo: () =>
      activeIds.map((id) => ({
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

function parseToolJson(result: ReturnType<typeof handleToolCall>): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
  return JSON.parse(text) as Record<string, unknown>
}

describe("#42344 a reply that settles a ball must be addressed to the ball's requester", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements
  let dev4: TribeContext
  let dev2: TribeContext
  let dev14: TribeContext
  const allLive = () => makeOpts(["sess-dev4", "sess-dev2", "sess-dev14"])

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "42344-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
    dev4 = makeContext(db, stmts, "@dev/4", "sess-dev4")
    dev2 = makeContext(db, stmts, "@dev/2", "sess-dev2")
    dev14 = makeContext(db, stmts, "@dev/14", "sess-dev14")
    let pid = 1001
    for (const ctx of [dev4, dev2, dev14]) {
      registerSession(ctx, PROJECT_ID, () => true, null, pid++, "push", "/repo", null, "claude", null, null)
      db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
        `sid-${ctx.sessionId}`,
        ctx.sessionId,
      )
    }
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function assign(to: string | string[] = "@dev/2", fanout?: "all" | "first"): string {
    const sent = parseToolJson(
      handleToolCall(
        dev4,
        "tribe.send",
        {
          to,
          message: "#41992 and #42039 are yours now; reply TAKING with an ETA please",
          type: "assign",
          ...(fanout === undefined ? {} : { fanout }),
        },
        allLive(),
      ),
    )
    const id = (sent.request_id ?? sent.id) as string
    expect(typeof id).toBe("string")
    return id
  }

  function owed(owner: TribeContext, name: string): unknown[] {
    const pending = parseToolJson(handleToolCall(owner, "tribe.pending", { owner: name }, allLive()))
    return (pending.pending ?? pending.requests ?? pending.balls ?? []) as unknown[]
  }

  function rowsTo(recipient: string): number {
    return (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE recipient = ?").get(recipient) as { n: number }).n
  }

  it("refuses the specimen: a reply to 'dev/4' (sigil dropped) settles nothing and stores nothing", () => {
    const requestId = assign()
    const reply = parseToolJson(
      handleToolCall(
        dev2,
        "tribe.send",
        { to: "dev/4", message: "TAKING", type: "response", reply: requestId },
        allLive(),
      ),
    )
    expect(String(reply.error)).toContain(`settles ${requestId} from @dev/4`)
    expect(String(reply.error)).toContain("address it to @dev/4")
    expect(String(reply.error)).toContain("dev/4 is not a known seat")
    expect(reply.tracker).toBeUndefined()
    expect(owed(dev2, "@dev/2")).toHaveLength(1)
    expect(rowsTo("dev/4")).toBe(0)
  })

  it("refuses a live wrong seat: a verdict to @dev/14 on @dev/4's ball stays open", () => {
    const requestId = assign()
    const reply = parseToolJson(
      handleToolCall(
        dev2,
        "tribe.send",
        { to: "@dev/14", message: "PASS", type: "verdict", reply: requestId },
        allLive(),
      ),
    )
    expect(String(reply.error)).toContain("address it to @dev/4")
    expect(owed(dev2, "@dev/2")).toHaveLength(1)
    expect(rowsTo("@dev/14")).toBe(0)
  })

  it("allows a multi-recipient reply that includes the requester", () => {
    const requestId = assign()
    const reply = parseToolJson(
      handleToolCall(
        dev2,
        "tribe.send",
        { to: ["@dev/4", "@dev/14"], message: "TAKING, cc @dev/14", type: "response", reply: requestId },
        allLive(),
      ),
    )
    expect(reply.error).toBeUndefined()
    expect(reply.tracker).toMatchObject({ closed: 1 })
  })

  it("applies the same rule to one owner of a fanout ball", () => {
    const requestId = assign(["@dev/2", "@dev/14"], "all")
    const wrong = parseToolJson(
      handleToolCall(
        dev2,
        "tribe.send",
        { to: "dev/4", message: "TAKING", type: "response", reply: requestId },
        allLive(),
      ),
    )
    expect(String(wrong.error)).toContain("address it to @dev/4")
    const right = parseToolJson(
      handleToolCall(
        dev2,
        "tribe.send",
        { to: "@dev/4", message: "TAKING", type: "response", reply: requestId },
        allLive(),
      ),
    )
    expect(right.tracker).toMatchObject({ closed: 1 })
  })

  it("allows a reply to a requester whose session has ended (stored for them, settles)", () => {
    const requestId = assign()
    const reply = parseToolJson(
      handleToolCall(
        dev2,
        "tribe.send",
        { to: "@dev/4", message: "TAKING", type: "response", reply: requestId },
        makeOpts(["sess-dev2", "sess-dev14"]),
      ),
    )
    expect(reply.error).toBeUndefined()
    expect(reply.tracker).toMatchObject({ closed: 1 })
    expect(rowsTo("@dev/4")).toBeGreaterThan(0)
  })

  // @cto 268dbd77: pending_request.sender keeps the name the request was sent under, and a rename never updates it.
  it("follows a requester that renamed: the new name settles, the old name is refused naming the new one", () => {
    const requestId = assign()
    const renamed = parseToolJson(handleToolCall(dev4, "tribe.rename", { new_name: "@dev/40" }, allLive()))
    expect(renamed.error).toBeUndefined()

    const old = parseToolJson(
      handleToolCall(
        dev2,
        "tribe.send",
        { to: "@dev/4", message: "TAKING", type: "response", reply: requestId },
        allLive(),
      ),
    )
    expect(String(old.error)).toContain(`settles ${requestId} from @dev/40`)
    expect(String(old.error)).toContain("address it to @dev/40")
    expect(owed(dev2, "@dev/2")).toHaveLength(1)
    expect(rowsTo("@dev/4")).toBe(0)

    const reply = parseToolJson(
      handleToolCall(
        dev2,
        "tribe.send",
        { to: "@dev/40", message: "TAKING", type: "response", reply: requestId },
        allLive(),
      ),
    )
    expect(reply.error).toBeUndefined()
    expect(reply.tracker).toMatchObject({ closed: 1 })
    expect(rowsTo("@dev/40")).toBeGreaterThan(0)
  })
})

describe("#47392 a reply that settles nothing says why, and --ref never answers your own ball", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements
  let dev4: TribeContext
  let dev2: TribeContext
  let dev14: TribeContext
  const allLive = () => makeOpts(["sess-dev4", "sess-dev2", "sess-dev14"])

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "47392-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
    dev4 = makeContext(db, stmts, "@dev/4", "sess-dev4")
    dev2 = makeContext(db, stmts, "@dev/2", "sess-dev2")
    dev14 = makeContext(db, stmts, "@dev/14", "sess-dev14")
    let pid = 1001
    for (const ctx of [dev4, dev2, dev14]) {
      registerSession(ctx, PROJECT_ID, () => true, null, pid++, "push", "/repo", null, "claude", null, null)
      db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
        `sid-${ctx.sessionId}`,
        ctx.sessionId,
      )
    }
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function send(from: TribeContext, args: Record<string, unknown>): Record<string, unknown> {
    return parseToolJson(handleToolCall(from, "tribe.send", args, allLive()))
  }

  function opened(from: TribeContext, to: string, type: string): string {
    const sent = send(from, { to, message: `a ${type}`, type })
    return (sent.request_id ?? sent.id) as string
  }

  const openIds = () =>
    (
      db.query("SELECT request_id FROM pending_request WHERE recipient = '@dev/2' ORDER BY request_id").all() as Array<{
        request_id: string
      }>
    ).map((row) => row.request_id)

  it("keeps a pending request bound to its original send", () => {
    const request = opened(dev4, "@dev/2", "request")
    for (const from of [dev14, dev4]) {
      const result = send(from, { to: "@dev/14", type: "request", request, message: "another task" })
      expect(result.error).toContain("request")
    }
    expect(db.query("SELECT recipient FROM messages WHERE request = ?").all(request)).toEqual([{ recipient: "@dev/2" }])
    const reminder = { to: "@dev/2", type: "request", request, message: "reminder" }
    expect(send(dev4, reminder).error).toBeUndefined()
    const redirected = handleToolCall(dev4, "tribe.send", reminder, {
      ...allLive(),
      resolveDelivery: () => ({ status: "accepted", state: "bounced", to: "@dev/14", reason: "offline" }),
    })
    expect(parseToolJson(redirected).error).toContain("request")
    expect(db.query("SELECT message_id FROM pending_request WHERE request_id = ?").all(request)).toEqual([
      { message_id: request },
    ])
  })

  it.each(["close", "reply"])("%s settles just the deliveries of one first-answer request", (action) => {
    const sent = send(dev4, { to: ["@dev/2", "@dev/14"], type: "request", fanout: "first", message: "one answer" })
    const request = sent.request_id as string
    db.run(
      `INSERT INTO messages_archive (seq, archived_at, id, kind, type, sender, recipient, content, ts, request, bead_id, ref) VALUES
       (7, 2, 'another-message', 'direct', 'request', '@dev/4', '@another', 'different task', 1, ?, NULL, NULL),
       (8, 2, 'another-issue', 'direct', 'request', '@dev/4', '@issue', 'one answer', 1, ?, '123', NULL),
       (9, 2, 'another-ref', 'direct', 'request', '@dev/4', '@ref', 'one answer', 1, ?, NULL, 'prior')`,
      [request, request, request],
    )
    db.run(
      `INSERT INTO pending_request (request_id, recipient, sender, opened_at, message_id, fanout)
       SELECT request, recipient, sender, ts, id, 'first' FROM messages_archive WHERE request = ?
       UNION ALL SELECT ?, '@other', '@separate', 1, 'other-message', 'first'`,
      [request, request],
    )
    const result =
      action === "close"
        ? parseToolJson(handleToolCall(dev2, "tribe.pending", { close: request }, allLive()))
        : send(dev2, { to: "@dev/4", message: "done", type: "response", reply: request }).tracker
    expect(result).toMatchObject({ closed: 2 })
    expect(
      db.query("SELECT recipient FROM pending_request WHERE request_id = ? ORDER BY recipient").all(request),
    ).toEqual([{ recipient: "@another" }, { recipient: "@issue" }, { recipient: "@other" }, { recipient: "@ref" }])
  })

  it("refuses a response whose --ref names the sender's own open ball, stores nothing, and names --reply", () => {
    const ball = opened(dev4, "@dev/2", "request")
    const refused = send(dev2, { to: "@dev/4", message: "done", type: "response", ref: ball })
    expect(refused.error).toContain(`names your open ball ${ball}`)
    expect(refused.error).toContain(`nothing was sent. To answer and settle it: --type response --reply ${ball}`)
    expect(refused.error).toContain(`--type status --ref ${ball}`)
    const toDev4 = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE recipient = '@dev/4'").get() as { n: number }
    expect(toDev4.n).toBe(0)
    expect(send(dev2, { to: "@dev/4", message: "working", type: "status", ref: ball }).sent).toBe(true)
  })

  it("a response to someone else that cites the ball as context is sent", () => {
    const ball = opened(dev4, "@dev/2", "request")
    const cited = send(dev2, { to: "@dev/14", message: "about this one", type: "response", ref: ball })
    expect(cited.error).toBeUndefined()
    expect(cited.sent).toBe(true)
  })

  it("a reply to a notify that owed nothing is a complete send, not a failed close", () => {
    const notify = opened(dev4, "@dev/2", "notify")
    const reply = send(dev2, { to: "@dev/4", message: "thanks", type: "response", reply: notify })
    expect(reply.sent).toBe(true)
    expect(reply.reply_close_failed).toBeUndefined()
    expect(reply.tracker).toMatchObject({ closed: 0, nothing_owed: true })
    expect(String((reply.tracker as { cause: string }).cause)).toContain(
      "nothing was owed — it is a notify from @dev/4",
    )
  })

  it("a reply to the sender's own request owed it nothing", () => {
    const own = opened(dev2, "@dev/4", "request")
    send(dev4, { to: "@dev/2", message: "answer", type: "response", reply: own })
    const reply = send(dev2, { to: "@dev/4", message: "thanks", type: "response", reply: own })
    expect(reply.reply_close_failed).toBeUndefined()
    expect(String((reply.tracker as { cause: string }).cause)).toContain("it is your own request to @dev/4")
  })

  it("a final answer after a TAKING owed nothing more", () => {
    const ball = opened(dev4, "@dev/2", "request")
    expect(send(dev2, { to: "@dev/4", message: "TAKING", type: "response", reply: ball }).tracker).toMatchObject({
      closed: 1,
    })
    const final = send(dev2, { to: "@dev/4", message: "done", type: "verdict", reply: ball })
    expect(final.reply_close_failed).toBeUndefined()
    expect(String((final.tracker as { cause: string }).cause)).toContain("nothing was owed — you answered it at")
  })

  it("a reply may leave out to: the daemon addresses it to the requester; a wrong to names tribe reply", () => {
    const ball = opened(dev4, "@dev/2", "request")
    const wrong = send(dev2, { to: "@dev/9", message: "done", type: "response", reply: ball })
    expect(String(wrong.error)).toContain(`or leave to out and the daemon fills it in (CLI: tribe reply ${ball}`)
    const reply = send(dev2, { message: "done", type: "response", reply: ball })
    expect(reply.sent).toBe(true)
    expect((reply.tracker as { closed: number }).closed).toBe(1)
    const stray = send(dev2, { message: "again", type: "response", reply: "no-such-ball" })
    expect(String(stray.error)).toContain("to may be left out only when reply names an open ball of yours")
  })

  it("the first 8 characters of an open ball do for a reply without to and for a TAKING receipt", () => {
    const ball = opened(dev4, "@dev/2", "request")
    const short = ball.slice(0, 8)
    const due = send(dev2, { to: "@dev/4", message: "TAKING", type: "status", ref: short, expires_in_ms: 60_000 })
    expect(due.error).toBeUndefined()
    expect(due.applied_due).toMatchObject({ request_id: ball })
    expect(send(dev2, { message: "done", type: "response", reply: short }).tracker).toMatchObject({
      request_id: ball,
      closed: 1,
    })
  })

  it("a short id of two open balls answers and re-dues neither", () => {
    for (const id of ["abcdefgh-1", "abcdefgh-2"])
      send(dev4, { to: "@dev/2", message: id, type: "request", request: id })
    expect(String(send(dev2, { message: "done", type: "response", reply: "abcdefgh" }).error)).toContain("names none")
    const due = send(dev2, { to: "@dev/4", message: "TAKING", type: "status", ref: "abcdefgh", expires_in_ms: 60_000 })
    expect(String(due.error)).toContain("names no open ball")
  })

  it("the exact id of a request's message wins over a longer request id that starts with it", () => {
    const exact = String(send(dev4, { to: "@dev/2", message: "a", type: "request", request: "custom-id" }).id)
    send(dev14, { to: "@dev/2", message: "b", type: "request", request: `${exact}-more` })
    const answer = send(dev2, { message: "for a", type: "response", reply: exact })
    expect(answer.tracker).toMatchObject({ request_id: "custom-id", closed: 1 })
    expect(openIds()).toEqual([`${exact}-more`])
  })

  it("an answer to a settled request leaves a longer request id that starts with it open", () => {
    send(dev4, { to: "@dev/2", message: "a", type: "request", request: "old-case" })
    send(dev2, { message: "done", type: "response", reply: "old-case" })
    send(dev14, { to: "@dev/2", message: "b", type: "request", request: "old-case-longer" })
    send(dev2, { to: "@dev/4", message: "more", type: "response", reply: "old-case" })
    expect(openIds()).toEqual(["old-case-longer"])
  })

  it.each<[string, (id: string) => Record<string, unknown>]>([
    ["a status that cites it", (ref) => ({ to: "@dev/14", ref })],
    ["a progress reply", (reply) => ({ to: "@dev/14", reply })],
    ["a due sent to everyone", (ref) => ({ to: "*", ref, expires_in_ms: 60_000 })],
    ["a due sent to a list", (ref) => ({ to: ["@dev/14", "@dev/4"], ref, expires_in_ms: 60_000 })],
  ])("the first 8 characters of an open question in %s decline nothing", (_name, args) => {
    send(dev4, { to: ["@dev/2", "@dev/14"], message: "whose is it?", type: "request", solicitation: true })
    const open = openIds()
    expect(open).toHaveLength(1)
    const sent = send(dev2, { message: "looking", type: "status", ...args(open[0]?.slice(0, 8) ?? "") })
    expect(sent.error).toBeUndefined()
    expect(openIds()).toEqual(open)
  })

  it.each([8, undefined])(
    "a receipt with a due on a question nobody has claimed is refused and declines nothing",
    (length) => {
      send(dev4, { to: ["@dev/2", "@dev/14"], message: "whose is it?", type: "request", solicitation: true })
      const open = openIds()
      const ref = open[0]?.slice(0, length)
      const due = send(dev2, { to: "@dev/4", message: "TAKING", type: "status", ref, expires_in_ms: 60_000 })
      expect(String(due.error)).toContain(`claim it first: tribe pending --claim ${open[0]}`)
      expect(openIds()).toEqual(open)
    },
  )

  it("a list send reaches the reachable recipients and names the rest", () => {
    const sent = send(dev4, { to: ["@dev/2", "@ghost/9"], message: "please both look", type: "request", fanout: "all" })
    expect(sent.sent).toBe(true)
    expect(sent.partial).toBe(true)
    expect(sent.not_delivered).toEqual([
      expect.objectContaining({ recipient: "@ghost/9", reason: expect.stringContaining("@ghost/9") }),
    ])
    expect(String(sent.warning)).toMatch(/^PARTIAL: not delivered to @ghost\/9/u)
    expect(String(sent.warning)).toContain("delivered to @dev/2")
    const failed = db
      .prepare("SELECT content FROM messages WHERE type = 'event.message.delivery-failed' ORDER BY rowid DESC LIMIT 1")
      .get() as { content: string } | null
    expect(JSON.parse(failed?.content ?? "{}")).toMatchObject({ recipients: ["@ghost/9"], request_id: sent.request_id })
  })

  it("expiry on a send that opens no ball is ignored with a warning, not refused", () => {
    const sent = send(dev4, { to: "@dev/2", message: "fyi", type: "notify", expires_in_ms: 600_000 })
    expect(sent.sent).toBe(true)
    expect(String(sent.warning)).toContain("expires_in_ms ignored: this notify opens no ball")
  })

  it("a send with no message names the keys it carried", () => {
    const refused = send(dev4, { to: "@dev/2", content: "the text under the wrong key", type: "notify" })
    expect(refused.error).toContain("the call carried to, content, type, so send the text as message")
  })

  it("a status with --reply leaves the ball open and names tribe taking", () => {
    const ball = opened(dev4, "@dev/2", "request")
    const status = send(dev2, { to: "@dev/4", message: "on it", type: "status", reply: ball })
    expect(String(status.warning)).toContain(`status leaves ball ${ball} open; to settle it: tribe taking ${ball}`)
  })

  it("a reply to the wrong id while a ball from that peer is owed still fails, and names the owed ball", () => {
    const ball = opened(dev4, "@dev/2", "request")
    const notify = opened(dev4, "@dev/2", "notify")
    const reply = send(dev2, { to: "@dev/4", message: "done", type: "response", reply: notify })
    expect(reply.reply_close_failed).toBe(true)
    expect(String((reply.tracker as { cause: string }).cause)).toContain(ball)
  })
})
