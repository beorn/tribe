/**
 * @failure #43526: tribe.health recomputed cadence's journal-only half (24h response latency, open balls, 7d growth,
 *          the optional SLA) on every call: 101.3 MB of page reads per call on a 2.83 GB copy of the live journal,
 *          about 2.2 calls a minute from health probes that change nothing. @cto 195e588a ruled option A: memoize that
 *          half in-process for 60 s, keep inbox_lag live, name the age in the document, and let fresh:true bypass.
 * @level l1
 * @consumer handleHealth -> createHealthCadenceMemo (tribe.health cadence, tribe health --full --fresh)
 * @testonly none: real SQLite, real sendMessage rows, the real projections; plans pinned with EXPLAIN QUERY PLAN.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import {
  createStatements,
  NEWEST_SESSION_LEFT_FACT_ARCHIVED_SQL,
  NEWEST_SESSION_LEFT_FACT_LIVE_SQL,
  openDatabase,
  type TribeStatements,
} from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"
import {
  createHealthCadenceMemo,
  createJournalMemo,
  HEALTH_CADENCE_MEMO_TTL_MS,
  projectHealthCadence,
} from "./health-cadence.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

const MINUTE = 60_000

function parseToolJson(result: ReturnType<typeof handleToolCall>): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
  return JSON.parse(text) as Record<string, unknown>
}

describe("cadence's journal-only half is memoized and says its age (#43526, @cto 195e588a)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-43526-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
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

  function seats() {
    return { worker: makeSeat("sess-worker", "@worker"), chief: makeSeat("sess-chief", "@chief") }
  }

  /** A response that pairs with the request in the latency projection (reply, not just ref). */
  function answer(worker: TribeContext, chief: TribeContext, request: { id: string }, text: string) {
    return sendMessage(worker, "@chief", text, "response", undefined, undefined, "direct", {}, { reply: request.id })
  }

  const options = (now: number) => ({ now, connectedSessionNames: ["@worker", "@chief"] })

  it("a cold memo read is the uncached document, with age zero", () => {
    const { worker, chief } = seats()
    const request = sendMessage(chief, "@worker", "do the thing", "request")
    answer(worker, chief, request, "done")

    const now = Date.now() + MINUTE
    const uncached = projectHealthCadence(db, options(now))
    const memoized = createHealthCadenceMemo().project(db, options(now))

    expect(memoized).toEqual(uncached)
    expect(memoized.response_latency.count).toBe(1)
    expect(memoized.cadence_age_ms).toBe(0)
    expect(memoized.cadence_computed_at).toBe(new Date(now).toISOString())
    expect(memoized.inbox_lag_live).toBe(true)
  })

  it("a warm read serves the cached journal half without touching the journal, and fresh:true bypasses it", () => {
    const { worker, chief } = seats()
    const t0 = Date.now()
    const memo = createHealthCadenceMemo()
    const first = memo.project(db, options(t0))
    const firstLatencies = first.response_latency.count
    const firstLag = first.inbox_lag.find((row) => row.session === "@worker")
    if (firstLag === undefined) throw new Error("no inbox_lag row for @worker")

    const request = sendMessage(chief, "@worker", "late request", "request")
    answer(worker, chief, request, "late answer")

    const warm = memo.project(db, options(t0 + 30_000))
    expect(warm.cadence_computed_at).toBe(first.cadence_computed_at)
    expect(warm.cadence_age_ms).toBe(30_000)
    // The journal half is the cached one: the new request/response pair is not counted.
    expect(warm.response_latency).toEqual(first.response_latency)
    expect(warm.response_latency.count).toBe(firstLatencies)
    // inbox_lag is live: the row written after the cold read is visible now.
    const warmLag = warm.inbox_lag.find((row) => row.session === "@worker")
    if (warmLag === undefined) throw new Error("no warm inbox_lag row for @worker")
    expect(warmLag.rows).toBe(firstLag.rows + 1)

    const fresh = memo.project(db, options(t0 + 30_000), true)
    expect(fresh.cadence_age_ms).toBe(0)
    expect(fresh.response_latency.count).toBe(firstLatencies + 1)
  })

  it("pins each newest-leave-fact statement to one index descent with no temp b-tree (#43526)", () => {
    // @cto 89b0a458: the per-tier split exists so each probe is one descent of
    // (type, ref, ts DESC) with LIMIT 1. A plan that re-adds an index scan or a
    // temp b-tree is the 17x regression this pin exists to catch.
    const plan = (sql: string) =>
      (
        db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`)).all({ $member_id: "member-pin" }) as Array<{
          detail: string
        }>
      ).map((row) => row.detail)
    expect(plan(NEWEST_SESSION_LEFT_FACT_LIVE_SQL)).toEqual([
      "SEARCH messages USING INDEX idx_messages_event_type_ref_ts (type=? AND ref=?)",
    ])
    expect(plan(NEWEST_SESSION_LEFT_FACT_ARCHIVED_SQL)).toEqual([
      "SEARCH messages_archive USING INDEX idx_messages_archive_event_type_ref_ts (type=? AND ref=?)",
    ])
    // database.ts prepares these exact constants, so the pin guards the real statements.
    expect(stmts.selectNewestSessionLeftFactLive).toBeDefined()
    expect(stmts.selectNewestSessionLeftFactArchived).toBeDefined()
  })

  it("a read past the TTL recomputes instead of serving the stale memo", () => {
    const { worker, chief } = seats()
    const t0 = Date.now()
    const memo = createHealthCadenceMemo()
    const first = memo.project(db, options(t0))

    const request = sendMessage(chief, "@worker", "request after first read", "request")
    answer(worker, chief, request, "answer after first read")

    const atTtl = memo.project(db, options(t0 + HEALTH_CADENCE_MEMO_TTL_MS))
    expect(atTtl.cadence_age_ms).toBe(HEALTH_CADENCE_MEMO_TTL_MS)
    expect(atTtl.response_latency).toEqual(first.response_latency)

    const pastTtl = memo.project(db, options(t0 + HEALTH_CADENCE_MEMO_TTL_MS + 1))
    expect(pastTtl.cadence_age_ms).toBe(0)
    expect(pastTtl.response_latency.count).toBe(first.response_latency.count + 1)
  })

  it("a cold computation that throws propagates and caches nothing", () => {
    const t0 = Date.now()
    const memo = createHealthCadenceMemo()
    db.exec("DROP TABLE pending_request")
    expect(() => memo.project(db, options(t0))).toThrow(/pending_request/)
    expect(() => memo.project(db, options(t0 + 1_000))).toThrow(/pending_request/)
    expect(() => memo.project(db, options(t0 + 1_000), true)).toThrow(/pending_request/)
  })

  it("pins the plans of the two journal-half statements the memo removes from the warm path", () => {
    const { worker, chief } = seats()
    const request = sendMessage(chief, "@worker", "plan pin request", "request")
    answer(worker, chief, request, "plan pin answer")
    const now = Date.now() + MINUTE

    const prepared: string[] = []
    const recording = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string, ...rest: unknown[]) => {
            prepared.push(sql)
            return (target.prepare as (sql: string, ...rest: unknown[]) => unknown)(sql, ...rest)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    }) as Database

    const memo = createHealthCadenceMemo()
    memo.project(recording, options(now))
    const coldPrepared = prepared.length

    const latencySql = prepared.find((sql) => sql.includes("response_journal"))
    const growthSql = prepared.find((sql) => sql.includes("AS message_rows"))
    if (latencySql === undefined || growthSql === undefined) {
      throw new Error(`journal-half statements not prepared: got ${prepared.length} statements`)
    }

    memo.project(recording, options(now + 1_000))
    const warmPrepared = prepared.slice(coldPrepared)
    expect(warmPrepared.filter((sql) => sql.includes("response_journal"))).toEqual([])
    expect(warmPrepared.filter((sql) => sql.includes("AS message_rows"))).toEqual([])
    expect(warmPrepared.filter((sql) => sql.startsWith("PRAGMA page_count"))).toEqual([])

    const plan = (sql: string) =>
      (
        db
          .prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`))
          .all({ $cutoff: now - 7 * 24 * 60 * MINUTE, $now: now }) as Array<{ detail: string }>
      ).map((row) => row.detail)
    expect(plan(latencySql)).toMatchInlineSnapshot(`
      [
        "MERGE (UNION ALL)",
        "LEFT",
        "MERGE (UNION ALL)",
        "LEFT",
        "SEARCH messages USING COVERING INDEX idx_messages_reply_cover (ts>? AND ts<?)",
        "SEARCH q USING COVERING INDEX idx_messages_request_cover (request=? AND ts<?)",
        "SEARCH s USING INDEX sqlite_autoindex_sessions_2 (name=?) LEFT-JOIN",
        "CORRELATED SCALAR SUBQUERY 3",
        "SEARCH i USING COVERING INDEX idx_messages_incident_request (request=?)",
        "CORRELATED SCALAR SUBQUERY 4",
        "SEARCH a USING COVERING INDEX idx_messages_archive_incident_request (request=?)",
        "USE TEMP B-TREE FOR ORDER BY",
        "RIGHT",
        "SEARCH messages_archive USING COVERING INDEX idx_messages_archive_reply_cover (ts>? AND ts<?)",
        "SEARCH q USING COVERING INDEX idx_messages_request_cover (request=? AND ts<?)",
        "SEARCH s USING INDEX sqlite_autoindex_sessions_2 (name=?) LEFT-JOIN",
        "CORRELATED SCALAR SUBQUERY 3",
        "SEARCH i USING COVERING INDEX idx_messages_incident_request (request=?)",
        "CORRELATED SCALAR SUBQUERY 4",
        "SEARCH a USING COVERING INDEX idx_messages_archive_incident_request (request=?)",
        "USE TEMP B-TREE FOR ORDER BY",
        "RIGHT",
        "MERGE (UNION ALL)",
        "LEFT",
        "SEARCH messages USING COVERING INDEX idx_messages_reply_cover (ts>? AND ts<?)",
        "SEARCH q USING COVERING INDEX idx_messages_archive_request_cover (request=? AND ts<?)",
        "SEARCH s USING INDEX sqlite_autoindex_sessions_2 (name=?) LEFT-JOIN",
        "CORRELATED SCALAR SUBQUERY 6",
        "SEARCH i USING COVERING INDEX idx_messages_incident_request (request=?)",
        "CORRELATED SCALAR SUBQUERY 7",
        "SEARCH a USING COVERING INDEX idx_messages_archive_incident_request (request=?)",
        "USE TEMP B-TREE FOR ORDER BY",
        "RIGHT",
        "SEARCH messages_archive USING COVERING INDEX idx_messages_archive_reply_cover (ts>? AND ts<?)",
        "SEARCH q USING COVERING INDEX idx_messages_archive_request_cover (request=? AND ts<?)",
        "SEARCH s USING INDEX sqlite_autoindex_sessions_2 (name=?) LEFT-JOIN",
        "CORRELATED SCALAR SUBQUERY 6",
        "SEARCH i USING COVERING INDEX idx_messages_incident_request (request=?)",
        "CORRELATED SCALAR SUBQUERY 7",
        "SEARCH a USING COVERING INDEX idx_messages_archive_incident_request (request=?)",
        "USE TEMP B-TREE FOR ORDER BY",
      ]
    `)
    expect(plan(growthSql)).toMatchInlineSnapshot(`
      [
        "SCAN CONSTANT ROW",
        "SCALAR SUBQUERY 1",
        "SEARCH messages USING COVERING INDEX idx_messages_ts (ts>? AND ts<?)",
        "SCALAR SUBQUERY 2",
        "SEARCH messages_archive USING COVERING INDEX idx_messages_archive_archived_at (archived_at>? AND archived_at<?)",
      ]
    `)
  })

  it("createJournalMemo serves one cold value, never past its TTL, and fresh:true recomputes", () => {
    const memo = createJournalMemo<number>()
    let calls = 0
    const compute = () => ++calls
    const t0 = Date.now()

    expect(memo.read(db, { now: t0, key: "k" }, compute)).toEqual({ value: 1, computedAtMs: t0, hit: false })
    expect(memo.read(db, { now: t0 + HEALTH_CADENCE_MEMO_TTL_MS, key: "k" }, compute)).toEqual({
      value: 1,
      computedAtMs: t0,
      hit: true,
    })
    expect(memo.read(db, { now: t0 + 1, key: "other" }, compute).value).toBe(2)
    expect(memo.read(db, { now: t0 + HEALTH_CADENCE_MEMO_TTL_MS + 1, key: "k" }, compute).value).toBe(3)
    expect(memo.read(db, { now: t0 + 2, key: "k", fresh: true }, compute).value).toBe(4)
  })

  it("a cold journal computation that throws is not cached and the next read fails loudly", () => {
    const memo = createJournalMemo<number>()
    let calls = 0
    const failing = () => {
      calls++
      throw new Error("journal unavailable")
    }
    expect(() => memo.read(db, { now: 1, key: "k" }, failing)).toThrow("journal unavailable")
    expect(() => memo.read(db, { now: 2, key: "k" }, failing)).toThrow("journal unavailable")
    expect(calls).toBe(2)
    expect(memo.read(db, { now: 3, key: "k" }, () => 7).value).toBe(7)
  })

  it("health memoizes the fleet-wide unread count and names its age (#43526)", () => {
    const { worker, chief } = seats()
    const opts = {
      cleanup: () => {},
      userRenamed: false,
      setUserRenamed: () => {},
      getActiveSessionIds: () => new Set<string>(),
      hasActiveTransport: () => false,
      isReconnectGraceProtected: () => false,
      getActiveSessionInfo: () => [],
    } as HandlerOpts
    const health = (args: Record<string, unknown>) =>
      parseToolJson(handleToolCall(worker, "tribe.health", args, opts)) as {
        unread: Array<{ recipient: string; count: number }>
        unread_computed_at: string
        unread_age_ms: number
        cadence: { cadence_age_ms: number }
      }
    const workerUnread = (body: ReturnType<typeof health>) =>
      body.unread.find((row) => row.recipient === "@worker")?.count ?? 0

    sendMessage(chief, "@worker", "first request", "request")
    const first = health({})
    expect(workerUnread(first)).toBe(1)
    expect(first.unread_age_ms).toBe(0)

    sendMessage(chief, "@worker", "second request", "request")
    const warm = health({})
    expect(warm.unread_computed_at).toBe(first.unread_computed_at)
    expect(workerUnread(warm)).toBe(1)

    const described = health({ unread_sessions: ["@worker"] })
    expect(workerUnread(described)).toBe(2)
    expect(described.unread_computed_at).toBeUndefined()

    const fresh = health({ fresh: true })
    expect(workerUnread(fresh)).toBe(2)
    expect(fresh.unread_age_ms).toBe(0)
  })
})
