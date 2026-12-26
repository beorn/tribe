/** @failure A prune must leave the FTS index exact, atomically, without rebuilding all of it (40965, 40973). */
import { assertSingleStatement } from "@bearly/sqlite"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { SCHEMA } from "../../src/history/db-schema"

const { isRecallIgnored, pruneIgnoredSessions, pruneOldSessions } = await import("../../src/history/indexer")

const CUTOFF = 5

const TARGET = "target-session"
const NEIGHBOR = "neighbor-session"
const TARGET_TOKEN = "targetneedle"
const NEIGHBOR_TOKEN = "neighborneedle"

let root: string
let db: Database

function seed(sessionId: string, token: string, count: number, dir: string, updatedAt = 1): string {
  const jsonl = join(dir, `${sessionId}.jsonl`)
  writeFileSync(jsonl, "")
  db.prepare(
    "INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(sessionId, dir, jsonl, 1, updatedAt, count)
  for (let i = 0; i < count; i++) {
    db.prepare("INSERT INTO messages (uuid, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)").run(
      `${sessionId}-${i}`,
      sessionId,
      "assistant",
      `${token} row ${i}`,
      i,
    )
  }
  db.prepare(
    "INSERT INTO writes (session_id, session_file, tool_use_id, timestamp, file_path, content_hash, content_size) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(sessionId, jsonl, "t1", "1", "f", "h", 1)
  return jsonl
}

const matches = (token: string) =>
  (db.prepare("SELECT COUNT(*) c FROM messages_fts WHERE messages_fts MATCH ?").get(token) as { c: number }).c
const rows = (table: string) =>
  (db.prepare(assertSingleStatement(`SELECT COUNT(*) c FROM ${table}`)).get() as { c: number }).c
const ftsIntegrity = () => db.run("INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1)")

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "recall-prune-")))
  vi.stubEnv("CLAUDE_DIR", root)
  db = new Database(":memory:")
  for (const sql of SCHEMA) db.run(assertSingleStatement(sql))
  seed(TARGET, TARGET_TOKEN, 7, root)
  seed(NEIGHBOR, NEIGHBOR_TOKEN, 3, root, CUTOFF)
  writeFileSync(join(root, ".recall-ignore"), `${join(root, `${TARGET}.jsonl`)}\n`)
})

afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
})

describe.each([
  ["an ignored session", (kept?: Set<string>) => pruneIgnoredSessions(db, kept)],
  ["an aged session", (kept?: Set<string>) => pruneOldSessions(db, CUTOFF, kept)],
])("pruning %s", (_what, prune) => {
  test("deletes exactly that session, keeps the neighbor, and leaves FTS exact", () => {
    expect(matches(TARGET_TOKEN)).toBe(7)
    const result = prune()

    expect(result).toEqual({ sessions: 1, messages: 7, writes: 1 })
    expect(matches(TARGET_TOKEN)).toBe(0)
    expect(matches(NEIGHBOR_TOKEN)).toBe(3)
    expect(rows("sessions")).toBe(1)
    expect(rows("messages")).toBe(3)
    expect(rows("writes")).toBe(1)
    expect(() => ftsIntegrity()).not.toThrow()
    expect((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok")
  })

  test("a failure between the deletes rolls the whole prune back, FTS included", () => {
    db.run(
      assertSingleStatement(`CREATE TRIGGER refuse_sessions BEFORE DELETE ON sessions WHEN old.id = '${TARGET}'
            BEGIN SELECT RAISE(ABORT, 'boom'); END`),
    )

    expect(() => prune()).toThrow(/boom/)
    expect(matches(TARGET_TOKEN)).toBe(7)
    expect(matches(NEIGHBOR_TOKEN)).toBe(3)
    expect(rows("messages")).toBe(10)
    expect(rows("sessions")).toBe(2)
    expect(() => ftsIntegrity()).not.toThrow()
  })

  test("a failure that ends the whole transaction keeps its own reason", () => {
    db.run("CREATE TRIGGER end_all BEFORE DELETE ON sessions BEGIN SELECT RAISE(ROLLBACK, 'the real reason'); END")

    expect(() => prune()).toThrow(/the real reason/)
    expect(rows("messages")).toBe(10)
  })

  test("refuses before any delete when the schema cannot maintain FTS", () => {
    db.run("DROP TRIGGER messages_ad")

    expect(() => prune()).toThrow(/messages_ad trigger does not maintain messages_fts/)
    expect(matches(TARGET_TOKEN)).toBe(7)
    expect(rows("messages")).toBe(10)
    expect(rows("sessions")).toBe(2)
  })

  test("does not rebuild the whole word table", () => {
    const ONLY_A_REBUILD_REMOVES = "strayneedle"
    db.prepare("INSERT INTO messages_fts(rowid, content) VALUES (?, ?)").run(999, ONLY_A_REBUILD_REMOVES)

    expect(prune().sessions).toBe(1)
    expect(matches(ONLY_A_REBUILD_REMOVES)).toBe(1)
  })

  test("a protected session is kept", () => {
    const result = prune(new Set([TARGET]))

    expect(result).toEqual({ sessions: 0, messages: 0, writes: 0 })
    expect(matches(TARGET_TOKEN)).toBe(7)
    expect(rows("sessions")).toBe(2)
  })
})

test("an ignore list written at the same moment in another folder isn't taken for this folder's", () => {
  const moment = new Date()
  utimesSync(join(root, ".recall-ignore"), moment, moment)
  expect(isRecallIgnored(join(root, `${TARGET}.jsonl`))).toBe(true)

  const other = realpathSync(mkdtempSync(join(tmpdir(), "recall-prune-")))
  writeFileSync(join(other, ".recall-ignore"), `${join(other, "hidden.jsonl")}\n`)
  utimesSync(join(other, ".recall-ignore"), moment, moment)
  vi.stubEnv("CLAUDE_DIR", other)

  expect(isRecallIgnored(join(other, "hidden.jsonl"))).toBe(true)
})

describe("the ordinary index run", () => {
  test("drops a session older than the window from the search and keeps a recent one", async () => {
    const { INDEX_WINDOW_MS, rebuildIndex } = await import("../../src/history/indexer")
    vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
    vi.stubEnv("RECALL_PROFILE_ROOTS", "off")
    mkdirSync(join(root, "projects"), { recursive: true })
    seed("just-aged", "agedneedle", 4, root, Date.now() - INDEX_WINDOW_MS - 60_000)
    seed("recent", "recentneedle", 2, root, Date.now() - INDEX_WINDOW_MS + 60_000)

    await rebuildIndex(db, { incremental: true })

    expect(matches("agedneedle")).toBe(0)
    expect(matches("recentneedle")).toBe(2)
    expect(() => ftsIntegrity()).not.toThrow()
  })
})

describe("indexer discovery with an exact ignore entry", () => {
  const QUARANTINED = "0123abcd-0000-4000-8000-000000000001"
  const NEIGHBOR = "0123abcd-0000-4000-8000-000000000002"
  const SIBLING = "0123abcd-0000-4000-8000-000000000001-mutated"
  const record = (sessionId: string, text: string) =>
    JSON.stringify({ sessionId, type: "user", message: { content: text }, timestamp: "2026-12-05T12:00:00.000Z" }) +
    "\n"

  test("the discovery pass never yields the ignored source, and neighbors index and append normally", async () => {
    const { findSessionFiles, indexSessionFile } = await import("../../src/history/indexer")
    const projects = join(root, "projects", "test-proj")
    mkdirSync(projects, { recursive: true })
    const quarantinedFile = join(projects, `${QUARANTINED}.jsonl`)
    const siblingFile = join(projects, `${SIBLING}.jsonl`)
    const neighborFile = join(projects, `${NEIGHBOR}.jsonl`)
    const QUARANTINED_MARKER = "quarantinedmarker"
    writeFileSync(quarantinedFile, record(QUARANTINED, `${QUARANTINED_MARKER} must never be indexed`))
    writeFileSync(siblingFile, record(SIBLING, "siblingmarker stays indexable"))
    writeFileSync(neighborFile, record(NEIGHBOR, "neighbormarker stays indexable"))
    writeFileSync(join(root, ".recall-ignore"), `${quarantinedFile}\n`)

    // The timer's pass indexes exactly what findSessionFiles yields (explicit --path bypasses this gate).
    const discovered: string[] = []
    for await (const file of findSessionFiles(join(root, "projects"))) discovered.push(file)
    expect(discovered).toHaveLength(2)
    expect(discovered).not.toContain(quarantinedFile)
    expect(discovered).toContain(neighborFile)
    expect(discovered).toContain(siblingFile)

    for (const file of discovered) await indexSessionFile(db, file, { incremental: true })
    expect(matches(QUARANTINED_MARKER)).toBe(0)
    expect((db.prepare("SELECT COUNT(*) c FROM sessions WHERE id = ?").get(QUARANTINED) as any).c).toBe(0)
    const baselineMessages = rows("messages")
    const baselineSessions = rows("sessions")
    expect(baselineMessages).toBeGreaterThan(0)
    expect(baselineSessions).toBeGreaterThan(0)

    // Append/update holds for a retained session while the ignored source stays out.
    writeFileSync(neighborFile, record(NEIGHBOR, "neighbormarker stays indexable") + record(NEIGHBOR, "appendedmarker"))
    await indexSessionFile(db, neighborFile, { incremental: true })
    expect(matches("appendedmarker")).toBe(1)
    expect(matches(QUARANTINED_MARKER)).toBe(0)
    expect((db.prepare("SELECT COUNT(*) c FROM sessions WHERE id LIKE ?").get(QUARANTINED) as any).c).toBe(0)
    expect(rows("sessions")).toBe(baselineSessions)
    expect(rows("messages")).toBeGreaterThan(baselineMessages)
  })
})
