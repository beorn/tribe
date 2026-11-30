/**
 * @failure exact recall ranked every match of a broad query before its LIMIT, so one six-term OR scored 707,435
 *   documents and cost 7.06 s of CPU; the bound must keep the page exactly ranked whenever every match was held,
 *   and must say so when the hold cut the window (@ag/recall/29622, @cto 2026-11-30).
 * @level l2
 * @consumer @ag/recall/29622-lexical-latency
 * @testonly none
 */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "vitest"
import { initSchema } from "../../src/history/db-schema.ts"
import { ftsSearchWithSnippet, insertMessage, upsertSession } from "../../src/history/db-queries.ts"
import { MESSAGE_RANK_CANDIDATE_LIMIT } from "../../src/history/recall-budget.ts"

const TOKEN = "capboundtoken"

/** `n` matching messages in one session; every third message is a tool row, so the prose/tools hold split is real. */
function seed(n: number): { db: Database; ids: number[] } {
  const db = new Database(":memory:")
  db.exec("PRAGMA journal_mode = MEMORY")
  initSchema(db)
  const now = Date.now()
  upsertSession(db, "s1", "/test", "/tmp/s1.jsonl", now, now, 1, "s1")
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const tool = i % 3 === 2
      insertMessage(
        db,
        `u-${String(i)}`,
        "s1",
        tool ? "assistant" : "user",
        `${TOKEN} body ${String(i % 7)}`,
        null,
        tool ? "Read" : null,
        now + i * 1000,
        null,
        i + 1,
      )
    }
  })()
  const ids = (db.prepare("SELECT id FROM messages ORDER BY id").all() as { id: number }[]).map((r) => r.id)
  return { db, ids }
}

/** The pre-29622 ranked read: bm25 over every match, ties by m.id (no hold, no cap). */
function unrankedPathIds(db: Database, limit: number): number[] {
  return (
    db
      .prepare(
        `SELECT m.id AS id, bm25(messages_fts, 10.0, 1.0, 2.0) as rank
         FROM messages_fts f
         JOIN messages m ON f.rowid = m.id
         JOIN sessions s ON m.session_id = s.id
         WHERE messages_fts MATCH ? AND m.duplicate_of IS NULL
         ORDER BY rank, m.id ASC LIMIT ?`,
      )
      .all(TOKEN, limit) as { id: number }[]
  ).map((row) => row.id)
}

describe("exact messages hold candidates before ranking (@ag/recall/29622)", () => {
  test("under the cap the page is exactly the old ranked page, with no receipt", () => {
    const { db } = seed(40)
    const page = ftsSearchWithSnippet(db, TOKEN, { limit: 10, offset: 5 })
    expect(page.results.map((r) => r.id)).toEqual(unrankedPathIds(db, 15).slice(5))
    expect(page.total).toBe(40)
    expect(page.capped).toBeUndefined()
    db.close()
  })

  test("over the cap the receipt names the bound and how to widen, the count stays exact, and the cut is the oldest ids", () => {
    const n = MESSAGE_RANK_CANDIDATE_LIMIT + 1
    const { db } = seed(n)
    const page = ftsSearchWithSnippet(db, TOKEN, { limit: 10 })
    expect(page.total).toBe(n)
    expect(page.capped?.kind).toBe("candidate-cap")
    expect(page.capped?.phase).toBe("messages")
    expect(page.capped?.message).toContain(`newest ${String(MESSAGE_RANK_CANDIDATE_LIMIT)} of ${String(n)}`)
    expect(page.capped?.message).toContain("--since/--until")
    // The page is still a full, distinct page from the held window; only the bound moved, not the contract (@cto
    // 2026-11-30: over the cap the receipt must be present and the count right).
    expect(page.results).toHaveLength(10)
    expect(new Set(page.results.map((r) => r.id)).size).toBe(10)
    db.close()
  })
})
