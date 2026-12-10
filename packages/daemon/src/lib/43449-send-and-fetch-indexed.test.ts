/**
 * @failure #43449: on a full-size tribe.db (692k messages, 2.41M archived) each send read about 18 MB and each fetch
 *          about 10 MB (rchar per op, an isolated daemon, 2026-12-10). The send's recent-senders directory walked all
 *          of idx_messages_sender_ts to feed its UNION's merge; the fetch walked the seat's whole mailbox plus every
 *          broadcast through idx_messages_recipient_ts, whose ts column sits between recipient and the rowid cursor.
 * @level l1
 * @consumer send admission (handlers.ts RECENT_SENDERS_SQL) and tribe.fetch (database.ts getInboxRows).
 * @testonly plans are read from a fresh database with no sqlite_stat1, like the live one.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"

import { CURRENT_SCHEMA_VERSION, createStatements, openDatabase, RECENT_SENDERS_SQL } from "./database.ts"

const dirs: string[] = []
const dbs: Database[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
})

function fresh(): { db: Database; path: string } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-43449-"))
  dirs.push(dir)
  const path = join(dir, "tribe.sqlite")
  const db = openDatabase(path)
  dbs.push(db)
  return { db, path }
}

function plan(db: Database, sql: string): string[] {
  return (db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`)).all() as { detail: string }[]).map(
    (row) => row.detail,
  )
}

/** The SQL text createStatements prepares for the fetch, read back through a recording stand-in for the database. */
function inboxRowsSql(db: Database): string {
  const seen: string[] = []
  const recording = new Proxy(db, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          seen.push(sql)
          return target.prepare(assertSingleStatement(sql))
        }
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  createStatements(recording)
  const matches = seen.filter((sql) =>
    /WHERE m\.rowid > \$since\s+AND \(m\.recipient = \$name OR m\.recipient = '\*'\)/.test(sql),
  )
  expect(matches).toHaveLength(1)
  return matches[0]!
}

const ourIndexes = (db: Database) =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_messages_ts_sender', 'idx_messages_recipient_seq')",
      )
      .all() as { name: string }[]
  )
    .map((row) => row.name)
    .sort()

describe("a send and a fetch read a bounded range, never a whole index (#43449)", () => {
  it("the recent-senders directory is a covering range over the window on messages, and a ts range on the archive", () => {
    const { db } = fresh()
    const rows = plan(db, RECENT_SENDERS_SQL)
    expect(rows).toContain("SEARCH messages USING COVERING INDEX idx_messages_ts_sender (ts>?)")
    expect(rows.filter((row) => /^SCAN messages\b/.test(row))).toEqual([])
    expect(rows.some((row) => /^SEARCH messages_archive USING INDEX idx_messages_archive_ts \(ts>\?\)/.test(row))).toBe(
      true,
    )
  })

  it("the fetch bounds its walk by the rowid cursor on idx_messages_recipient_seq", () => {
    const { db } = fresh()
    const rows = plan(db, inboxRowsSql(db))
    expect(rows).toContain("SEARCH m USING INDEX idx_messages_recipient_seq (recipient=? AND rowid>?)")
    expect(rows.filter((row) => /^SCAN m\b/.test(row))).toEqual([])
  })

  it("migration 56 builds both indexes on a database that recorded 55 without them, and reruns clean", () => {
    const { db, path } = fresh()
    db.run("DROP INDEX idx_messages_ts_sender")
    db.run("DROP INDEX idx_messages_recipient_seq")
    db.run("UPDATE _schema_meta SET value = '55' WHERE key = 'version'")
    db.close()
    dbs.splice(dbs.indexOf(db), 1)

    const reopened = openDatabase(path)
    dbs.push(reopened)
    expect(ourIndexes(reopened)).toEqual(["idx_messages_recipient_seq", "idx_messages_ts_sender"])
    const version = reopened.prepare("SELECT value FROM _schema_meta WHERE key = 'version'").get() as { value: string }
    expect(Number(version.value)).toBe(CURRENT_SCHEMA_VERSION)
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(56)

    reopened.close()
    dbs.splice(dbs.indexOf(reopened), 1)
    const again = openDatabase(path)
    dbs.push(again)
    expect(ourIndexes(again)).toEqual(["idx_messages_recipient_seq", "idx_messages_ts_sender"])
  })
})
