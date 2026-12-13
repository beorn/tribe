/**
 * @failure hab-alarm-d1df1577: `inboxLagProjection`'s `lagQueryMessages` walked `idx_messages_recipient_kind`
 *          (non-covering) and performed random heap lookups into `messages` just to read `sender` and `ts`, taking
 *          50-247 ms per seat (2,791 ms across 58 declared seats idle, 5.8-7.3 s under load) on every 60 s
 *          `coordination-watch` `cli_health` call — timing out WATCH's 5 s deadline and stalling the single-threaded
 *          Tribe daemon event loop. `messages_archive` already had `idx_messages_archive_inbox_lag(recipient, seq,
 *          kind, sender, ts) WHERE kind IN ('direct', 'broadcast')`; `messages` lacked the twin covering index.
 * @level l1
 * @consumer inboxLagProjection (cli_health / tribe.health cadence.inbox_lag)
 * @testonly none: real SQLite, real sendMessage rows, real createHealthCadenceMemo().project(); pins covering-index
 *           EXPLAIN QUERY PLAN and verifies loud refusal when the index is dropped.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { createHealthCadenceMemo } from "./health-cadence.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

describe("inboxLagProjection reads messages through covering index idx_messages_inbox_lag (hab-alarm-d1df1577)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-inbox-lag-index-"))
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

  it("uses COVERING INDEX idx_messages_inbox_lag without touching idx_messages_recipient_kind", () => {
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT COUNT(*) AS rows, MIN(ts) AS oldest_ts FROM messages INDEXED BY idx_messages_inbox_lag WHERE rowid > $cursor AND kind IN ('direct', 'broadcast') AND sender != $session AND recipient IN ($session, '*')",
      )
      .all({ $cursor: 0, $session: "@a" }) as Array<{ detail: string }>
    const details = plan.map((row) => row.detail)
    expect(details).toContain("SEARCH messages USING COVERING INDEX idx_messages_inbox_lag (recipient=? AND rowid>?)")
    expect(details.filter((detail) => detail.includes("idx_messages_recipient_kind"))).toEqual([])
  })

  it("matches NOT INDEXED counts and oldest_ts across direct, broadcast, self-sent, event, and cursor-floor rows", () => {
    const a = makeSeat("sess-a", "@a")
    const b = makeSeat("sess-b", "@b")

    const belowCursor = sendMessage(b, "@a", "already pulled", "notify", undefined, undefined, "direct")
    db.prepare("UPDATE sessions SET last_inbox_pull_seq = ? WHERE name = ?").run(belowCursor.rowid, "@a")

    const direct = sendMessage(b, "@a", "hello direct", "request", undefined, undefined, "direct")
    sendMessage(b, "*", "fleet broadcast", "notify", undefined, undefined, "broadcast")
    sendMessage(a, "*", "self broadcast", "notify", undefined, undefined, "broadcast")
    sendMessage(b, "@a", "event row", "session.joined", undefined, undefined, "event")
    sendMessage(b, "@other", "other recipient", "notify", undefined, undefined, "direct")

    const now = Date.now() + 500
    const memo = createHealthCadenceMemo()
    const projected = memo.project(db, { now, connectedSessionNames: ["@a"] }, true)
    const row = projected.inbox_lag.find((entry) => entry.session === "@a")
    expect(row).toBeDefined()

    const baseline = db
      .prepare(
        "SELECT COUNT(*) AS rows, MIN(ts) AS oldest_ts FROM messages NOT INDEXED WHERE rowid > $cursor AND kind IN ('direct', 'broadcast') AND sender != $session AND recipient IN ($session, '*')",
      )
      .get({ $cursor: belowCursor.rowid, $session: "@a" }) as { rows: number; oldest_ts: number | null }

    expect(baseline.rows).toBe(2)
    expect(baseline.oldest_ts).toBe(direct.ts)
    expect(row?.rows).toBe(baseline.rows)
    expect(row?.oldest_age_ms).toBe(Math.max(0, now - (baseline.oldest_ts as number)))
  })

  it("fails loudly if idx_messages_inbox_lag is dropped and re-creates it idempotently on reopen", () => {
    const dbPath = join(tmpDir, "reopen.db")
    const first = openDatabase(dbPath)
    first.run("DROP INDEX IF EXISTS idx_messages_inbox_lag")
    const memo = createHealthCadenceMemo()
    expect(() => memo.project(first, { now: Date.now(), connectedSessionNames: ["@a"] }, true)).toThrow(
      /idx_messages_inbox_lag/u,
    )
    first.close()

    const second = openDatabase(dbPath)
    try {
      const projection = memo.project(second, { now: Date.now(), connectedSessionNames: ["@a"] }, true)
      expect(projection.inbox_lag).toBeDefined()
    } finally {
      second.close()
    }
  })
})
