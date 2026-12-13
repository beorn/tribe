/**
 * @failure #34062: `tribe log --ref-prefix/--reply-prefix` filtered with `substr(col,1,length(?)) = ?`, which no
 *          index can serve. A no-match prefix walked every message (~10.6 s on the live 4.2M-row journal) and, on
 *          the daemon's single event loop, queued every other call behind it to the 10 s client timeout.
 * @level l1
 * @consumer cli_log request-status recovery (`tribe log --ref-prefix <id>`, `--reply-prefix <id>`).
 * @testonly plans are read from a fresh database with no sqlite_stat1, like the live one.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"

import { openDatabase } from "./database.ts"
import { derivedLaunchPrefixUpperBound } from "./launch-prefix-range.ts"

const dirs: string[] = []
const dbs: Database[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
})

function fresh(): Database {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-34062-"))
  dirs.push(dir)
  const db = openDatabase(join(dir, "tribe.sqlite"))
  dbs.push(db)
  return db
}

function seed(db: Database): void {
  const insert = db.prepare(
    "INSERT INTO messages(id, type, sender, recipient, content, ref, reply, ts) VALUES (?, ?, '@a', '@b', 'x', ?, ?, ?)",
  )
  insert.run("m1", "request", "req-12345", null, 1)
  insert.run("m2", "status", "req-12345-other", null, 2)
  insert.run("m3", "request", "req-99999", null, 3)
  insert.run("m4", "response", null, "req-12345", 4)
  insert.run("m5", "response", null, "req-99999", 5)
  // A ref whose prefix ends in the maximum scalar AND whose next scalar is also the maximum: the old
  // "append U+10FFFF" bound dropped it (it is the bound itself plus a suffix).
  insert.run("m6", "notify", "z\u{10FFFF}\u{10FFFF}tail", null, 6)
}

/** The clauses the handler builds: a bytewise range on a nullable column, newest first with a limit. */
const rangeSql = (column: "ref" | "reply") =>
  `SELECT id FROM messages WHERE ${column} >= ? AND ${column} < ? ORDER BY ts DESC LIMIT 20`
/** The pre-#34062 clause: non-sargable, so the planner cannot use any index. */
const substrSql = (column: "ref" | "reply") =>
  `SELECT id FROM messages WHERE substr(${column}, 1, length(?)) = ? ORDER BY ts DESC LIMIT 20`

const plan = (db: Database, sql: string, ...params: string[]) =>
  (db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`)).all(...params) as { detail: string }[])
    .map((row) => row.detail)
    .join(" | ")

describe("#34062 cli_log prefix filters", () => {
  it("seeks a ref prefix through idx_messages_ref where substr could only scan", () => {
    const db = fresh()
    seed(db)
    const upper = derivedLaunchPrefixUpperBound("req-12345")
    expect(upper).not.toBeNull()
    expect(plan(db, rangeSql("ref"), "req-12345", upper!)).toContain("USING INDEX idx_messages_ref")
    const old = plan(db, substrSql("ref"), "req-12345", "req-12345")
    expect(old).toContain("SCAN messages")
    expect(old).not.toContain("idx_messages_ref")
  })

  it("seeks a reply prefix through idx_messages_reply where substr could only scan", () => {
    const db = fresh()
    seed(db)
    const upper = derivedLaunchPrefixUpperBound("req-1234")
    expect(upper).not.toBeNull()
    expect(plan(db, rangeSql("reply"), "req-1234", upper!)).toContain("USING INDEX idx_messages_reply")
    const old = plan(db, substrSql("reply"), "req-1234", "req-1234")
    expect(old).toContain("SCAN messages")
    expect(old).not.toContain("idx_messages_reply")
  })

  it("selects exactly the rows the old substr predicate selected", () => {
    const db = fresh()
    seed(db)
    const ids = (stmt: ReturnType<Database["prepare"]>, ...params: string[]) =>
      (stmt.all(...params) as { id: string }[]).map((row) => row.id).sort()
    const pairs = [
      [
        db.prepare("SELECT id FROM messages WHERE ref >= ? AND ref < ?"),
        db.prepare("SELECT id FROM messages WHERE substr(ref, 1, length(?)) = ?"),
      ],
      [
        db.prepare("SELECT id FROM messages WHERE reply >= ? AND reply < ?"),
        db.prepare("SELECT id FROM messages WHERE substr(reply, 1, length(?)) = ?"),
      ],
    ] as const
    for (const [rangeStmt, substrStmt] of pairs) {
      for (const prefix of ["req", "req-12345", "req-1234", "req-99999", "no-match"]) {
        const upper = derivedLaunchPrefixUpperBound(prefix)
        expect(upper).not.toBeNull()
        expect(ids(rangeStmt, prefix, upper!)).toEqual(ids(substrStmt, prefix, prefix))
      }
    }
  })

  it("carries a trailing maximum scalar into the last smaller one instead of appending", () => {
    const db = fresh()
    seed(db)
    const prefix = "z\u{10FFFF}"
    const upper = derivedLaunchPrefixUpperBound(prefix)
    expect(upper).toBe("{")
    // The old bound appended another U+10FFFF, which no longer bounds a suffix that begins with it.
    expect(`${prefix}\u{10FFFF}` < `${prefix}\u{10FFFF}`).toBe(false)
    expect(`${prefix}\u{10FFFF}tail` < `${prefix}\u{10FFFF}`).toBe(false)
    const rangeRef = db.prepare("SELECT id FROM messages WHERE ref >= ? AND ref < ?")
    const ids = (...params: string[]) => (rangeRef.all(...params) as { id: string }[]).map((row) => row.id)
    expect(ids(prefix, upper!)).toContain("m6")
    expect(ids(prefix, `${prefix}\u{10FFFF}`)).not.toContain("m6")
  })

  it("returns no upper bound when every code point is the maximum", () => {
    expect(derivedLaunchPrefixUpperBound("\u{10FFFF}")).toBeNull()
    expect(derivedLaunchPrefixUpperBound("\u{10FFFF}\u{10FFFF}")).toBeNull()
  })
})
