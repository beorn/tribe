/**
 * @failure #44810: every health probe (about two a minute) recomputed cadence's journal half (24 h of answer times, open
 *          balls, 7 d of growth, the optional SLA) once its 60 s memo (#43526) had run out: about 115 MB of a 4.3 GB
 *          journal, which nobody reads, while the daemon answered nobody for 2 to 7 s. @cto f90cd4fa: only fresh:true
 *          computes it. inbox_lag stays live; the fleet-wide unread count keeps its 60 s memo.
 * @level l1
 * @consumer handleHealth -> projectLiveHealthCadence, and projectHealthCadence for fresh:true (tribe health --full --fresh)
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
  createJournalMemo,
  HEALTH_CADENCE_MEMO_TTL_MS,
  projectHealthCadence,
  projectLiveHealthCadence,
} from "./health-cadence.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

const MINUTE = 60_000

function parseToolJson(result: ReturnType<typeof handleToolCall>): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
  return JSON.parse(text) as Record<string, unknown>
}

describe("a health read computes cadence's journal half only when asked (#44810), and memoizes unread (#43526)", () => {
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

  const handlerOpts = {
    cleanup: () => {},
    userRenamed: false,
    setUserRenamed: () => {},
    getActiveSessionIds: () => new Set<string>(),
    hasActiveTransport: () => false,
    isReconnectGraceProtected: () => false,
    getActiveSessionInfo: () => [],
  } as HandlerOpts

  it("tribe.health leaves the journal half out and names it; fresh:true computes it (#44810)", () => {
    const { worker, chief } = seats()
    answer(worker, chief, sendMessage(chief, "@worker", "do the thing", "request"), "done")
    const cadence = (args: Record<string, unknown>) =>
      parseToolJson(handleToolCall(worker, "tribe.health", { sessions: ["@worker"], ...args }, handlerOpts))
        .cadence as Record<string, unknown>
    const half = ["response_latency", "open_balls", "database"]

    const probe = cadence({})
    expect(Object.keys(probe).filter((key) => half.includes(key))).toEqual([])
    expect(probe.not_computed).toEqual({
      fields: [...half, "role_actionable_response"],
      ask: "fresh: true, or `tribe health --full --fresh`",
    })
    expect(probe.inbox_lag).toEqual([expect.objectContaining({ session: "@worker", rows: 1 })])

    const asked = cadence({ fresh: true })
    expect(asked.not_computed).toBeUndefined()
    expect(asked.response_latency).toEqual(expect.objectContaining({ count: 1 }))
    expect(
      Object.keys(asked)
        .filter((key) => half.includes(key))
        .sort(),
    ).toEqual([...half].sort())
    expect(asked.inbox_lag).toEqual([expect.objectContaining({ session: "@worker", rows: 1 })])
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

  it("a journal half that cannot be read throws instead of reading as empty", () => {
    const now = Date.now()
    db.exec("DROP TABLE pending_request")
    expect(() => projectHealthCadence(db, options(now))).toThrow(/pending_request/)
  })

  it("pins the plans of the two journal-half statements a probe never prepares", () => {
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

    projectHealthCadence(recording, options(now))
    const coldPrepared = prepared.length

    const latencySql = prepared.find((sql) => sql.includes("event.ball.settled"))
    const growthSql = prepared.find((sql) => sql.includes("AS message_rows"))
    if (latencySql === undefined || growthSql === undefined) {
      throw new Error(`journal-half statements not prepared: got ${prepared.length} statements`)
    }

    projectLiveHealthCadence(recording, options(now + 1_000))
    const probePrepared = prepared.slice(coldPrepared)
    expect(probePrepared.filter((sql) => sql.includes("event.ball.settled"))).toEqual([])
    expect(probePrepared.filter((sql) => sql.includes("AS message_rows"))).toEqual([])
    expect(probePrepared.filter((sql) => sql.startsWith("PRAGMA page_count"))).toEqual([])

    const plan = (sql: string) =>
      (
        db
          .prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`))
          .all({ $cutoff: now - 7 * 24 * 60 * MINUTE, $now: now }) as Array<{ detail: string }>
      ).map((row) => row.detail)
    expect(plan(latencySql)).toMatchInlineSnapshot(`
      [
        "COMPOUND QUERY",
        "LEFT-MOST SUBQUERY",
        "SEARCH messages USING INDEX idx_messages_type_ts (type=? AND ts>? AND ts<?)",
        "UNION ALL",
        "SEARCH messages_archive USING INDEX idx_messages_archive_ts (ts>? AND ts<?)",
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
    const health = (args: Record<string, unknown>) =>
      parseToolJson(handleToolCall(worker, "tribe.health", args, handlerOpts)) as {
        unread: Array<{ recipient: string; count: number }>
        unread_computed_at: string
        unread_age_ms: number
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
