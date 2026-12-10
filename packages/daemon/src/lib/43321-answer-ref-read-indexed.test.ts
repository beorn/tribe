/**
 * @failure #43321 stop-the-line 2026-12-09 23:18 PST: the 23:13 head read an owner's ref answer with
 *          `type IN ('status', 'response')`. The status-only partial indexes cannot serve that probe, so each one
 *          scanned messages_archive (2.4M rows). The daemon read 4 KB pages at 2.5-3.9 GB/s within 90 s of every
 *          restart, and every MCP call timed out until it was rolled back. The head was reverted (07e3271a). The re-land
 *          adds partial indexes whose WHERE the probe repeats, and migration 55, which also re-adds delivered_at where a
 *          database recorded 54 without it.
 * @level l1
 * @consumer the attention predicate (database.ts unretiredAttentionPredicateSql), read by fetch, inbox-status, the
 *           Stop hook and health cadence's inbox-stale.
 * @testonly the plan is read from a fresh database with no sqlite_stat1, like the live one.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"

import { CURRENT_SCHEMA_VERSION, openDatabase, unretiredAttentionPredicateSql } from "./database.ts"

const dirs: string[] = []
const dbs: Database[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
})

function fresh(): { db: Database; path: string } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-43321-idx-"))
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

const indexNames = (db: Database) =>
  (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%answer_ref_read'").all() as {
      name: string
    }[]
  )
    .map((row) => row.name)
    .sort()

describe("an owner's ref answer is read through an index, never a scan (#43321 stop-the-line)", () => {
  for (const [label, source] of [
    ["the messages relation", undefined],
    ["the journal relation (messages and messages_archive)", { relation: "journal", sequence: "rowid" }],
  ] as const) {
    it(`${label}: every ref-answer probe SEARCHes an answer_ref_read index`, () => {
      const { db } = fresh()
      const rows = plan(
        db,
        `SELECT m.id FROM messages m WHERE m.recipient = 'x' AND m.kind = 'direct' AND ${unretiredAttentionPredicateSql("m", source)}`,
      )
      const probes = rows.filter((row) => /\btaking_\w+/.test(row))
      expect(probes.length).toBeGreaterThan(0)
      for (const row of probes)
        expect(row).toMatch(/^SEARCH taking_\w+ USING INDEX idx_messages(_archive)?_answer_ref_read /)
      if (source !== undefined)
        expect(probes.some((row) => row.includes("idx_messages_archive_answer_ref_read"))).toBe(true)
    })
  }

  it("migration 55 re-adds delivered_at and both indexes on a database that recorded 54 without them, and reruns clean", () => {
    const { db, path } = fresh()
    // The state a live database can be in after the revert: version 54 recorded, no delivered_at, no answer indexes.
    for (const table of ["messages", "messages_archive"]) {
      db.run(assertSingleStatement(`DROP INDEX IF EXISTS idx_${table}_answer_ref_read`))
      db.run(assertSingleStatement(`ALTER TABLE ${table} DROP COLUMN delivered_at`))
    }
    db.run("UPDATE _schema_meta SET value = '54' WHERE key = 'version'")
    db.close()
    dbs.splice(dbs.indexOf(db), 1)

    const reopened = openDatabase(path)
    dbs.push(reopened)
    for (const table of ["messages", "messages_archive"]) {
      const columns = (
        reopened.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as { name: string }[]
      ).map((c) => c.name)
      expect(columns).toContain("delivered_at")
    }
    expect(indexNames(reopened)).toEqual(["idx_messages_answer_ref_read", "idx_messages_archive_answer_ref_read"])
    const version = reopened.prepare("SELECT value FROM _schema_meta WHERE key = 'version'").get() as { value: string }
    expect(Number(version.value)).toBe(CURRENT_SCHEMA_VERSION)
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(55)

    reopened.close()
    dbs.splice(dbs.indexOf(reopened), 1)
    const again = openDatabase(path)
    dbs.push(again)
    expect(indexNames(again)).toEqual(["idx_messages_answer_ref_read", "idx_messages_archive_answer_ref_read"])
  })
})
