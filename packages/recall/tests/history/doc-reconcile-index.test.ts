/**
 * @failure the doc reconciliation after each project's doc walk reads every doc row of every project, so one
 *   recall-index run with 340 project roots spends ~68 s per root and never finishes its 1800 s budget (#37374)
 * @level l2
 * @consumer recall-index hab service (tools/hh-cli/recall-index.sh), nightly-sop recall-eval (#41770)
 * @testonly none
 *
 * Measured on the live store (2026-12-07): content holds 610,369 doc rows across 627 project roots, and
 * `SELECT source_id FROM content WHERE content_type = 'doc' AND project_path = ?` seeks idx_content_type alone,
 * then reads each doc row's table page to test project_path. Existing project-docs tests pass on that plan; none
 * reads it under the live statistics, whose sqlite_stat1 rates content_type as 1001 rows a key.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, test, vi } from "vitest"
import { initSchema } from "../../src/history/db-schema.ts"
import { indexProjectSources } from "../../src/history/indexer.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
})

/** The live store's content statistics (2026-12-07): the planner's view of the table the slow runs read. */
function installLiveStatistics(db: Database): void {
  db.exec("ANALYZE")
  db.exec("DELETE FROM sqlite_stat1")
  const row = db.prepare("INSERT INTO sqlite_stat1(tbl, idx, stat) VALUES ('content', ?, ?)")
  row.run("idx_content_type_source", "253789 1001 1")
  row.run("idx_content_timestamp", "253789 3")
  row.run("idx_content_project", "253789 2001")
  row.run("idx_content_source", "253789 1")
  row.run("idx_content_type", "253789 1001")
  db.exec("ANALYZE sqlite_schema")
}

/** The plan of the real reconciliation statement, captured from a real project-source index of one project. */
function reconcilePlan(db: Database, project: string): string {
  const query = vi.spyOn(db, "query")
  indexProjectSources(db, project)
  const sql = query.mock.calls
    .map(([text]) => String(text))
    .find((text) => text.includes("content_type = 'doc'") && text.includes("project_path"))
  query.mockRestore()
  if (sql === undefined) throw new Error("indexProjectSources ran no doc reconciliation query")
  const plan = db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`)).all("x") as { detail: string }[]
  return plan.map((step) => step.detail).join(" | ")
}

describe("doc reconciliation reads only its own project's doc rows (#37374)", () => {
  test("under the live statistics, the reconciliation seeks content_type and project_path in one covering index", () => {
    const project = mkdtempSync(join(realpathSync(tmpdir()), "recall-doc-reconcile-"))
    roots.push(project)
    mkdirSync(join(project, "docs"), { recursive: true })
    writeFileSync(join(project, "docs", "a.md"), "# A\n\nreconcile me\n")

    const db = new Database(":memory:")
    initSchema(db)
    installLiveStatistics(db)

    expect(reconcilePlan(db, project)).toMatch(/USING COVERING INDEX \S+ \(content_type=\? AND project_path=\?\)/)
    db.close()
  })

  test("an existing store gains the index only through a migrate: a reader is refused by name, never made to build it", () => {
    const db = new Database(":memory:")
    initSchema(db)
    db.exec("DROP INDEX idx_content_type_project")
    db.exec("PRAGMA user_version = 9")
    const hasIndex = () =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_content_type_project'").get() !==
      null

    expect(() => initSchema(db)).toThrow("Run 'recall index --migrate' to migrate the database.")
    expect(hasIndex()).toBe(false)

    initSchema(db, { allowMigration: true })
    expect(hasIndex()).toBe(true)
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(10)
    db.close()
  })

  // #41851: an old store with no content table yet (the witness fixtures' shape) must not be stamped v10 without the
  // index: on an existing store the migrations run before SCHEMA, so a v10 that skips the missing table leaves SCHEMA
  // to create content afterwards with no idx_content_type_project, and no later open ever builds it.
  test("a store migrated before it has a content table still ends at v10 with the index", () => {
    const db = new Database(":memory:")
    initSchema(db)
    db.exec("DROP TABLE content_fts")
    db.exec("DROP TABLE content")
    db.exec("PRAGMA user_version = 9")
    const has = (type: string, name: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) !== null
    expect(has("table", "content")).toBe(false)

    initSchema(db, { allowMigration: true })
    expect(has("table", "content")).toBe(true)
    expect(has("index", "idx_content_type_project")).toBe(true)
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(10)
    db.close()
  })
})
