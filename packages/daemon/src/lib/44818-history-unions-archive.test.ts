/**
 * @failure #44818: a `tribe fetch` history read (`--topics`, `--from`, `--to`, `--with`, `--since`, `--before`)
 *          selected from `messages` only. `messages_archive` was unioned for `--ids` alone, so a topic whose rows
 *          retention had archived answered [] with no hint of them: 2,255 `github:workflow:*` rows sat archived
 *          while live had none, and @dev/fixer's 10:19 fetch read that empty list as "nothing happened"
 *          (NO SILENT ERRORS). `messages_archive.seq` is the original live `rowid` (archive-move copies
 *          `rowid AS seq`), so one rowid order and one cursor can span both tiers.
 * @level l1
 * @consumer tribe.fetch history snapshots (handlers.ts querySnapshotRows).
 * @testonly plans are read from a fresh database with no sqlite_stat1, like the live one.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"
import { registerSession } from "./session.ts"

const NAME = "@dev/3"
const SESSION_ID = "sess-dev3"
const PROJECT_ID = "44818-history"

type EventJson = {
  id: string
  rowid: number
  topic: string | null
  content?: string
  body_archived?: boolean
}
type FetchJson = {
  events?: EventJson[]
  cursor?: number
  has_more?: boolean
  next?: { since: number } | { before: number } | null
}

const dirs: string[] = []
const dbs: Database[] = []
const open: Array<{ db: Database; stmts: TribeStatements }> = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
  open.length = 0
})

function fresh(): { db: Database; stmts: TribeStatements } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-44818-"))
  dirs.push(dir)
  const db = openDatabase(join(dir, "tribe.sqlite"))
  dbs.push(db)
  const stmts = createStatements(db)
  open.push({ db, stmts })
  return { db, stmts }
}

function makeOpts(): HandlerOpts {
  return {
    cleanup: () => {},
    userRenamed: false,
    setUserRenamed: () => {},
    getActiveSessionIds: () => new Set([SESSION_ID]),
    hasActiveTransport: (sessionId) => sessionId === SESSION_ID,
    isReconnectGraceProtected: () => false,
    getActiveSessionInfo: () => [],
  }
}

function seat(db: Database, stmts: TribeStatements): TribeContext {
  const ctx = createTribeContext({
    db,
    stmts,
    sessionId: SESSION_ID,
    sessionRole: "member",
    initialName: NAME,
    domains: [],
    claudeSessionId: null,
    claudeSessionName: null,
  })
  registerSession(ctx, PROJECT_ID, () => true, null, 1234, "pull", "/repo", null, "codex")
  return ctx
}

function parse(result: ReturnType<typeof handleToolCall>): FetchJson {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
  return JSON.parse(text) as FetchJson
}

let n = 0
function insertLive(
  stmts: TribeStatements,
  opts: { topic: string | null; sender?: string; recipient?: string },
): number {
  n += 1
  const res = stmts.insertMessage.run({
    $id: `live-${n}`,
    $type: "status",
    $sender: opts.sender ?? "@daemon",
    $recipient: opts.recipient ?? "*",
    $kind: "broadcast",
    $content: `content ${n}`,
    $bead_id: null,
    $ref: null,
    $ts: Date.now() - 60_000,
    $delivery: "pull",
    $topic: opts.topic,
    $room_id: null,
    $request: null,
    $reply: null,
  })
  return Number(res.lastInsertRowid)
}

/** Mimic retention's archive-move: copy the live row to the archive tier (seq = its rowid), then delete it. */
function archiveMove(db: Database, rowid: number, topic: string | null): void {
  db.prepare(
    assertSingleStatement(
      `INSERT INTO messages_archive(seq, id, type, sender, recipient, kind, content, ts, delivery, topic, archived_at)
       SELECT rowid, id, type, sender, recipient, kind, content, ts, delivery, topic, ?
       FROM messages WHERE rowid = ?`,
    ),
  ).run(Date.now(), rowid)
  db.prepare(assertSingleStatement("DELETE FROM messages WHERE rowid = ?")).run(rowid)
}

/**
 * Run the real fetch and hand back the union statement it prepared, with the params it bound, so the
 * plan below is the handler's own SQL and not a copy that can drift from it.
 */
function capturedUnion(
  db: Database,
  stmts: TribeStatements,
  args: Record<string, unknown>,
): { sql: string; params: Record<string, string | number> } {
  const seen: Array<{ sql: string; params: Record<string, string | number> }> = []
  const recording = new Proxy(db, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          const statement = target.prepare(assertSingleStatement(sql))
          const entry = { sql, params: {} as Record<string, string | number> }
          seen.push(entry)
          return {
            all: (params: Record<string, string | number> = {}) => {
              entry.params = params
              return statement.all(params)
            },
            run: (params: Record<string, string | number> = {}) => statement.run(params),
            get: (params: Record<string, string | number> = {}) => statement.get(params),
          }
        }
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  const ctx = createTribeContext({
    db: recording as Database,
    stmts,
    sessionId: SESSION_ID,
    sessionRole: "member",
    initialName: NAME,
    domains: [],
    claudeSessionId: null,
    claudeSessionName: null,
  })
  registerSession(ctx, PROJECT_ID, () => true, null, 1234, "pull", "/repo", null, "codex")
  handleToolCall(ctx, "tribe.fetch", args, makeOpts())
  const union = seen.find((entry) => entry.sql.includes("messages_archive"))
  expect(union, "the history read must prepare a query over messages_archive").toBeDefined()
  return union!
}

function plan(db: Database, sql: string, params: Record<string, string | number>): string[] {
  return (db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`)).all(params) as { detail: string }[]).map(
    (row) => row.detail,
  )
}

describe("#44818 history reads cover the journal, both tiers under one rowid order", () => {
  it("a topic read returns the archived rows it used to drop, marked body_archived, in rowid order", () => {
    const { db, stmts } = fresh()
    const ctx = seat(db, stmts)
    const first = insertLive(stmts, { topic: "github:workflow:release" })
    const moved = insertLive(stmts, { topic: "github:workflow:ci" })
    const last = insertLive(stmts, { topic: "github:workflow:release" })
    archiveMove(db, moved, "github:workflow:ci")

    const page = parse(handleToolCall(ctx, "tribe.fetch", { topics: ["github:workflow:*"] }, makeOpts()))
    const events = page.events ?? []
    // A `--before`-style history page comes back oldest-first after the handler reverses the SQL order.
    expect(events.map((event) => event.rowid)).toEqual([first, moved, last])
    expect(events.map((event) => event.id)).toContain(`live-${moved}`)
    const archived = events.find((event) => event.rowid === moved)!
    expect(archived.body_archived).toBe(true)
    expect(archived.content).toBeUndefined()
    expect(archived.topic).toBe("github:workflow:ci")
  })

  it("--before paging crosses from the live tier into the archive instead of stopping at its edge", () => {
    const { db, stmts } = fresh()
    const ctx = seat(db, stmts)
    const first = insertLive(stmts, { topic: "github:workflow:ci" })
    const moved = insertLive(stmts, { topic: "github:workflow:ci" })
    const last = insertLive(stmts, { topic: "github:workflow:ci" })
    archiveMove(db, moved, "github:workflow:ci")

    const one = parse(
      handleToolCall(ctx, "tribe.fetch", { topics: ["github:workflow:*"], limit: 1, before: last + 1 }, makeOpts()),
    )
    expect(one.events?.map((event) => event.rowid)).toEqual([last])
    expect(one.has_more).toBe(true)
    const before = (one.next as { before: number }).before
    expect(before).toBe(last)

    const two = parse(
      handleToolCall(ctx, "tribe.fetch", { topics: ["github:workflow:*"], limit: 1, before }, makeOpts()),
    )
    expect(two.events?.map((event) => event.rowid)).toEqual([moved])
    expect(two.events?.[0]?.body_archived).toBe(true)

    const three = parse(
      handleToolCall(
        ctx,
        "tribe.fetch",
        { topics: ["github:workflow:*"], limit: 1, before: (two.next as { before: number }).before },
        makeOpts(),
      ),
    )
    expect(three.events?.map((event) => event.rowid)).toEqual([first])
    expect(three.has_more).toBe(false)
  })

  it("--since 0 replays the archived rows above the cursor, oldest first", () => {
    const { db, stmts } = fresh()
    const ctx = seat(db, stmts)
    const first = insertLive(stmts, { topic: "github:workflow:ci" })
    const moved = insertLive(stmts, { topic: "github:workflow:ci" })
    const last = insertLive(stmts, { topic: "github:workflow:ci" })
    archiveMove(db, moved, "github:workflow:ci")

    const page = parse(handleToolCall(ctx, "tribe.fetch", { topics: ["github:workflow:*"], since: 0 }, makeOpts()))
    expect(page.events?.map((event) => event.rowid)).toEqual([first, moved, last])
  })

  it("--from, --to and --with reach archived rows too", () => {
    const { db, stmts } = fresh()
    const ctx = seat(db, stmts)
    // a: peer -> me (archived) matches --from, --to and --with; b: peer -> * (archived) matches --from;
    // c: me -> peer (live) matches --with.
    const a = insertLive(stmts, { topic: null, sender: "@peer", recipient: NAME })
    const b = insertLive(stmts, { topic: null, sender: "@peer", recipient: "*" })
    const c = insertLive(stmts, { topic: null, sender: NAME, recipient: "@peer" })
    archiveMove(db, a, null)
    archiveMove(db, b, null)

    const bySender = parse(handleToolCall(ctx, "tribe.fetch", { from: "@peer" }, makeOpts()))
    expect(bySender.events?.map((event) => event.rowid).sort()).toEqual([a, b].sort())
    expect(bySender.events?.every((event) => event.body_archived === true)).toBe(true)

    const byRecipient = parse(handleToolCall(ctx, "tribe.fetch", { to: NAME }, makeOpts()))
    expect(byRecipient.events?.map((event) => event.rowid)).toEqual([a])

    const byPeer = parse(handleToolCall(ctx, "tribe.fetch", { with: "@peer" }, makeOpts()))
    expect(byPeer.events?.map((event) => event.rowid).sort()).toEqual([a, c].sort())
    expect(byPeer.events?.find((event) => event.rowid === a)?.body_archived).toBe(true)
  })

  it.each([
    ["topics", { topics: ["github:workflow:*"] }, "idx_messages_archive_topic_seq"],
    ["from", { from: "@peer" }, "idx_messages_archive_sender_seq"],
    ["to", { to: NAME }, "idx_messages_archive_recipient_seq"],
    // Either side of the pair may lead the seek; the other filters as a residual.
    ["with", { with: "@peer" }, "idx_messages_archive_(sender|recipient)_seq"],
  ] as const)("%s history read seeks its archive index, never scans it", (_label, args, index) => {
    const { db, stmts } = fresh()
    insertLive(stmts, { topic: "github:workflow:ci" })
    const captured = capturedUnion(db, stmts, { ...args, limit: 10 })
    const details = plan(db, captured.sql, captured.params)
    const text = details.join(" | ")
    expect(text).toMatch(new RegExp(`USING INDEX ${index}`))
    expect(details.filter((detail) => /^SCAN messages_archive\b/.test(detail))).toEqual([])
    expect(details.filter((detail) => /^SCAN messages\b/.test(detail))).toEqual([])
  })
})
