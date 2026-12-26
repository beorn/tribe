/** @failure Failed or competing rebuilds publish fresh Recall evidence (23189). */
import { Glob } from "bun"
import { Database } from "bun:sqlite"
import { tryAcquireFlock } from "@bearly/flock"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

const corpus = vi.hoisted(() => ({
  projects: "",
  vaultDb: null as string | null,
  plans: [] as string[],
  todos: [] as string[],
  legacyEntries: [] as Array<{ sessionId: string; summary: string; firstPrompt: string }>,
}))
vi.mock("../../src/history/db", async (original) => ({
  ...(await original<typeof import("../../src/history/db")>()),
  get PROJECTS_DIR() {
    return corpus.projects
  },
  getAllSessionEntries: () => corpus.legacyEntries,
  findPlanFiles: () => corpus.plans,
  findTodoFiles: () => corpus.todos,
}))

// The command owns the vault embed-phase clock and reporting; refresh behavior stays in its own fixture suites.
vi.mock("../../src/history/vault-fts.ts", async (original) => ({
  ...(await original<typeof import("../../src/history/vault-fts.ts")>()),
  getVaultDbPath: () => corpus.vaultDb,
}))
vi.mock("../../src/history/vault-embed-index.ts", () => ({ runVaultEmbedPass: vi.fn(), runVaultEmbedSeed: vi.fn() }))
const { runVaultEmbedPass } = await import("../../src/history/vault-embed-index.ts")

const { rebuildIndex, indexProjectSources, indexSessionFile } = await import("../../src/history/indexer")
const { cmdIndex, RECALL_INDEX_BUSY_EXIT } = await import("../../src/lib/sessions")
const { ensureProjectSourcesIndexed, ProjectSourcesBusyError } = await import("../../src/history/project-sources")
const { closeDb, getDb, initSchema, getIndexMeta, setIndexMeta } = await import("../../src/history/db")
const { readIndexFreshness } = await import("../../src/lib/search")
let root: string
let db: Database
let dbPath: string

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "recall-refresh-"))
  corpus.vaultDb = null
  vi.mocked(runVaultEmbedPass).mockReset()
  corpus.projects = join(root, "projects")
  mkdirSync(corpus.projects)
  corpus.plans = []
  corpus.todos = []
  corpus.legacyEntries = []
  dbPath = join(root, "index.db")
  writeFileSync(dbPath, "", { mode: 0o600 })
  db = new Database(dbPath)
  initSchema(db)
  setIndexMeta(db, "last_rebuild", new Date().toISOString())
  vi.stubEnv("RECALL_DB_PATH", dbPath)
  vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
  vi.spyOn(console, "log").mockImplementation(() => {})
})

afterEach(() => {
  closeDb()
  db.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  process.exitCode = 0
  safeRemoveSync(root, { within: realpathSync(tmpdir()) })
})

describe("Recall refresh completion", () => {
  /** @failure A transcript longer than the old shared window left the vault embed pass with no time, so the scheduled index embedded nothing. */
  test.each([15_000, 45_002, 65_487])(
    "vault embed pass gets a fresh 240s budget after %i ms of transcripts",
    async (transcriptMs) => {
      corpus.vaultDb = dbPath
      vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(transcriptMs)
      vi.mocked(runVaultEmbedPass).mockImplementation(async ({ timeLeftMs }) => {
        expect(timeLeftMs()).toBe(240_000)
        vi.spyOn(Date, "now").mockReturnValue(transcriptMs + 1_000)
        expect(timeLeftMs()).toBe(239_000)
        return {
          generation: 1,
          published: true,
          documents: 280,
          coveredDocuments: 5,
          embeddedDocuments: 0,
          embeddedChunks: 0,
          reusedChunks: 0,
          uncovered: { "refresh budget spent before this document": 275 },
          stoppedEarly: true,
          tooLarge: { documents: 0, largestChunks: 0 },
          msPerChunk: { first: null, steadyMedian: null },
        }
      })
      await cmdIndex({ incremental: true })
      expect(runVaultEmbedPass).toHaveBeenCalledOnce()
      const output = vi.mocked(console.log).mock.calls.flat().join("\n")
      expect(output).toContain(`transcript phase ${transcriptMs} ms; embed window remaining 240000 ms`)
      expect(output).toContain("0 chunks embedded")
      expect(output).toContain("275 uncovered")
      expect(output).not.toContain("embed window spent before embedding started")
    },
  )

  /** @failure The embed phase still took its full 240s window after a long transcript phase, so the
   *  recall-index wrapper's 600s timeout killed the run (exit 124) instead of the index ending with a report. */
  test.each([
    { transcriptMs: 500_000, windowMs: 100_000, timeLeftMs: 100_000 },
    { transcriptMs: 620_000, windowMs: 0, timeLeftMs: -20_000 },
  ])(
    "a 600s run budget leaves the embed pass $windowMs ms after a $transcriptMs ms transcript phase",
    async ({ transcriptMs, windowMs, timeLeftMs: expectedTimeLeftMs }) => {
      corpus.vaultDb = dbPath
      vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(transcriptMs)
      vi.mocked(runVaultEmbedPass).mockImplementation(async ({ timeLeftMs }) => {
        expect(timeLeftMs()).toBe(expectedTimeLeftMs)
        return {
          generation: 1,
          published: false,
          documents: 280,
          coveredDocuments: 0,
          embeddedDocuments: 0,
          embeddedChunks: 0,
          reusedChunks: 0,
          uncovered: { "run budget spent": 280 },
          stoppedEarly: true,
          tooLarge: { documents: 0, largestChunks: 0 },
          msPerChunk: { first: null, steadyMedian: null },
        }
      })
      await cmdIndex({ incremental: true, runBudgetMs: 600_000 })
      expect(runVaultEmbedPass).toHaveBeenCalledOnce()
      const output = vi.mocked(console.log).mock.calls.flat().join("\n")
      expect(output).toContain(
        `transcript phase ${transcriptMs} ms; embed window remaining ${windowMs} ms (rest of the run budget)`,
      )
    },
  )

  /** @failure #41637: transcript phase ignored --run-budget-ms and was killed by wrapper timeout (exit 124) instead of stopping cleanly, committing progress, and printing a loud partial line. */
  test("transcript phase stops at a tiny run budget, commits indexed files, prints loud partial line with exit 0, and resumes next run", async () => {
    const projectDir = join(corpus.projects, "budget-proj")
    mkdirSync(projectDir, { recursive: true })
    const prior = "2026-01-01T00:00:00.000Z"
    setIndexMeta(db, "last_rebuild", prior)
    const base = Date.now()
    for (const id of ["sess-budget-1", "sess-budget-2", "sess-budget-3"]) {
      const content =
        JSON.stringify({
          sessionId: id,
          type: "user",
          message: { content: `hello from ${id}` },
          timestamp: new Date(base).toISOString(),
        }) + "\n"
      writeFileSync(join(projectDir, `${id}.jsonl`), content)
    }

    // Advance the clock past the 100 ms budget as soon as the first file enters indexSessionFile (savepoint creation).
    let nowCalls = 0
    vi.spyOn(Date, "now").mockImplementation(() => {
      nowCalls++
      return nowCalls <= 7 ? base : base + 500
    })

    await cmdIndex({ incremental: true, runBudgetMs: 100 })
    expect(process.exitCode).toBe(0)

    const output = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(output).toContain(
      "PARTIAL (stopped at run budget in claude phase): 1 files, 1 messages indexed; 2 files left; resumes next run",
    )
    expect(output).not.toContain("✓ Indexed content:")

    // The 1 file indexed before budget expiry is durably committed, while last_rebuild stays at prior until complete.
    const committedSessions = db.prepare("SELECT id FROM sessions ORDER BY id").all() as Array<{ id: string }>
    expect(committedSessions).toHaveLength(1)
    expect(getIndexMeta(db, "last_rebuild")).toBe(prior)

    // Next incremental run with normal clock resumes, skips the already-committed file, and finishes the remaining 2.
    vi.restoreAllMocks()
    vi.spyOn(console, "log").mockImplementation(() => {})
    await cmdIndex({ incremental: true })
    expect(process.exitCode).toBe(0)
    const allSessions = db.prepare("SELECT id FROM sessions ORDER BY id").all() as Array<{ id: string }>
    expect(allSessions).toHaveLength(3)
    expect(getIndexMeta(db, "last_rebuild")).not.toBe(prior)
    const resumedOutput = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(resumedOutput).toContain("✓ Indexed content:")
  })

  /** @failure #41637: a budgeted timer run failed immediately on transient index lock contention instead of waiting within its budget. */
  test("budgeted index waits for a transient active writer within its run budget and succeeds", async () => {
    const projectDir = join(corpus.projects, "wait-proj")
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(
      join(projectDir, "sess-wait-1.jsonl"),
      JSON.stringify({
        sessionId: "sess-wait-1",
        type: "user",
        message: { content: "indexed after waiting for active writer" },
        timestamp: new Date().toISOString(),
      }) + "\n",
    )
    const lock = tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`, {
      body: JSON.stringify({ startedAt: Date.now() }),
    })
    expect(lock).not.toBeNull()
    const timer = setTimeout(() => {
      lock![Symbol.dispose]()
    }, 30)
    try {
      await cmdIndex({ incremental: true, runBudgetMs: 5_000, lockWaitPollMs: 10 })
    } finally {
      clearTimeout(timer)
      lock![Symbol.dispose]()
    }
    expect(process.exitCode).toBe(0)
    const output = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(output).toContain("Waited")
    expect(output).toContain("✓ Indexed content:")
    expect((db.prepare("SELECT id FROM sessions").all() as Array<{ id: string }>).map((r) => r.id)).toEqual([
      "sess-wait-1",
    ])
  })

  /** @failure #41637: a concurrent busy refusal past budget was not labeled skipped-because-busy distinctly from an index failure. */
  test("busy writer past the run budget reports skipped-because-busy with exit 4 without mutating last_rebuild", async () => {
    const marker = getIndexMeta(db, "last_rebuild")
    using lock = tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`, {
      body: JSON.stringify({ startedAt: Date.now() }),
    })
    expect(lock).not.toBeNull()
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    await cmdIndex({ incremental: true, runBudgetMs: 25, lockWaitPollMs: 10 })
    expect(process.exitCode).toBe(RECALL_INDEX_BUSY_EXIT)
    const stderrText = err.mock.calls.flat().join(" ")
    expect(stderrText).toContain("skipped-because-busy")
    expect(stderrText).toContain("already active")
    expect(getIndexMeta(db, "last_rebuild")).toBe(marker)
  })

  /** @failure Diagnostic metadata failed after publishing a fresh success marker. */
  test.each(["last_codex_failures", "last_codex_reason_counts"])(
    "%s write failure preserves the prior successful rebuild marker",
    async (key) => {
      const prior = "2000-01-01T00:00:00.000Z"
      setIndexMeta(db, "last_rebuild", prior)
      if (key === "last_codex_failures") {
        db.exec(`CREATE TRIGGER refuse_diagnostic_metadata BEFORE INSERT ON index_meta
          WHEN NEW.key = 'last_codex_failures' BEGIN SELECT RAISE(ABORT, 'diagnostic metadata write failed'); END`)
      } else {
        db.exec(`CREATE TRIGGER refuse_diagnostic_metadata BEFORE INSERT ON index_meta
          WHEN NEW.key = 'last_codex_reason_counts' BEGIN SELECT RAISE(ABORT, 'diagnostic metadata write failed'); END`)
      }

      await expect(rebuildIndex(db, { incremental: true })).rejects.toThrow("diagnostic metadata write failed")
      expect(getIndexMeta(db, "last_rebuild")).toBe(prior)
    },
  )

  /** @failure Explicit Claude-only rebuilds required Ag and could prune excluded provider history (26469). */
  test.each(["full", "incremental"] as const)(
    "explicit provider exclusion needs no Ag and retains all provider rows in %s mode",
    async (mode) => {
      vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
      vi.stubEnv("AG_BIN", join(root, "absent-ag"))
      vi.stubEnv("CLAUDE_DIR", root)
      writeFileSync(join(root, ".recall-ignore"), "**/*-missing.jsonl\n")
      vi.spyOn(console, "warn").mockImplementation(() => {})
      for (const provider of ["codex", "grok", "agy"]) {
        db.prepare(
          "INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(`${provider}:retained`, root, join(root, `${provider}-missing.jsonl`), 1, 1, 1)
        db.prepare("INSERT INTO messages (uuid, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)").run(
          `${provider}:message`,
          `${provider}:retained`,
          "user",
          `${provider} retained history`,
          1,
        )
      }
      const result = await rebuildIndex(db, { full: mode === "full", incremental: mode === "incremental" })
      expect(db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([
        { id: "agy:retained" },
        { id: "codex:retained" },
        { id: "grok:retained" },
      ])
      expect(db.prepare("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'retained'").get()).toEqual({
        n: 3,
      })
      expect(result.codexFailures).toEqual([
        expect.objectContaining({
          kind: "skipped",
          reason:
            "RECALL_SKIP_PROVIDER_TRANSCRIPTS=1: excluded codex, grok, agy catalog/export; existing provider rows retained",
        }),
      ])
      const providerPath = join(root, "provider-transcript.jsonl")
      writeFileSync(providerPath, JSON.stringify({ type: "session_meta", payload: { id: "native" } }) + "\n")
      await expect(rebuildIndex(db, { path: providerPath })).rejects.toThrow(
        `Provider transcript path ${providerPath} is excluded by RECALL_SKIP_PROVIDER_TRANSCRIPTS=1`,
      )
    },
  )

  test("preserves prior success timestamp and stamps run_started_at on run start (B3)", async () => {
    db.exec("CREATE TRIGGER refuse_prune BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'prune failed'); END")
    db.prepare(
      "INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("old", root, "old.jsonl", 1, 1, 1)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const prior = getIndexMeta(db, "last_rebuild")
    await expect(rebuildIndex(db, { incremental: true })).rejects.toThrow("prune failed")
    // B3: last_rebuild is never blanked during runs (25104, 25158 B3)
    expect(getIndexMeta(db, "last_rebuild")).toBe(prior)
    expect(getIndexMeta(db, "run_started_at")).toBeDefined()
    expect(warn.mock.calls.flat().join(" ")).toContain("1 legacy session(s) have relative paths")
  })

  test("a missing required session root cannot become a fresh empty corpus", async () => {
    corpus.projects = join(root, "missing-projects")
    const prior = getIndexMeta(db, "last_rebuild")
    await expect(rebuildIndex(db, { incremental: true })).rejects.toThrow(corpus.projects)
    expect(getIndexMeta(db, "last_rebuild")).toBe(prior)
  })

  test("an explicitly requested missing project cannot publish success", async () => {
    const missingProject = join(root, "missing-project")
    const prior = getIndexMeta(db, "last_rebuild")
    await expect(rebuildIndex(db, { incremental: true, projectRoot: missingProject })).rejects.toThrow(missingProject)
    expect(getIndexMeta(db, "last_rebuild")).toBe(prior)
  })

  /** @failure A deleted worktree's docs stayed searchable forever, one copy per dead path (45130). */
  test("an index pass drops doc rows whose project path no longer exists", async () => {
    const container = join(root, "container")
    mkdirSync(join(container, "docs"), { recursive: true })
    execFileSync("git", ["init", "-q", container])
    writeFileSync(join(container, "docs", "guide.md"), "# Container guide\n\ncontainerguideword body\n")
    const alive = join(container, "alive-project")
    const dead = join(container, "dead-project")
    for (const [dir, word] of [
      [alive, "aliveword"],
      [dead, "deadword"],
    ] as const) {
      mkdirSync(join(dir, "docs"), { recursive: true })
      writeFileSync(join(dir, "docs", "README.md"), `# ${word}\n\n${word} body\n`)
      execFileSync("git", ["init", "-q", dir])
    }
    writeFileSync(join(dead, "AGENTS.md"), "deadinstructions")
    expect(indexProjectSources(db, alive).docs).toBe(1)
    expect(indexProjectSources(db, dead)).toMatchObject({ docs: 1, claudeMd: 1 })
    expect(getIndexMeta(db, `container-root:${alive}`)).toBe(container)
    const other = join(container, "other-project")
    mkdirSync(other, { recursive: true })
    db.prepare(
      "INSERT INTO content (content_type, source_id, project_path, title, content, timestamp) VALUES ('doc', ?, ?, 'stale guide', 'stale', 0)",
    ).run(`doc:container:${createHash("sha256").update(other).digest("hex")}:docs/guide.md`, other)
    expect(indexProjectSources(db, alive).docs).toBe(0)
    expect(db.prepare("SELECT COUNT(*) AS n FROM content WHERE source_id LIKE 'doc:container:%'").get()).toEqual({
      n: 0,
    })
    expect(indexProjectSources(db, container).docs).toBe(1)
    const mapped = getIndexMeta(db, `container-root:${alive}`) ?? ""
    expect(
      db.prepare("SELECT project_path, title FROM content WHERE content_type = 'doc' AND project_path = ?").all(mapped),
    ).toEqual([{ project_path: container, title: "Container guide" }])
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM content_fts WHERE content_fts MATCH ? AND rowid IN (SELECT id FROM content WHERE project_path = ?)",
        )
        .get("containerguideword", mapped),
    ).toEqual({ n: 1 })
    safeRemoveSync(dead, { within: realpathSync(tmpdir()) })

    const result = await rebuildIndex(db, { incremental: true })

    expect(result.removedProjectDocs).toEqual({ paths: 1, rows: 2 })
    expect(db.prepare("SELECT * FROM content WHERE content_type = 'claude_md'").all()).toEqual([])
    expect(db.prepare("SELECT * FROM index_meta WHERE key LIKE 'mtime:claude_md:%'").all()).toEqual([])
    expect(db.prepare("SELECT project_path, title FROM content WHERE content_type = 'doc' ORDER BY 1").all()).toEqual([
      { project_path: container, title: "Container guide" },
      { project_path: alive, title: "aliveword" },
    ])
    expect(db.prepare("SELECT title FROM content_fts WHERE content_fts MATCH ?").all("deadword")).toEqual([])
    expect(db.prepare("SELECT COUNT(*) AS n FROM index_meta WHERE key LIKE 'mtime:doc:%'").get()).toEqual({ n: 2 })
  })

  test("the operator's own Telegram messages are searchable one row each, never a bot's (#47327)", () => {
    const container = join(root, "tg"),
      inbox = join(container, "main.hab/channels/telegram")
    for (const dir of [inbox, join(container, "app")]) mkdirSync(dir, { recursive: true })
    for (const dir of [container, join(container, "app")]) execFileSync("git", ["init", "-q", dir])
    const row = (id: number, isBot: boolean, text: string, chat = 1) =>
      JSON.stringify({
        update: { message: { message_id: id, date: 1797362123, from: { is_bot: isBot }, chat: { id: chat }, text } },
      })
    writeFileSync(
      join(inbox, "inbound.jsonl"),
      [
        row(31073, false, "reach into web apps while pointing"),
        row(31074, true, "pointing bot echo"),
        row(31073, false, "pointing in the group", -100),
        '{"update":',
      ].join("\n"),
    )
    expect(indexProjectSources(db, join(container, "app")).docs).toBe(2)
    expect(
      db
        .prepare("SELECT c.title FROM content_fts f JOIN content c ON c.id = f.rowid WHERE content_fts MATCH ?")
        .all("pointing"),
    ).toEqual([{ title: "Operator Telegram 31073 · 2026-12-15" }, { title: "Operator Telegram 31073 · 2026-12-15" }])
  })

  /** @failure Retired Claude session sources silently repopulated dead content types. */
  test("legacy session sources do not write retired content types", async () => {
    corpus.legacyEntries = [{ sessionId: "legacy", summary: "legacy needle", firstPrompt: "legacy needle" }]
    const plan = join(root, "legacy-plan.md")
    const todo = join(root, "legacy-todo.json")
    writeFileSync(plan, "# Legacy plan\nlegacy needle")
    writeFileSync(todo, JSON.stringify([{ status: "pending", content: "legacy needle" }]))
    corpus.plans = [plan]
    corpus.todos = [todo]

    await rebuildIndex(db, { incremental: true })
    const rows = db.prepare("SELECT content_type FROM content ORDER BY content_type").all()
    expect(rows).toEqual([])
  })

  test("completion is published after every other metadata write", async () => {
    db.exec(
      "CREATE TRIGGER refuse_meta BEFORE INSERT ON index_meta WHEN NEW.key = 'total_files' BEGIN SELECT RAISE(ABORT, 'metadata failed'); END",
    )
    const prior = getIndexMeta(db, "last_rebuild")
    await expect(rebuildIndex(db, { incremental: true })).rejects.toThrow("metadata failed")
    expect(getIndexMeta(db, "last_rebuild")).toBe(prior)
  })

  test("an empty existing corpus succeeds after an earlier failed attempt", async () => {
    setIndexMeta(db, "last_rebuild", "")
    const result = await rebuildIndex(db, { incremental: true })
    expect(result.files).toBe(0)
    expect(Number.isFinite(Date.parse(getIndexMeta(db, "last_rebuild")!))).toBe(true)
  })

  test("competing full/project requests report contention without mutating the index", async () => {
    const marker = getIndexMeta(db, "last_rebuild")
    using lock = tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`, {
      body: JSON.stringify({ startedAt: Date.now() }),
    })
    expect(lock).not.toBeNull()
    const out = vi.spyOn(console, "log").mockImplementation(() => {})
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    await cmdIndex({ projectRoot: root })
    expect(process.exitCode).toBe(RECALL_INDEX_BUSY_EXIT)
    expect(err.mock.calls.flat().join(" ")).toContain("already active")
    expect(out).not.toHaveBeenCalled()
    expect(getIndexMeta(db, "last_rebuild")).toBe(marker)
  })

  test("a database symlink cannot bypass a competing writer", async () => {
    const alias = join(root, "alias.db")
    symlinkSync(dbPath, alias)
    vi.stubEnv("RECALL_DB_PATH", alias)
    using lock = tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`, {
      body: JSON.stringify({ startedAt: Date.now() }),
    })
    expect(lock).not.toBeNull()
    vi.spyOn(console, "error").mockImplementation(() => {})
    await cmdIndex({ incremental: true })
    expect(process.exitCode).toBe(4)
  })

  test("the exported project-source helper cannot bypass the active writer", () => {
    vi.stubEnv("CLAUDE_PROJECT_DIR", root)
    const marker = getIndexMeta(db, "last_rebuild")
    using lock = tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`, {
      body: JSON.stringify({ startedAt: Date.now() }),
    })
    expect(lock).not.toBeNull()
    expect(() => ensureProjectSourcesIndexed()).toThrow("already active")
    expect(getIndexMeta(db, "last_rebuild")).toBe(marker)
  })

  test("the project-source helper never waits on another connection's write lock (25071)", () => {
    vi.stubEnv("CLAUDE_PROJECT_DIR", root)
    getDb() // opened (WAL, schema) before the lock, as the live DB always is
    const marker = getIndexMeta(db, "last_rebuild")
    const holder = new Database(dbPath)
    holder.run("BEGIN IMMEDIATE")
    try {
      const start = performance.now()
      expect(() => ensureProjectSourcesIndexed()).toThrow(ProjectSourcesBusyError)
      expect(performance.now() - start).toBeLessThan(1000)
    } finally {
      holder.run("ROLLBACK")
      holder.close()
    }
    expect(getIndexMeta(db, "last_rebuild")).toBe(marker)
  })

  test("a project-source-only refresh retains the older session completion timestamp", () => {
    vi.stubEnv("CLAUDE_PROJECT_DIR", root)
    const marker = new Date(Date.now() - 60 * 60_000).toISOString()
    setIndexMeta(db, "last_rebuild", marker)
    ensureProjectSourcesIndexed()
    expect(getIndexMeta(db, "last_rebuild")).toBe(marker)
  })

  test("the actual CLI preserves the contention exit without running a second index", async () => {
    using lock = tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`, {
      body: JSON.stringify({ startedAt: Date.now() }),
    })
    expect(lock).not.toBeNull()
    const child = Bun.spawn(
      [process.execPath, fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), "index", "--incremental"],
      { env: { ...process.env, RECALL_DB_PATH: dbPath }, stdout: "pipe", stderr: "pipe" },
    )
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(exit).toBe(4)
    expect(stdout).toBe("")
    expect(stderr).toContain("already active")
  })

  test("a failed index command releases its writer lock for a later attempt", async () => {
    const source = corpus.projects
    corpus.projects = join(root, "missing-projects")
    const prior = getIndexMeta(db, "last_rebuild")
    await expect(cmdIndex({ incremental: true })).rejects.toThrow(corpus.projects)
    expect(getIndexMeta(db, "last_rebuild")).toBe(prior)
    corpus.projects = source
    await cmdIndex({ incremental: true })
    expect(Number.isFinite(Date.parse(getIndexMeta(db, "last_rebuild")!))).toBe(true)
  })

  test("a writer exceeding the refresh budget is a failure, not endless reported contention", async () => {
    using lock = tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`, {
      body: JSON.stringify({ startedAt: Date.now() - 31 * 60_000 }),
    })
    expect(lock).not.toBeNull()
    await expect(cmdIndex({ incremental: true })).rejects.toThrow("exceeded")
    expect(process.exitCode).not.toBe(4)
  })

  test("SIGKILL releases a held writer without restoring its invalidated completion marker", async () => {
    // Exercise the kernel/SQLite boundary in a separate process. The tests
    // above prove the indexer performs this invalidation before corpus writes.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
      import { Database } from "bun:sqlite";
      import { tryAcquireFlock } from "@bearly/flock";
      import { realpathSync } from "node:fs";
      const file = process.argv.at(-1);
      using lock = tryAcquireFlock(realpathSync(file) + ".rebuild.lock", { body: JSON.stringify({ startedAt: Date.now() }) });
      if (!lock) throw new Error("fixture writer could not acquire lock");
      const db = new Database(file);
      db.query("UPDATE index_meta SET value = '' WHERE key = 'last_rebuild'").run();
      db.close();
      console.log("invalidated-and-held");
      await new Promise(() => {});
    `,
        dbPath,
      ],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    let stderr = ""
    child.stderr!.on("data", (chunk) => {
      stderr += String(chunk)
    })
    // close waits for stderr to drain as well as for the child to be reaped.
    const exited = once(child, "close")
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        reject(new Error(`fixture writer exceeded 2000ms; stderr: ${stderr || "<empty>"}`))
      }, 2000)
    })
    try {
      const [chunk] = await Promise.race([
        once(child.stdout!, "data"),
        exited.then(([code, signal]) => {
          throw new Error(
            `fixture writer exited before holding its lock (code=${code}, signal=${signal}); stderr: ${stderr || "<empty>"}`,
          )
        }),
        deadline,
      ])
      expect(String(chunk)).toContain("invalidated-and-held")
      expect(tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`)).toBeNull()
      child.kill("SIGKILL")
      expect(await Promise.race([exited, deadline])).toEqual([null, "SIGKILL"])
      expect(getIndexMeta(db, "last_rebuild")).toBe("")
      await cmdIndex({ incremental: true })
      expect(Number.isFinite(Date.parse(getIndexMeta(db, "last_rebuild")!))).toBe(true)
    } finally {
      clearTimeout(deadlineTimer)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            cleanupTimer = setTimeout(() => {
              reject(
                new Error(`fixture writer was not reaped within 1000ms after SIGKILL; stderr: ${stderr || "<empty>"}`),
              )
            }, 1000)
          }),
        ])
      } finally {
        clearTimeout(cleanupTimer)
      }
    }
  })

  test("incremental index skips unchanged session even when mtime is later than event timestamps", async () => {
    const projectDir = join(corpus.projects, "test-proj")
    mkdirSync(projectDir, { recursive: true })
    const sessionFile = join(projectDir, "sess-1.jsonl")
    const eventTime = new Date("2026-08-01T12:00:00.000Z").toISOString()
    const content =
      JSON.stringify({
        sessionId: "sess-1",
        type: "user",
        message: { content: "Hello world" },
        timestamp: eventTime,
      }) + "\n"
    writeFileSync(sessionFile, content)

    // First index pass
    const run1 = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(run1.messages).toBe(1)

    const sessionRow = db.query("SELECT * FROM sessions WHERE id = 'sess-1'").get() as any
    expect(sessionRow).toBeDefined()
    expect(sessionRow.updated_at).toBe(new Date(eventTime).getTime())
    expect(sessionRow.mtime_ms).toBeGreaterThan(0)
    expect(sessionRow.size_bytes).toBe(Buffer.byteLength(content))

    // Second incremental pass on unchanged file: must skip re-indexing
    const run2 = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(run2.messages).toBe(0)
    expect(run2.writes).toBe(0)
  })

  test("legacy row with future event timestamp reindexes once to populate mtime_ms and size_bytes", async () => {
    const projectDir = join(corpus.projects, "test-proj")
    mkdirSync(projectDir, { recursive: true })
    const sessionFile = join(projectDir, "sess-future.jsonl")
    const pastTime = new Date("2026-07-01T12:00:00.000Z").toISOString()
    const content =
      JSON.stringify({
        sessionId: "sess-future",
        type: "user",
        message: { content: "Future event content" },
        timestamp: pastTime,
      }) + "\n"
    writeFileSync(sessionFile, content)

    const st = statSync(sessionFile)
    const mtime = st.mtime.getTime()

    // Insert legacy row with updated_at in the FUTURE compared to mtime, but mtime_ms and size_bytes null
    db.prepare(`
      INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, mtime_ms, size_bytes)
      VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
    `).run("sess-future", "test-proj", "test-proj/sess-future.jsonl", mtime + 50000, mtime + 100000, 1)

    // Incremental pass: must NOT skip because mtime_ms and size_bytes are null
    const run = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(run.messages).toBe(1)

    // Check that legacy row was rewritten with exact mtime_ms and size_bytes, semantic event timestamps intact
    const row = db.query("SELECT * FROM sessions WHERE id = 'sess-future'").get() as any
    expect(row).toBeDefined()
    expect(row.mtime_ms).toBe(mtime)
    expect(row.size_bytes).toBe(Buffer.byteLength(content))
    expect(row.updated_at).toBe(new Date(pastTime).getTime())

    // Subsequent pass: now both present and equal -> skips
    const runSubsequent = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(runSubsequent.messages).toBe(0)
  })

  test("legacy row with null size_bytes reindexes once even if mtime_ms matches", async () => {
    const projectDir = join(corpus.projects, "test-proj")
    mkdirSync(projectDir, { recursive: true })
    const sessionFile = join(projectDir, "sess-null-size.jsonl")
    const content =
      JSON.stringify({
        sessionId: "sess-null-size",
        type: "user",
        message: { content: "Null size content" },
        timestamp: new Date().toISOString(),
      }) + "\n"
    writeFileSync(sessionFile, content)

    const st = statSync(sessionFile)
    const mtime = st.mtime.getTime()

    // Insert legacy row where mtime_ms is set, but size_bytes is NULL
    db.prepare(`
      INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, mtime_ms, size_bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    `).run("sess-null-size", "test-proj", "test-proj/sess-null-size.jsonl", mtime, mtime, 1, mtime)

    // Incremental pass: must reindex because size_bytes is null
    const run = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(run.messages).toBe(1)

    const row = db.query("SELECT * FROM sessions WHERE id = 'sess-null-size'").get() as any
    expect(row.mtime_ms).toBe(mtime)
    expect(row.size_bytes).toBe(Buffer.byteLength(content))

    // Subsequent pass skips
    const run2 = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(run2.messages).toBe(0)
  })

  test("session reindexes when file size changed even if mtime is unchanged", async () => {
    const projectDir = join(corpus.projects, "test-proj")
    mkdirSync(projectDir, { recursive: true })
    const sessionFile = join(projectDir, "sess-same-mtime.jsonl")
    const line1 =
      JSON.stringify({
        sessionId: "sess-same-mtime",
        type: "user",
        message: { content: "First message" },
        timestamp: new Date().toISOString(),
      }) + "\n"
    writeFileSync(sessionFile, line1)

    // First index pass
    const run1 = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(run1.messages).toBe(1)

    const row1 = db.query("SELECT * FROM sessions WHERE id = 'sess-same-mtime'").get() as any
    const originalMtime = row1.mtime_ms

    // Modify file (append line) but restore original mtime via utimesSync
    const line2 =
      JSON.stringify({
        sessionId: "sess-same-mtime",
        type: "user",
        message: { content: "Second message added" },
        timestamp: new Date().toISOString(),
      }) + "\n"
    writeFileSync(sessionFile, line1 + line2)
    utimesSync(sessionFile, originalMtime / 1000, originalMtime / 1000)

    // Incremental pass: mtime matches, but size_bytes has changed -> tail-indexes 1 new message (B2)
    const run2 = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(run2.messages).toBe(1)

    const row2 = db.query("SELECT * FROM sessions WHERE id = 'sess-same-mtime'").get() as any
    expect(row2.message_count).toBe(2)
    expect(row2.mtime_ms).toBe(originalMtime)
    expect(row2.size_bytes).toBe(Buffer.byteLength(line1 + line2))

    // Subsequent pass: now size_bytes matches -> skips
    const run3 = await indexSessionFile(db, sessionFile, { incremental: true })
    expect(run3.messages).toBe(0)
  })

  test("incremental index with Claude parent session and subagents re-parses 0 files when unchanged and preserves all messages", async () => {
    const projectDir = join(corpus.projects, "test-parent-subagent")
    const subagentsDir = join(projectDir, "parent-sess", "subagents")
    mkdirSync(subagentsDir, { recursive: true })

    const parentFile = join(projectDir, "parent-sess.jsonl")
    const subagentFile = join(subagentsDir, "agent-sub1.jsonl")
    const recent = Date.now() - 5 * 24 * 60 * 60 * 1000

    const parentContent =
      JSON.stringify({
        sessionId: "parent-sess",
        type: "user",
        message: { content: "parent user question" },
        timestamp: new Date(recent).toISOString(),
      }) +
      "\n" +
      JSON.stringify({
        sessionId: "parent-sess",
        type: "assistant",
        message: { content: "parent assistant reply" },
        timestamp: new Date(recent + 5000).toISOString(),
      }) +
      "\n"

    // In Claude Code, subagent transcripts have record.sessionId set to the parent session id
    const subagentContent =
      JSON.stringify({
        sessionId: "parent-sess",
        type: "user",
        message: { content: "subagent instructions" },
        timestamp: new Date(recent + 10000).toISOString(),
      }) +
      "\n" +
      JSON.stringify({
        sessionId: "parent-sess",
        type: "assistant",
        message: { content: "subagent finished task" },
        timestamp: new Date(recent + 15000).toISOString(),
      }) +
      "\n"

    writeFileSync(parentFile, parentContent)
    writeFileSync(subagentFile, subagentContent)

    // First rebuild: indexes both files
    const run1 = await rebuildIndex(db, { incremental: true })
    expect(run1.messages).toBe(4)

    // Verify both files have distinct entries in sessions table
    const parentRow = db.query("SELECT * FROM sessions WHERE jsonl_path LIKE '%parent-sess.jsonl'").get() as any
    const subagentRow = db.query("SELECT * FROM sessions WHERE jsonl_path LIKE '%agent-sub1.jsonl'").get() as any
    expect(parentRow).toBeDefined()
    expect(subagentRow).toBeDefined()
    expect(parentRow.jsonl_path).not.toBe(subagentRow.jsonl_path)
    expect(parentRow.id).not.toBe(subagentRow.id)

    // Verify total messages in database is 4
    const totalMessages1 = (db.query("SELECT COUNT(*) as c FROM messages").get() as any).c
    expect(totalMessages1).toBe(4)

    // Second incremental pass: files are unchanged, MUST index 0 messages
    const run2 = await rebuildIndex(db, { incremental: true })
    expect(run2.messages).toBe(0)

    // Total messages must still be 4 (neither parent nor subagent wiped out)
    const totalMessages2 = (db.query("SELECT COUNT(*) as c FROM messages").get() as any).c
    expect(totalMessages2).toBe(4)
  })

  /** @failure The share-cap refusal was a console.warn with exit 0, so the unattended recall-index service never saw it (25462). */
  test("an incremental index that refuses a prune over the share cap exits non-zero and says why", async () => {
    const projectDir = join(corpus.projects, "p1")
    mkdirSync(projectDir, { recursive: true })
    const files = [1, 2, 3, 4, 5].map((i) => {
      const file = join(projectDir, `sess-00${i}.jsonl`)
      writeFileSync(
        file,
        JSON.stringify({ type: "user", uuid: `u-${i}`, message: { role: "user", content: `msg ${i}` } }) + "\n",
      )
      return file
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    await cmdIndex({ incremental: true })
    expect(process.exitCode).toBe(0)
    unlinkSync(files[0]!)
    unlinkSync(files[1]!)
    await cmdIndex({ incremental: true }) // miss 1 marks them stale-missing
    await cmdIndex({ incremental: true }) // miss 2 would prune 2 of 5 (40% > 20%)
    expect(process.exitCode).toBe(5)
    const said = [...warn.mock.calls, ...err.mock.calls].flat().join(" ")
    expect(said).toContain("Refusing to prune 2 of 5 sessions")
    expect(said.match(/refus\w* to prune/gi)).toHaveLength(1)
  })

  test("a session file that vanishes mid-run (ENOENT on stat) is skipped without killing rebuildIndex", async () => {
    const projectDir = join(corpus.projects, "test-vanished")
    mkdirSync(projectDir, { recursive: true })

    const firstFile = join(projectDir, "00-first.jsonl")
    const vanishingFile = join(projectDir, "01-vanishing.jsonl")
    const stableFile = join(projectDir, "02-stable.jsonl")

    writeFileSync(
      firstFile,
      JSON.stringify({
        sessionId: "00-first",
        type: "user",
        message: { content: "first message" },
        timestamp: new Date().toISOString(),
      }) + "\n",
    )

    writeFileSync(
      vanishingFile,
      JSON.stringify({
        sessionId: "01-vanishing",
        type: "user",
        message: { content: "vanishing message" },
        timestamp: new Date().toISOString(),
      }) + "\n",
    )

    writeFileSync(
      stableFile,
      JSON.stringify({
        sessionId: "02-stable",
        type: "user",
        message: { content: "stable message" },
        timestamp: new Date().toISOString(),
      }) + "\n",
    )

    // Glob traversal order is unspecified. Remove the discovered file before
    // its stat, after the first file was indexed, to exercise real ENOENT.
    vi.spyOn(Glob.prototype, "scan").mockImplementation(async function* () {
      yield firstFile
      unlinkSync(vanishingFile)
      yield vanishingFile
      yield stableFile
    })

    const result = await rebuildIndex(db, { incremental: true })
    expect(result.messages).toBe(2)

    const firstRow = db.query("SELECT * FROM sessions WHERE jsonl_path LIKE '%00-first.jsonl'").get() as any
    const stableRow = db.query("SELECT * FROM sessions WHERE jsonl_path LIKE '%02-stable.jsonl'").get() as any
    expect(firstRow).toBeDefined()
    expect(stableRow).toBeDefined()
    expect(firstRow.message_count).toBe(1)
    expect(stableRow.message_count).toBe(1)
  })

  test("search during an in-progress rebuild reads the last completed stamp (25104)", async () => {
    const projectDir = join(corpus.projects, "25104-mid")
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(
      join(projectDir, "25104-mid.jsonl"),
      JSON.stringify({
        sessionId: "25104-mid",
        type: "user",
        message: { content: "midrun needle" },
        timestamp: new Date().toISOString(),
      }) + "\n",
    )
    const prior = getIndexMeta(db, "last_rebuild")
    expect(prior).toBeTruthy()
    expect(prior).not.toBe("")
    let mid:
      | {
          stamp: string | undefined
          provenance: string
        }
      | undefined
    await rebuildIndex(db, {
      incremental: true,
      onProgress: () => {
        if (mid) return
        mid = {
          stamp: getIndexMeta(db, "last_rebuild"),
          provenance: readIndexFreshness({}).provenance,
        }
      },
    })
    expect(mid).toBeDefined()
    expect(mid!.stamp).toBe(prior)
    expect(mid!.stamp).not.toBe("")
    expect(mid!.provenance).toBe("complete")
    expect(getIndexMeta(db, "last_rebuild")).not.toBe(prior)
  })
})

describe("scheduled incremental ingest with an exact ignore entry", () => {
  const QUARANTINED = "5fc9e8dc-0000-4000-8000-00000000aa01"
  const NEIGHBOR = "5fc9e8dc-0000-4000-8000-00000000aa02"
  const SIBLING = "5fc9e8dc-0000-4000-8000-00000000aa01-mutated"
  const record = (sessionId: string, text: string) =>
    JSON.stringify({ sessionId, type: "user", message: { content: text }, timestamp: "2026-12-05T12:00:00.000Z" }) +
    "\n"

  test("the timer's incremental route never ingests the ignored source, and keeps neighbors plus appends", async () => {
    vi.stubEnv("RECALL_PROFILE_ROOTS", "off")
    vi.stubEnv("CLAUDE_DIR", root)
    const dir = join(corpus.projects, "test-proj")
    mkdirSync(dir, { recursive: true })
    const quarantinedFile = join(dir, `${QUARANTINED}.jsonl`)
    const neighborFile = join(dir, `${NEIGHBOR}.jsonl`)
    const siblingFile = join(dir, `${SIBLING}.jsonl`)
    writeFileSync(quarantinedFile, record(QUARANTINED, "quarantinedmarker never ingested"))
    writeFileSync(neighborFile, record(NEIGHBOR, "neighbormarker ingested"))
    writeFileSync(siblingFile, record(SIBLING, "siblingmarker ingested"))
    writeFileSync(join(root, ".recall-ignore"), `${quarantinedFile}\n`)

    const hits = (token: string) =>
      (db.prepare("SELECT COUNT(*) c FROM messages_fts WHERE messages_fts MATCH ?").get(token) as { c: number }).c

    await rebuildIndex(db, { incremental: true })
    expect((db.prepare("SELECT COUNT(*) c FROM sessions WHERE id = ?").get(QUARANTINED) as { c: number }).c).toBe(0)
    expect(hits("quarantinedmarker")).toBe(0)
    expect((db.prepare("SELECT COUNT(*) c FROM sessions WHERE id = ?").get(NEIGHBOR) as { c: number }).c).toBe(1)
    expect(hits("neighbormarker")).toBeGreaterThan(0)
    expect(hits("siblingmarker")).toBeGreaterThan(0)
    const sessionsAfterFirst = (db.prepare("SELECT COUNT(*) c FROM sessions").get() as { c: number }).c

    writeFileSync(neighborFile, record(NEIGHBOR, "neighbormarker ingested") + record(NEIGHBOR, "appendedmarker"))
    await rebuildIndex(db, { incremental: true })
    expect(hits("appendedmarker")).toBe(1)
    expect(hits("quarantinedmarker")).toBe(0)
    expect((db.prepare("SELECT COUNT(*) c FROM sessions WHERE id = ?").get(QUARANTINED) as { c: number }).c).toBe(0)
    expect((db.prepare("SELECT COUNT(*) c FROM sessions").get() as { c: number }).c).toBe(sessionsAfterFirst)
  })
})

/** @failure Two projects with a file of the same name shared one row, so one project's text replaced the other's (#48752). */
describe("the project is part of the key of issues, notes and instruction files (#48752)", () => {
  const KEYS_BEFORE = {
    bead: "app-1",
    claude_md: "claude-md:AGENTS.md",
    llm_research: "llm-research:plan.md",
    project_memory: "project-memory:MEMORY.md",
    session_memory: "session-memory:2026-12-26.md",
  }
  const KINDS = Object.keys(KEYS_BEFORE)

  beforeEach(() => vi.stubEnv("CLAUDE_DIR", root))

  /** A project whose issue, instruction file and notes are called the same as in every other project. */
  function project(name: string, text: string): string {
    const folder = join(root, name)
    const memory = join(corpus.projects, folder.replaceAll("/", "-"), "memory")
    const issue = { id: "app-1", title: "Sign-in", status: "open", description: text }
    for (const [file, content] of [
      [join(folder, ".beads", "issues.jsonl"), JSON.stringify(issue)],
      [join(folder, "AGENTS.md"), text],
      [join(memory, "MEMORY.md"), text],
      [join(memory, "sessions", "2026-12-26.md"), text],
      [join(memory, "research", "plan.md"), text],
    ] as const) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
    return folder
  }

  function addRow(kind: string, sourceId: string, projectPath: string | null, text = "written before") {
    db.prepare(
      "INSERT INTO content (content_type, source_id, project_path, title, content, timestamp) VALUES (?, ?, ?, 't', ?, 0)",
    ).run(kind, sourceId, projectPath, text)
    setIndexMeta(db, `mtime:${kind}:${sourceId}`, String(Date.now() + 60_000))
  }

  const rows = () =>
    db
      .prepare(
        "SELECT id, content_type AS kind, source_id AS key, project_path AS folder, content AS text FROM content ORDER BY kind, folder",
      )
      .all() as Array<{ id: number; kind: string; key: string; folder: string | null; text: string }>

  test("two projects keep their own text, and a token typed in one never reaches the other", () => {
    const token = ["sk", "ant", "x7Kq".repeat(10)].join("-")
    const one = project("one", `oneword ${token}`)
    const two = project("two", "twoword")
    for (const folder of [one, two, one]) indexProjectSources(db, folder)

    expect(rows().map(({ kind, folder, text }) => [kind, folder, /oneword|twoword/.exec(text)?.[0]])).toEqual(
      KINDS.flatMap((kind) => [
        [kind, one, "oneword"],
        [kind, two, "twoword"],
      ]),
    )
    expect(JSON.stringify(rows())).not.toContain(token)
  })

  test("rows from before get their project's key in place, once, also when their file is gone", async () => {
    const folder = project("app", "read again")
    for (const [kind, key] of Object.entries(KEYS_BEFORE)) addRow(kind, key, folder)
    addRow("project_memory", "project-memory:gone.md", join(root, "gone"))
    const before = rows()

    const result = await rebuildIndex(db, { incremental: true, projectRoot: folder })
    expect(result.projectKeys).toEqual({ moved: 6, withoutProject: 0, taken: 0 })
    const after = rows()
    expect(after.map(({ id, kind }) => [id, kind])).toEqual(before.map(({ id, kind }) => [id, kind]))
    expect(after.filter(({ text }) => text !== "written before").map(({ kind }) => kind)).toEqual(["bead", "claude_md"])
    expect(after.every(({ kind, key }) => new RegExp(`^${kind}:[0-9a-f]{64}:`).test(key))).toBe(true)
    expect(db.prepare("SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH 'written'").get()).toEqual({
      n: 4,
    })

    const again = await rebuildIndex(db, { incremental: true, projectRoot: folder })
    expect(again.projectKeys).toEqual({ moved: 0, withoutProject: 0, taken: 0 })
    expect(rows()).toEqual(after)
  })

  test("a row that names no folder, or whose new key is taken, stays as it is and is counted", async () => {
    const folder = project("app", "new text")
    indexProjectSources(db, folder)
    addRow("project_memory", KEYS_BEFORE.project_memory, folder)
    addRow("llm_research", KEYS_BEFORE.llm_research, null)
    addRow("session_memory", KEYS_BEFORE.session_memory, "app")
    const before = rows()

    await cmdIndex({ incremental: true })
    expect(rows()).toEqual(before)
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(
      "the old key stays for 2 that name no project folder and 1 whose new key is taken",
    )
  })

  test("a move that fails half way changes nothing", async () => {
    const folder = project("app", "text")
    for (const [kind, key] of Object.entries(KEYS_BEFORE)) addRow(kind, key, folder)
    db.exec(
      "CREATE TRIGGER refuse BEFORE UPDATE OF source_id ON content WHEN old.content_type = 'claude_md' BEGIN SELECT RAISE(ABORT, 'refused'); END",
    )
    const before = rows()
    await expect(rebuildIndex(db, { incremental: true, projectRoot: folder })).rejects.toThrow("refused")
    expect(rows()).toEqual(before)
    expect(getIndexMeta(db, `mtime:project_memory:${KEYS_BEFORE.project_memory}`)).toBeDefined()
  })

  test("the refresh of one project moves the rows from before too", () => {
    const folder = project("app", "text")
    addRow("project_memory", KEYS_BEFORE.project_memory, folder)
    vi.stubEnv("CLAUDE_PROJECT_DIR", folder)
    ensureProjectSourcesIndexed()
    expect(rows().filter(({ kind }) => kind === "project_memory")).toHaveLength(1)
  })

  test("a note on the ignore list isn't in the index, whether it was there before or not", () => {
    const folder = project("app", "text")
    indexProjectSources(db, folder)
    writeFileSync(join(root, ".recall-ignore"), "**/memory/sessions/*.md\n")
    indexProjectSources(db, folder)
    indexProjectSources(db, project("late", "text"))
    expect(rows().filter(({ kind }) => kind === "session_memory")).toEqual([])
    expect(rows().filter(({ kind }) => kind === "project_memory")).toHaveLength(2)
    writeFileSync(join(root, ".recall-ignore"), "# nothing\n")
    indexProjectSources(db, folder)
    expect(rows().filter(({ kind }) => kind === "session_memory")).toHaveLength(1)
  })

  test("a repository's issues and instruction files count once, from its main checkout, however many worktrees it has", async () => {
    const main = project("main", "maintext")
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args])
    git("init", "-q")
    git("add", ".")
    git("commit", "-qm", "first")
    const one = join(root, "copy-1")
    const two = join(root, "copy-2")
    for (const copy of [one, two]) {
      git("worktree", "add", "-q", "--detach", copy)
      writeFileSync(join(copy, "AGENTS.md"), "copytext")
    }
    addRow("claude_md", KEYS_BEFORE.claude_md, one, "copytext")
    for (const copy of [one, two]) await rebuildIndex(db, { incremental: true, projectRoot: copy })
    expect(rows().map(({ kind, folder, text }) => [kind, folder, text.includes("maintext")])).toEqual([
      ["bead", main, true],
      ["claude_md", main, true],
    ])
  })

  test("a note that can't be read ends the run with its path, never silently", async () => {
    const folder = project("app", "text")
    const note = join(corpus.projects, folder.replaceAll("/", "-"), "memory", "MEMORY.md")
    chmodSync(note, 0)
    await expect(rebuildIndex(db, { incremental: true, projectRoot: folder })).rejects.toThrow(note)
  })
})
