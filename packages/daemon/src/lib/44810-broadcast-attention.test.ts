/**
 * @failure #44810: the broadcast arm of the attention read walks every `recipient = '*'` row above the seat's
 *          broadcast cursor to reach the handful that are actionable. For a principal with no session row that
 *          cursor falls back to 0, so the walk covers the whole broadcast history: measured 20.5 MB per status
 *          call for habmod, 10.5 for silvercode, 10.0 for yrd-hightea. @cto 3bb95697 ruled one partial rowid
 *          index, created in the existing transactional open, with INDEXED BY on both live broadcast arms and
 *          every non-constant predicate left in the query, so answers are unchanged.
 * @level l1
 * @consumer selectAttention and countUnackedAttention (inbox status, inbox-wait and Stop-hook recovery projection)
 * @testonly none: real SQLite, real sendMessage rows, the real projections; the hint is proven by removing the
 *           index and watching preparation refuse, which no silent-fallback planner choice could satisfy.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

const INDEX = "idx_messages_broadcast_attention"

describe("the attention read reaches actionable broadcasts through the partial index (#44810, @cto 3bb95697)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-44810-broadcast-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
  })

  afterEach(() => {
    db.close()
    safeRemoveSync(tmpDir, { within: realpathSync(tmpdir()), allowMissing: true })
  })

  function makeSeat(id: string, name: string): TribeContext {
    const ctx = createTribeContext({
      db,
      stmts,
      sessionId: id,
      initialName: name,
      sessionRole: "member",
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
    registerSession(ctx, name, () => true, undefined, process.pid, "push", tmpDir)
    return ctx
  }

  const actionableBroadcast = (ctx: TribeContext, content: string) =>
    sendMessage(ctx, "*", content, "notify", undefined, undefined, "broadcast", { attentionRequired: true })

  const setBroadcastCursor = (name: string, rowid: number) =>
    db
      .prepare("INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at) VALUES (?, ?, ?)")
      .run(name, rowid, Date.now())

  // The projection's inline-delivery exclusions are bound by its caller in production; a pull reader
  // binds the delivered high-water mark to 0, which is what "nothing was handed inline" means here.
  const attentionParams = { $name: "@a", $deliveredSeq: 0, $actedAfter: 0, $sessionStartedAt: 0, $actedThroughSeq: 0 }
  const ids = () => (stmts.selectAttention.all(attentionParams) as Array<{ id: string }>).map((row) => row.id)
  const count = () => (stmts.countUnackedAttention.get(attentionParams) as { count: number }).count

  it("selects exactly the actionable broadcasts above the cursor, in rowid order, and the count agrees", () => {
    const a = makeSeat("sess-a", "@a")
    const b = makeSeat("sess-b", "@b")

    const belowCursor = actionableBroadcast(b, "already acknowledged")
    const included = actionableBroadcast(b, "needs a look")
    const quiet = sendMessage(b, "*", "fleet fyi", "notify", undefined, undefined, "broadcast")
    const selfSent = actionableBroadcast(a, "my own broadcast")
    const readAlready = actionableBroadcast(b, "handled on the pane")
    const directRequest = sendMessage(b, "@a", "answer me", "request")

    expect(quiet.rowid).toBeGreaterThan(included.rowid)
    expect(selfSent.rowid).toBeGreaterThan(quiet.rowid)
    expect(readAlready.rowid).toBeGreaterThan(selfSent.rowid)

    setBroadcastCursor("@a", belowCursor.rowid)
    db.prepare("INSERT INTO message_reads (recipient, message_id, read_at) VALUES (?, ?, ?)").run(
      "@a",
      readAlready.id,
      Date.now(),
    )

    // The broadcast arm keeps its own exclusions: a lower cursor and an explicit read drop out,
    // a non-actionable row never qualifies, and the reader's own send is not delivered to itself.
    expect(ids()).toEqual([included.id, directRequest.id])
    // Select and count are separate statements with separate plans; they must agree row for row.
    expect(count()).toBe(2)
  })

  it("the partial index covers exactly the rows the broadcast arm can match", () => {
    const b = makeSeat("sess-b", "@b")
    const a = makeSeat("sess-a", "@a")
    actionableBroadcast(b, "actionable")
    sendMessage(b, "*", "quiet", "notify", undefined, undefined, "broadcast")
    actionableBroadcast(a, "self")
    sendMessage(b, "@a", "direct", "notify")

    // A table scan is the authority: forcing the partial index must return every row it finds, and no
    // more. A missing entry would surface here as a hoisted row the arm can never see.
    const scanned = db
      .prepare(
        "SELECT rowid FROM messages NOT INDEXED WHERE recipient = '*' AND kind = 'broadcast' AND attention_required = 1 ORDER BY rowid",
      )
      .all()
    const throughIndex = db
      .prepare(
        "SELECT rowid FROM messages INDEXED BY idx_messages_broadcast_attention WHERE recipient = '*' AND kind = 'broadcast' AND attention_required = 1 ORDER BY rowid",
      )
      .all()
    expect(throughIndex).toEqual(scanned)
    expect(throughIndex).toHaveLength(2)
  })

  it("an existing database without the index opens, gains it once, and answers identically across reopens", () => {
    const b = makeSeat("sess-b", "@b")
    const first = actionableBroadcast(b, "kept")
    const second = actionableBroadcast(b, "also kept")
    const path = join(tmpDir, "tribe.db")
    db.close()

    // The database as it exists before this change: rows present, index absent, statements not yet prepared.
    db = openDatabase(path)
    db.run("DROP INDEX idx_messages_broadcast_attention")
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(INDEX)).toEqual({ n: 0 })
    db.close()

    for (const attempt of [1, 2]) {
      db = openDatabase(path)
      expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(INDEX)).toEqual({ n: 1 })
      stmts = createStatements(db)
      const answers = (stmts.selectAttention.all(attentionParams) as Array<{ id: string }>).map((row) => row.id)
      expect(answers).toEqual([first.id, second.id])
      expect((stmts.countUnackedAttention.get(attentionParams) as { count: number }).count).toBe(2)
      db.close()
    }

    db = openDatabase(path)
  })

  it("preparation names the index in both broadcast arms, so its absence is loud rather than a silent full walk", () => {
    db.run("DROP INDEX idx_messages_broadcast_attention")
    // INDEXED BY refuses to prepare against a missing index; this is the one reason a planner hint is
    // used here at all - the planner does not pick the partial index unaided.
    expect(() => createStatements(db)).toThrow(/no such index: idx_messages_broadcast_attention/)
  })
})
