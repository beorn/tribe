/** @failure A doc rows per worktree and kept removed projects' docs searchable forever (#29481). */
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { upsertContent } from "../../src/history/db-queries.ts"
import { initSchema } from "../../src/history/db-schema.ts"
import { indexProjectSources, pruneDocRowsForMissingProjects } from "../../src/history/indexer.ts"

describe("recall doc identity and removed-project prune (#29481)", () => {
  let tempDir: string
  let db: Database
  let origClaudeDir: string | undefined

  beforeEach(() => {
    tempDir = mkdtempSync(join(realpathSync(tmpdir()), "recall-doc-prune-"))
    origClaudeDir = process.env.CLAUDE_DIR
    process.env.CLAUDE_DIR = join(tempDir, "claude")
    mkdirSync(process.env.CLAUDE_DIR, { recursive: true })
    db = new Database(join(tempDir, "index.db"))
    initSchema(db)
  })

  afterEach(() => {
    db.close()
    if (origClaudeDir !== undefined) process.env.CLAUDE_DIR = origClaudeDir
    else delete process.env.CLAUDE_DIR
    safeRemoveSync(tempDir, { within: tmpdir() })
  })

  function git(directory: string, ...args: readonly string[]): string {
    const result = spawnSync(
      "git",
      ["-C", directory, "-c", "user.name=recall-test", "-c", "user.email=recall@test.invalid", ...args],
      { encoding: "utf8" },
    )
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
    return result.stdout
  }

  function makeRepo(name: string, doc: string): string {
    const root = join(tempDir, name)
    mkdirSync(join(root, "docs"), { recursive: true })
    writeFileSync(join(root, "docs", "a.md"), doc)
    git(root, "init", "-q")
    git(root, "add", "docs/a.md")
    git(root, "commit", "-q", "-m", "docs")
    return root
  }

  function docRows(): Array<{ source_id: string; project_path: string | null; content: string }> {
    return db
      .query("SELECT source_id, project_path, content FROM content WHERE content_type = 'doc' ORDER BY source_id")
      .all() as Array<{ source_id: string; project_path: string | null; content: string }>
  }

  test("a doc held by two worktrees is one row, at the repo's stable path", () => {
    const repo = makeRepo("repo", "# Doc\n\nshared copy\n")
    const worktree = join(tempDir, "repo-wt")
    git(repo, "worktree", "add", "-q", "-b", "task/wt", worktree)

    indexProjectSources(db, repo)
    indexProjectSources(db, worktree)

    const rows = docRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.content).toContain("shared copy")
    expect(rows[0]?.project_path).toBe(repo)
  })

  test("the same doc path in two different repositories stays two rows", () => {
    const first = makeRepo("first", "# Doc\n\nfirst repo\n")
    const second = makeRepo("second", "# Doc\n\nsecond repo\n")

    indexProjectSources(db, first)
    indexProjectSources(db, second)

    expect(docRows()).toHaveLength(2)
  })

  test("rows of a removed project are pruned with before/after counts", () => {
    const repo = makeRepo("gone", "# Doc\n\nvanished\n")
    indexProjectSources(db, repo)
    expect(docRows()).toHaveLength(1)

    rmSync(repo, { recursive: true, force: true })
    const prune = pruneDocRowsForMissingProjects(db)

    expect(prune).toMatchObject({ projectsChecked: 1, missingProjects: 1, rowsBefore: 1, rowsAfter: 0 })
    expect(docRows()).toHaveLength(0)
  })

  test("reindexing a repo drops the legacy per-worktree identity of the same doc", () => {
    const repo = makeRepo("legacy", "# Doc\n\ncurrent\n")
    const legacyId = `doc:${createHash("sha256").update(repo).digest("hex")}:docs/a.md`
    upsertContent(db, "doc", legacyId, repo, "Docs/a.md", "# Doc\n\nstale\n", Date.now())
    expect(docRows().map((row) => row.source_id)).toEqual([legacyId])

    indexProjectSources(db, repo)

    const rows = docRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.source_id).not.toBe(legacyId)
    expect(rows[0]?.content).toContain("current")
  })
})
