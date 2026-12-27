import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { CURRENT_SCHEMA_VERSION, MIGRATION_STEPS, initSchema } from "../../src/history/db-schema.ts"
import { getSession, insertMessage, updateSessionStatus, upsertSession } from "../../src/history/db-queries.ts"
import { getPersistedFailedSessions } from "../../src/lib/status.ts"
import { getMessageCount } from "../helpers/db-queries.ts"
import { closeDb, getDb } from "../../src/history/db.ts"
import { rebuildIndex } from "../../src/history/indexer.ts"

describe("Change 2 Witness Tests (A7 & A8 — CTO Ruling 2026-09-22)", () => {
  let tempDir: string
  let db: Database
  let dbPath: string
  let projectsDir: string
  let origClaudeDir: string | undefined
  let origDbPath: string | undefined

  beforeEach(() => {
    vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
    tempDir = mkdtempSync(join(tmpdir(), "recall-change2-witness-"))
    origClaudeDir = process.env.CLAUDE_DIR
    origDbPath = process.env.RECALL_DB_PATH

    const isolatedClaude = join(tempDir, "claude")
    projectsDir = join(isolatedClaude, "projects")
    mkdirSync(projectsDir, { recursive: true })
    process.env.CLAUDE_DIR = isolatedClaude

    dbPath = join(tempDir, "test.db")
    process.env.RECALL_DB_PATH = dbPath
    db = new Database(dbPath)
    initSchema(db)
  })

  afterEach(() => {
    closeDb()
    db.close()
    if (origClaudeDir !== undefined) {
      process.env.CLAUDE_DIR = origClaudeDir
    } else {
      delete process.env.CLAUDE_DIR
    }
    if (origDbPath !== undefined) {
      process.env.RECALL_DB_PATH = origDbPath
    } else {
      delete process.env.RECALL_DB_PATH
    }
    process.exitCode = 0
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    safeRemoveSync(tempDir, { within: tmpdir() })
  })

  // --------------------------------------------------------------------------
  // A7: Write pattern (chunked commits, savepoints, synchronous=NORMAL, cache_size)
  // --------------------------------------------------------------------------

  test("A7: synchronous=NORMAL and cache_size=-64000 are set during index runs", async () => {
    await rebuildIndex(db, { incremental: true, skipCodex: true })

    const syncRow = db.prepare("PRAGMA synchronous").get() as { synchronous: number }
    // 1 is NORMAL in SQLite (0 = OFF, 1 = NORMAL, 2 = FULL, 3 = EXTRA)
    expect(syncRow.synchronous).toBe(1)

    const cacheRow = db.prepare("PRAGMA cache_size").get() as { cache_size: number }
    // cache_size set to -64000 (or at least 64MB)
    expect(cacheRow.cache_size).toBe(-64000)
  })

  test("A7: chunked commits around savepoints — only malformed file rolls back, others in chunk commit", async () => {
    const projDir = join(projectsDir, "p1")
    mkdirSync(projDir, { recursive: true })

    // Create 10 valid transcript files and 1 malformed file
    for (let i = 1; i <= 10; i++) {
      const file = join(projDir, `sess-${i.toString().padStart(3, "0")}.jsonl`)
      const content =
        [
          JSON.stringify({ type: "user", message: { uuid: `u-${i}-1`, content: `hello ${i}` } }),
          JSON.stringify({ type: "assistant", message: { uuid: `u-${i}-2`, content: `reply ${i}` } }),
        ].join("\n") + "\n"
      writeFileSync(file, content, "utf8")
    }

    // Malformed file in the middle (line 2 invalid JSON; the valid line 1 is kept, 33868)
    const badFile = join(projDir, "sess-005.jsonl")
    writeFileSync(
      badFile,
      JSON.stringify({ type: "user", uuid: "u-5-1", message: { role: "user", content: "hello 5" } }) +
        "\nINVALID JSON SYNTAX\n",
      "utf8",
    )
    writeFileSync(join(projDir, "sess-011.jsonl"), "NOT JSON\nALSO NOT JSON\n", "utf8")

    const result = await rebuildIndex(db, { incremental: true, skipCodex: true })

    // Valid files should be indexed
    expect(result.files).toBeGreaterThanOrEqual(9)
    const sess1 = getSession(db, "sess-001")
    expect(sess1).toBeDefined()
    expect(sess1?.status).toBe("complete")
    expect(getMessageCount(db, "sess-001")).toBe(2)

    const sess10 = getSession(db, "sess-010")
    expect(sess10).toBeDefined()
    expect(sess10?.status).toBe("complete")
    expect(getMessageCount(db, "sess-010")).toBe(2)

    // The malformed line is skipped and recorded; the valid record before it stays indexed (33868)
    const badSess = getSession(db, "sess-005")
    expect(badSess).toBeDefined()
    expect(badSess?.status).toBe("complete")
    expect(badSess?.failure_reason).toContain(
      "Malformed JSON in Claude transcript: skipped 1 record(s), first at line 2",
    )
    expect(getMessageCount(db, "sess-005")).toBe(1)
    expect(result.claudeFailures?.some((f) => f.id === "sess-005" && f.reason.includes("line 2"))).toBe(true)

    // A source with no valid record at all still rolls back and is marked stale-unreadable
    const allBad = getSession(db, "sess-011")
    expect(allBad?.status).toBe("stale-unreadable")
    expect(getMessageCount(db, "sess-011")).toBe(0)
  })

  test("A7: chunked commits — commit is called once per chunk, not per file", async () => {
    const projDir = join(projectsDir, "p1")
    mkdirSync(projDir, { recursive: true })

    for (let i = 1; i <= 25; i++) {
      const file = join(projDir, `sess-${i.toString().padStart(3, "0")}.jsonl`)
      writeFileSync(
        file,
        JSON.stringify({ type: "user", message: { uuid: `u-${i}`, content: `hello ${i}` } }) + "\n",
        "utf8",
      )
    }

    const executedSql: string[] = []
    const origRun = db.run.bind(db)
    const origExec = db.exec.bind(db)

    db.run = ((sql: string, ...args: any[]) => {
      executedSql.push(sql)
      return (origRun as any)(sql, ...args)
    }) as any

    db.exec = ((sql: string) => {
      executedSql.push(sql)
      return origExec(sql)
    }) as any

    try {
      await rebuildIndex(db, { incremental: true, skipCodex: true, chunkSize: 10 })
    } finally {
      db.run = origRun
      db.exec = origExec
    }

    const commitCalls = executedSql.filter((s) => s.trim().toUpperCase().startsWith("COMMIT"))
    // For 25 files with chunkSize 10, there should be ceil(25/10) = 3 chunk commits
    expect(commitCalls.length).toBeGreaterThanOrEqual(3)
    expect(commitCalls.length).toBeLessThan(10) // not per-file!
  })

  test("A7: PRAGMA optimize is executed at the end of rebuildIndex", async () => {
    const executedSql: string[] = []
    const origRun = db.run.bind(db)
    const origExec = db.exec.bind(db)

    db.run = ((sql: string, ...args: any[]) => {
      executedSql.push(sql)
      return (origRun as any)(sql, ...args)
    }) as any

    db.exec = ((sql: string) => {
      executedSql.push(sql)
      return origExec(sql)
    }) as any

    try {
      await rebuildIndex(db, { incremental: true, skipCodex: true })
    } finally {
      db.run = origRun
      db.exec = origExec
    }

    const optimizeCall = executedSql.find((s) => s.includes("PRAGMA optimize"))
    expect(optimizeCall).toBeDefined()
  })

  test("A7: statement caching — insertMessage reuses prepared statements rather than re-preparing", () => {
    const prepares: string[] = []
    const origPrepare = db.prepare.bind(db)
    db.prepare = ((sql: string) => {
      prepares.push(sql)
      return origPrepare(sql)
    }) as any

    try {
      for (let i = 1; i <= 20; i++) {
        insertMessage(db, `uuid-${i}`, "sess-test", "user", `content ${i}`, null, null, Date.now())
      }
    } finally {
      db.prepare = origPrepare
    }

    const insertMsgPrepares = prepares.filter((s) => s.includes("INSERT INTO messages"))
    expect(insertMsgPrepares.length).toBe(1)
  })

  // --------------------------------------------------------------------------
  // A8: Safe two-miss pruning of vanished files
  // --------------------------------------------------------------------------

  test("A8: vanished file is marked stale-missing on miss 1, remains searchable; deleted on miss 2 with printed count", async () => {
    const projDir = join(projectsDir, "p1")
    mkdirSync(projDir, { recursive: true })

    const file = join(projDir, "transient-sess.jsonl")
    writeFileSync(
      file,
      JSON.stringify({ type: "user", message: { uuid: "trans-1", content: "ephemeral message queryable" } }) + "\n",
      "utf8",
    )

    // Initial indexing
    await rebuildIndex(db, { incremental: true, skipCodex: true })

    const sessInitial = getSession(db, "transient-sess")
    expect(sessInitial).toBeDefined()
    expect(sessInitial?.status).toBe("complete")
    expect(getMessageCount(db, "transient-sess")).toBe(1)

    // Now delete the file from disk (simulate vanished file)
    unlinkSync(file)
    expect(existsSync(file)).toBe(false)

    const logs: string[] = []
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "))
    })

    // Run 1: First miss!
    await rebuildIndex(db, { incremental: true, skipCodex: true })

    const sessMiss1 = getSession(db, "transient-sess")
    expect(sessMiss1).toBeDefined()
    expect(sessMiss1?.status).toBe("stale-missing")
    // Messages MUST still exist and be searchable on miss 1
    expect(getMessageCount(db, "transient-sess")).toBe(1)
    expect(logs.some((l) => l.includes("pruned: 1"))).toBe(false)

    // Run 2: Second miss!
    await rebuildIndex(db, { incremental: true, skipCodex: true })

    const sessMiss2 = getSession(db, "transient-sess")
    // Completely pruned on miss 2
    expect(sessMiss2).toBeFalsy()
    expect(getMessageCount(db, "transient-sess")).toBe(0)
    expect(logs.some((l) => l.includes("pruned: 1"))).toBe(true)
  })

  test("A8: vanished file that reappears before miss 2 is un-marked and restored to complete", async () => {
    const projDir = join(projectsDir, "p1")
    mkdirSync(projDir, { recursive: true })

    const file = join(projDir, "reappearing-sess.jsonl")
    const content =
      JSON.stringify({ type: "user", message: { uuid: "reappear-1", text: "I will vanish then return" } }) + "\n"
    writeFileSync(file, content, "utf8")

    // Initial index
    await rebuildIndex(db, { incremental: true, skipCodex: true })
    expect(getSession(db, "reappearing-sess")?.status).toBe("complete")

    // Vanish
    unlinkSync(file)

    // Run 1: Miss 1
    await rebuildIndex(db, { incremental: true, skipCodex: true })
    expect(getSession(db, "reappearing-sess")?.status).toBe("stale-missing")

    // File reappears before Run 2!
    writeFileSync(file, content, "utf8")

    // Run 2: Reappeared!
    await rebuildIndex(db, { incremental: true, skipCodex: true })
    const restored = getSession(db, "reappearing-sess")
    expect(restored).toBeDefined()
    expect(restored?.status).toBe("complete")
  })

  // --------------------------------------------------------------------------
  // CTO Ruling 2026-09-23: A8 wrong-root pruning prevention & migration
  // --------------------------------------------------------------------------

  test("CTO Ruling 4.1: review2 wrongroot probe — two runs from another CLAUDE_DIR prune nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "cto-wrongroot-"))
    const a = join(root, "claudeA")
    const b = join(root, "claudeB")
    mkdirSync(join(a, "projects", "-p1"), { recursive: true })
    mkdirSync(join(b, "projects"), { recursive: true })
    const file = join(a, "projects", "-p1", "11111111-1111-4111-8111-111111111111.jsonl")
    writeFileSync(
      file,
      JSON.stringify({ type: "user", uuid: "m1", message: { role: "user", content: "kept transcript" } }) + "\n",
      "utf8",
    )
    const probeDb = new Database(join(root, "test.db"))
    initSchema(probeDb)

    const savedEnv = process.env.CLAUDE_DIR
    try {
      process.env.CLAUDE_DIR = a
      await rebuildIndex(probeDb, { incremental: true, skipCodex: true })
      const id = "11111111-1111-4111-8111-111111111111"
      expect(getSession(probeDb, id)?.status).toBe("complete")
      expect(getMessageCount(probeDb, id)).toBe(1)

      process.env.CLAUDE_DIR = b
      for (const _n of [1, 2]) {
        const r = await rebuildIndex(probeDb, { incremental: true, skipCodex: true })
        expect(getSession(probeDb, id)?.status).toBe("complete")
        expect(getMessageCount(probeDb, id)).toBe(1)
        expect(r.pruned).toBe(0)
      }
      expect(existsSync(file)).toBe(true)
    } finally {
      if (savedEnv !== undefined) process.env.CLAUDE_DIR = savedEnv
      else delete process.env.CLAUDE_DIR
      probeDb.close()
      safeRemoveSync(root, { within: tmpdir() })
    }
  })

  test("CTO Ruling 4.2: a relative row is rewritten absolute on the run whose root holds it", async () => {
    const root = mkdtempSync(join(tmpdir(), "cto-migrate-"))
    const claudeDir = join(root, "claude")
    const projDir = join(claudeDir, "projects", "-p1")
    mkdirSync(projDir, { recursive: true })
    const fileName = "22222222-2222-4222-8222-222222222222.jsonl"
    const file = join(projDir, fileName)
    writeFileSync(
      file,
      JSON.stringify({ type: "user", uuid: "m2", message: { role: "user", content: "relative to abs" } }) + "\n",
      "utf8",
    )

    const probeDb = new Database(join(root, "test.db"))
    initSchema(probeDb)

    // Seed a legacy relative row in sessions table
    const id = "22222222-2222-4222-8222-222222222222"
    const relativePath = join("-p1", fileName)
    probeDb
      .prepare(
        "INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, "/p1", relativePath, Date.now(), Date.now(), 1, "complete")

    expect(getSession(probeDb, id)?.jsonl_path).toBe(relativePath)

    const savedEnv = process.env.CLAUDE_DIR
    try {
      process.env.CLAUDE_DIR = claudeDir
      await rebuildIndex(probeDb, { incremental: true, skipCodex: true })

      // The relative row must have been rewritten to the absolute path
      const session = getSession(probeDb, id)
      expect(session?.jsonl_path).toBe(file)
      expect(session?.status).toBe("complete")
    } finally {
      if (savedEnv !== undefined) process.env.CLAUDE_DIR = savedEnv
      else delete process.env.CLAUDE_DIR
      probeDb.close()
      safeRemoveSync(root, { within: tmpdir() })
    }
  })

  test("CTO Ruling 4.3: a row missing twice at its own absolute path is pruned", async () => {
    const root = mkdtempSync(join(tmpdir(), "cto-abs-prune-"))
    const claudeDir = join(root, "claude")
    const projDir = join(claudeDir, "projects", "-p1")
    mkdirSync(projDir, { recursive: true })
    const file = join(projDir, "33333333-3333-4333-8333-333333333333.jsonl")
    writeFileSync(
      file,
      JSON.stringify({ type: "user", uuid: "m3", message: { role: "user", content: "will vanish" } }) + "\n",
      "utf8",
    )

    const probeDb = new Database(join(root, "test.db"))
    initSchema(probeDb)

    const savedEnv = process.env.CLAUDE_DIR
    try {
      process.env.CLAUDE_DIR = claudeDir
      await rebuildIndex(probeDb, { incremental: true, skipCodex: true })
      const id = "33333333-3333-4333-8333-333333333333"
      expect(getSession(probeDb, id)?.jsonl_path).toBe(file)
      expect(getSession(probeDb, id)?.status).toBe("complete")

      // Delete the file at its absolute path
      unlinkSync(file)

      // Miss 1: marked stale-missing
      await rebuildIndex(probeDb, { incremental: true, skipCodex: true })
      expect(getSession(probeDb, id)?.status).toBe("stale-missing")

      // Miss 2: pruned, and the count is printed
      const log = vi.spyOn(console, "log").mockImplementation(() => {})
      const r2 = await rebuildIndex(probeDb, { incremental: true, skipCodex: true })
      expect(getSession(probeDb, id)).toBeFalsy()
      expect(r2.pruned).toBe(1)
      expect(log).toHaveBeenCalledWith("pruned: 1")
    } finally {
      if (savedEnv !== undefined) process.env.CLAUDE_DIR = savedEnv
      else delete process.env.CLAUDE_DIR
      probeDb.close()
      safeRemoveSync(root, { within: tmpdir() })
    }
  })

  test("CTO Ruling 4.4: a run above max prune share refuses loudly with the count", async () => {
    const root = mkdtempSync(join(tmpdir(), "cto-share-refuse-"))
    const claudeDir = join(root, "claude")
    const projDir = join(claudeDir, "projects", "-p1")
    mkdirSync(projDir, { recursive: true })

    const probeDb = new Database(join(root, "test.db"))
    initSchema(probeDb)

    // Create 5 sessions
    const files: string[] = []
    for (let i = 1; i <= 5; i++) {
      const f = join(projDir, `sess-00${i}.jsonl`)
      writeFileSync(
        f,
        JSON.stringify({ type: "user", uuid: `u-${i}`, message: { role: "user", content: `msg ${i}` } }) + "\n",
        "utf8",
      )
      files.push(f)
    }

    const savedEnv = process.env.CLAUDE_DIR
    try {
      process.env.CLAUDE_DIR = claudeDir
      await rebuildIndex(probeDb, { incremental: true, skipCodex: true })
      expect(probeDb.prepare("SELECT count(*) as c FROM sessions").get()).toEqual({ c: 5 })

      // Delete 2 of 5 files (40% > 20% max prune share)
      unlinkSync(files[0]!)
      unlinkSync(files[1]!)

      // Miss 1
      await rebuildIndex(probeDb, { incremental: true, skipCodex: true })

      const warnings: string[] = []
      vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
        warnings.push(args.join(" "))
      })
      const log = vi.spyOn(console, "log").mockImplementation(() => {})

      // Miss 2: would prune 2 sessions (40% > 20%), so belt refuses loudly and prunes 0
      const r2 = await rebuildIndex(probeDb, { incremental: true, skipCodex: true })
      expect(r2.pruned).toBe(0)
      expect(r2.pruneRefused).toEqual({ count: 2, total: 5 })
      expect(probeDb.prepare("SELECT count(*) as c FROM sessions").get()).toEqual({ c: 5 })
      expect(warnings.some((w) => w.includes("2 of 5 sessions") && w.includes("exceed max prune share"))).toBe(true)

      // Now run with allowLargePrune: true — prunes the 2 sessions
      const r3 = await rebuildIndex(probeDb, {
        incremental: true,
        skipCodex: true,
        allowLargePrune: true,
      })
      expect(r3.pruned).toBe(2)
      expect(r3.pruneRefused).toBeUndefined()
      expect(probeDb.prepare("SELECT count(*) as c FROM sessions").get()).toEqual({ c: 3 })
      expect(log).toHaveBeenCalledWith("pruned: 2")
    } finally {
      if (savedEnv !== undefined) process.env.CLAUDE_DIR = savedEnv
      else delete process.env.CLAUDE_DIR
      probeDb.close()
      safeRemoveSync(root, { within: tmpdir() })
    }
  })

  // --------------------------------------------------------------------------
  // 33868: a growing transcript with a malformed record is read once, not from byte 0 every pass
  // --------------------------------------------------------------------------

  describe("33868: malformed records in a growing transcript", () => {
    const PAD = "p".repeat(5000)
    const record = (uuid: string, text: string) =>
      JSON.stringify({ type: "user", uuid, message: { role: "user", content: text + " " + PAD } })
    // A completed non-JSON line exactly as long as `record(uuid, text)`, so it can later be swapped in place.
    const brokenLike = (uuid: string, text: string) => "{" + "#".repeat(record(uuid, text).length - 1)
    const contents = (id: string) =>
      (db.prepare("SELECT content FROM messages WHERE session_id = ?").all(id) as { content: string }[]).map(
        (r) => r.content.split(" ")[0],
      )
    const reopen = () => {
      closeDb()
      db.close()
      db = new Database(dbPath)
    }
    // Rewrite one line in place, same length, so size, head block and tail block are unchanged. If a later pass
    // re-read the prefix, the replacement text would reach the index; a pass that starts at the saved cursor
    // never sees it.
    const swapInPlace = (file: string, from: string, to: string) => {
      const text = readFileSync(file, "utf8")
      const at = text.indexOf(from)
      expect(at).toBeGreaterThan(4096)
      expect(to.length).toBe(from.length)
      const fd = openSync(file, "r+")
      writeSync(fd, to, Buffer.byteLength(text.slice(0, at)))
      closeSync(fd)
    }

    test("valid-bad-valid keeps both valid records, and an append after a reopen reads only the new bytes", async () => {
      const projDir = join(projectsDir, "p1")
      mkdirSync(projDir, { recursive: true })
      const file = join(projDir, "sess-grow.jsonl")
      writeFileSync(
        file,
        [record("a", "alpha"), brokenLike("g", "ghost"), record("o", "omega")].join("\n") + "\n",
        "utf8",
      )

      const first = await rebuildIndex(db, { incremental: true, skipCodex: true })
      const indexed = getSession(db, "sess-grow")
      expect(indexed?.status).toBe("complete")
      expect(contents("sess-grow").sort()).toEqual(["alpha", "omega"])
      expect(indexed?.tail_offset).toBe(statSync(file).size)
      const finding = indexed?.failure_reason
      expect(finding).toContain("Malformed JSON in Claude transcript: skipped 1 record(s), first at line 2")
      expect(first.claudeFailures?.some((f) => f.id === "sess-grow" && f.reason === finding)).toBe(true)
      expect(getPersistedFailedSessions(db).some((f) => f.id === "sess-grow")).toBe(true)

      reopen()
      swapInPlace(file, brokenLike("g", "ghost"), record("g", "ghost"))
      appendFileSync(file, record("d", "delta") + "\n", "utf8")

      const second = await rebuildIndex(db, { incremental: true, skipCodex: true })
      const grown = getSession(db, "sess-grow")
      expect(contents("sess-grow").sort()).toEqual(["alpha", "delta", "omega"])
      expect(grown?.tail_offset).toBe(statSync(file).size)
      expect(grown?.status).toBe("complete")
      // The hole is still on record after a clean append and a reopen; this pass found nothing new.
      expect(grown?.failure_reason).toBe(finding)
      expect(getPersistedFailedSessions(db).some((f) => f.id === "sess-grow")).toBe(true)
      expect(second.claudeFailures?.some((f) => f.id === "sess-grow")).toBe(false)

      // A full replacement with no malformed record covers the damaged input, so it clears the finding.
      writeFileSync(file, [record("r1", "repaired"), record("r2", "again")].join("\n") + "\n", "utf8")
      await rebuildIndex(db, { incremental: true, skipCodex: true })
      const repaired = getSession(db, "sess-grow")
      expect(contents("sess-grow").sort()).toEqual(["again", "repaired"])
      expect(repaired?.failure_reason).toBeNull()
      expect(getPersistedFailedSessions(db).some((f) => f.id === "sess-grow")).toBe(false)
    })

    test("a text that holds U+2028 and U+2029, or a character across two read blocks, is one record", async () => {
      const projDir = join(projectsDir, "p1")
      mkdirSync(projDir, { recursive: true })
      const file = join(projDir, "sess-signs.jsonl")
      const said = `one\u2028two\u2029three ${"€".repeat(60_000)}`
      const line = (uuid: string) =>
        JSON.stringify({ type: "user", uuid, message: { role: "user", content: said } }) + "\n"
      expect(line("first")).toContain("one\u2028two\u2029three")
      for (const uuid of ["first", "appended"]) {
        appendFileSync(file, line(uuid), "utf8")
        await rebuildIndex(db, { incremental: true, skipCodex: true })
      }
      const rows = db.prepare("SELECT content FROM messages WHERE session_id = 'sess-signs'").all()
      expect(rows).toEqual([{ content: said }, { content: said }])
      expect(getSession(db, "sess-signs")).toMatchObject({ status: "complete", failure_reason: null })
    })

    test("an incomplete last line waits; a newly malformed append is skipped and recorded at its position", async () => {
      const projDir = join(projectsDir, "p1")
      mkdirSync(projDir, { recursive: true })
      const file = join(projDir, "sess-tail.jsonl")
      writeFileSync(file, [record("a", "alpha"), record("b", "beta")].join("\n") + "\n", "utf8")
      await rebuildIndex(db, { incremental: true, skipCodex: true })
      const clean = getSession(db, "sess-tail")
      expect(clean?.failure_reason).toBeNull()
      const boundary = clean?.tail_offset ?? -1
      expect(boundary).toBe(statSync(file).size)

      appendFileSync(file, record("c", "gamma"), "utf8")
      await rebuildIndex(db, { incremental: true, skipCodex: true })
      expect(getSession(db, "sess-tail")?.tail_offset).toBe(boundary)
      expect(contents("sess-tail").sort()).toEqual(["alpha", "beta"])

      appendFileSync(file, "\nNOT JSON\n" + record("e", "epsilon") + "\n", "utf8")
      const pass = await rebuildIndex(db, { incremental: true, skipCodex: true })
      const tail = getSession(db, "sess-tail")
      expect(contents("sess-tail").sort()).toEqual(["alpha", "beta", "epsilon", "gamma"])
      expect(tail?.tail_offset).toBe(statSync(file).size)
      expect(tail?.status).toBe("complete")
      expect(tail?.failure_reason).toContain(
        "Malformed JSON in Claude transcript after byte " +
          boundary +
          ": skipped 1 record(s), first at line 2 of the append",
      )
      expect(pass.claudeFailures?.some((f) => f.id === "sess-tail" && f.reason === tail?.failure_reason)).toBe(true)
      expect(getPersistedFailedSessions(db).some((f) => f.id === "sess-tail")).toBe(true)
    })

    test("a session refused for a malformed record before 33868 resumes from its saved cursor and keeps its rows", async () => {
      const projDir = join(projectsDir, "p1")
      mkdirSync(projDir, { recursive: true })
      const file = join(projDir, "sess-legacy.jsonl")
      writeFileSync(file, [record("a", "alpha"), record("m", "middle"), record("o", "omega")].join("\n") + "\n", "utf8")
      await rebuildIndex(db, { incremental: true, skipCodex: true })
      const good = getSession(db, "sess-legacy")
      expect(good?.status).toBe("complete")

      // The state the old tail pass left: it threw on the malformed append and marked the session refused,
      // keeping the old rows and the old cursor. Every later pass then re-read the file from byte 0.
      appendFileSync(file, "NOT JSON\n" + record("n", "nu") + "\n", "utf8")
      const refusedAt = statSync(file)
      const legacyReason = "Malformed JSON in Claude transcript tail at line 1: JSON Parse error"
      updateSessionStatus(db, "sess-legacy", "stale-unreadable", {
        failureReason: legacyReason,
        failureTime: Date.now(),
        sizeBytes: refusedAt.size,
        mtimeMs: refusedAt.mtime.getTime() - 1,
      })

      swapInPlace(file, record("m", "middle"), record("m", "ghost!"))
      await rebuildIndex(db, { incremental: true, skipCodex: true })
      const resumed = getSession(db, "sess-legacy")
      expect(contents("sess-legacy").sort()).toEqual(["alpha", "middle", "nu", "omega"])
      expect(resumed?.tail_offset).toBe(statSync(file).size)
      expect(resumed?.status).toBe("complete")
      expect(resumed?.failure_reason).toBe(legacyReason)
      expect(getPersistedFailedSessions(db).some((f) => f.id === "sess-legacy")).toBe(true)
    })
  })
})
