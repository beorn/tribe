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
