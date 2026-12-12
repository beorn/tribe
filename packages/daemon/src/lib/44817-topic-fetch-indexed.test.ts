/**
 * @failure #44817: a `tribe fetch --topics github:workflow:*` history read filtered globs in JS after paging
 *          `messages` by rowid, 500 at a time. With no live row carrying that topic it walked every non-event row
 *          (~690 ms warm on a copy of the live database) and the live call timed out at 10 s. The fix pushes a
 *          superset of each topic into SQL and adds a partial (topic, rowid) index that serves it newest-first.
 * @level l1
 * @consumer tribe.fetch topic snapshots (handlers.ts querySnapshotRows).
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
import { matchesGlob, topicPreFilter } from "./handlers.ts"

const dirs: string[] = []
const dbs: Database[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
})

function fresh(): Database {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-44817-"))
  dirs.push(dir)
  const db = openDatabase(join(dir, "tribe.sqlite"))
  dbs.push(db)
  return db
}

function plan(db: Database, sql: string, params: Record<string, string> = {}): string[] {
  return (db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`)).all(params) as { detail: string }[]).map(
    (row) => row.detail,
  )
}

const SNAPSHOT_COLUMNS = "SELECT id, topic FROM messages WHERE kind != 'event'"

/** The handler's selection: the pre-filter is a superset, then matchesGlob decides. */
function prefilteredSql(topics: string[]): string {
  const pre = topicPreFilter(topics)
  const where = pre === null ? "" : ` AND (${pre.conditions.join(" OR ")})`
  return `${SNAPSHOT_COLUMNS}${where} ORDER BY rowid DESC LIMIT 500`
}

function fetchTopics(db: Database, topics: string[]): string[] {
  const pre = topicPreFilter(topics)
  const rows = db.prepare(assertSingleStatement(prefilteredSql(topics))).all(pre?.params ?? {}) as Array<{
    id: string
    topic: string | null
  }>
  return rows
    .filter((row) => matchesGlob(topics, row.topic))
    .map((row) => row.id)
    .sort()
}

function seed(db: Database): void {
  const insert = db.prepare(
    "INSERT INTO messages(id, type, sender, recipient, kind, content, topic, ts) VALUES (?, 'notify', '@a', '@b', ?, 'x', ?, ?)",
  )
  insert.run("t1", "broadcast", "github:workflow:ci", 1)
  insert.run("t2", "broadcast", "github:workflow:release", 2)
  insert.run("t3", "broadcast", "github:workflows", 3)
  insert.run("t4", "broadcast", "health:cpu:critical", 4)
  insert.run("t5", "direct", null, 5)
  insert.run("t6", "event", "github:workflow:ci", 6)
}

describe("#44817 topic snapshots seek the topic index instead of paging every non-event row", () => {
  it("a literal topic is a SEARCH on the partial (topic, rowid) index", () => {
    const db = fresh()
    const pre = topicPreFilter(["github:workflow:ci"])!
    const rows = plan(db, prefilteredSql(["github:workflow:ci"]), pre.params)
    expect(rows.join(" | ")).toContain("USING INDEX idx_messages_topic_rowid_nonevent")
    expect(rows.filter((row) => /^SCAN messages\b/.test(row))).toEqual([])
    expect(rows.filter((row) => /TEMP B-TREE/.test(row))).toEqual([])
  })

  it("a trailing-star glob is a prefix seek and a multi-topic read stays seek-only", () => {
    const db = fresh()
    const glob = plan(db, prefilteredSql(["github:workflow:*"]), topicPreFilter(["github:workflow:*"])!.params)
    expect(glob.join(" | ")).toContain("USING INDEX idx_messages_topic_rowid_nonevent")
    expect(glob.filter((row) => /^SCAN messages\b/.test(row))).toEqual([])
    // SQLite's OR optimization refuses partial indexes, so a composed read seeks the older (topic, ts) index.
    const mixed = ["github:workflow:*", "health:cpu:critical"]
    const rows = plan(db, prefilteredSql(mixed), topicPreFilter(mixed)!.params)
    expect(rows.join(" | ")).toContain("MULTI-INDEX OR")
    expect(rows.filter((row) => /SEARCH messages USING INDEX/.test(row))).toHaveLength(2)
    expect(rows.filter((row) => /^SCAN messages\b/.test(row))).toEqual([])
  })

  it("the pre-filter never drops a row matchesGlob accepts, and the JS pass still decides", () => {
    const db = fresh()
    seed(db)
    const cases: string[][] = [
      ["github:workflow:*"],
      ["github:workflow:*", "health:cpu:critical"],
      ["github:workflow:ci"],
      ["github:workflow:ci", "github:workflow:release"],
      ["github:*:ci"],
      ["GITHUB:workflow:*"],
      ["github:workflow*"],
      ["no:such:topic:*"],
      ["*"],
      ["*:ci"],
    ]
    const all = db.prepare(assertSingleStatement(`${SNAPSHOT_COLUMNS} ORDER BY rowid`)).all() as Array<{
      id: string
      topic: string | null
    }>
    for (const topics of cases) {
      const expected = all
        .filter((row) => matchesGlob(topics, row.topic))
        .map((row) => row.id)
        .sort()
      expect(fetchTopics(db, topics), topics.join(",")).toEqual(expected)
    }
  })

  it("escapes GLOB metacharacters in a literal prefix", () => {
    expect(topicPreFilter(["a?b*"])?.params.$topicGlob0).toBe("a[?]b*")
    expect(topicPreFilter(["a[b*"])?.params.$topicGlob0).toBe("a[[]b*")
  })

  it("an unconstrained glob or empty prefix falls back to the unfiltered read", () => {
    expect(topicPreFilter(["*"])).toBeNull()
    expect(topicPreFilter(["*:ci"])).toBeNull()
  })
})
