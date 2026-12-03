/**
 * A query reads its own roots' newer transcripts before it answers (37777, @cto a78c4127).
 *
 * @failure  The 4 h index timer left a query answering from an index older than the session that asked it, and a
 *           pass cut short by its time cap answered a partial result as if it were complete.
 * @level    l2 — drives the real refresh over a temp transcript tree and a temp on-disk index; no network, no LLM.
 * @consumer @ag/recall/37777; every `recall` search outside hook mode.
 * @reach    fs-walk <fixture-only: walks this test's mkdtempSync CLAUDE_DIR>
 * @testonly none
 */
import { Database } from "bun:sqlite"
import { tryAcquireFlock } from "@bearly/flock"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

process.env.RECALL_DB_PATH = ":memory:"

const { QUERY_REFRESH_CAP_MS, refreshIndexForQuery, refreshScope, reportQueryRefresh } =
  await import("../../src/history/query-refresh.ts")
const { initSchema } = await import("../../src/history/db.ts")

const TOKEN = "query_refresh_needle_7c21"
/** This suite is about the walk, not about ag: it declares that ag named no profile root, so nothing is spawned. */
const NO_ROOTS = { roots: [], failures: [] }
const SESSION_A = "session-alpha"
const SESSION_B = "session-beta"

let root: string
let claudeDir: string
let projectsDir: string
let db: Database
let dbPath: string
let previousClaudeDir: string | undefined
let stderrSpy: ReturnType<typeof vi.spyOn>

function writeTranscript(project: string, sessionId: string, text: string): string {
  const dir = join(projectsDir, project)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sessionId}.jsonl`)
  const line = JSON.stringify({
    sessionId,
    type: "user",
    timestamp: "2026-11-21T12:00:00.000Z",
    message: { role: "user", content: `${TOKEN} ${text}` },
  })
  writeFileSync(file, line + "\n", "utf8")
  return file
}

const stderr = () => stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("")

const messageCount = () =>
  (db.prepare("SELECT COUNT(*) AS c FROM messages WHERE content LIKE ?").get(`%${TOKEN}%`) as { c: number }).c

const sessionCount = (project: string) =>
  (
    db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE project_path = ?").get(project) as {
      c: number
    }
  ).c

const lastRebuild = () =>
  (db.prepare("SELECT value FROM index_meta WHERE key = 'last_rebuild'").get() as { value: string } | undefined)?.value

beforeEach(() => {
  vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
  root = mkdtempSync(join(realpathSync(tmpdir()), "recall-query-refresh-"))
  claudeDir = join(root, "claude")
  projectsDir = join(claudeDir, "projects")
  mkdirSync(projectsDir, { recursive: true })
  previousClaudeDir = process.env.CLAUDE_DIR
  process.env.CLAUDE_DIR = claudeDir
  dbPath = join(root, "index.db")
  db = new Database(dbPath)
  initSchema(db)
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
})

afterEach(() => {
  if (previousClaudeDir === undefined) delete process.env.CLAUDE_DIR
  else process.env.CLAUDE_DIR = previousClaudeDir
  db.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  safeRemoveSync(root, { within: realpathSync(tmpdir()) })
})

describe("query-time index refresh (37777)", () => {
  test("indexes a transcript the index has never seen, so the query can find it", async () => {
    writeTranscript("projalpha", SESSION_A, "alpha body")
    expect(messageCount()).toBe(0)

    const receipt = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 5_000 })

    expect(receipt).toMatchObject({ indexed: 1, notSearched: 0 })
    expect(receipt.stoppedBy).toBeUndefined()
    expect(messageCount()).toBe(1)
    expect(sessionCount("projalpha")).toBe(1)
  })

  test("says indexed N once when it indexed, and nothing at all when nothing was new", async () => {
    writeTranscript("projalpha", SESSION_A, "alpha body")
    reportQueryRefresh(await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 5_000 }))
    expect(stderr()).toMatch(/\[recall\] indexed 1 new transcripts \(\d+ms\)\n/)

    stderrSpy.mockClear()
    const unchanged = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 5_000 })
    expect(unchanged).toMatchObject({ indexed: 0, notSearched: 0 })
    reportQueryRefresh(unchanged)
    expect(stderr()).toBe("")
  })

  test("an unchanged transcript is skipped, so a second pass writes nothing", async () => {
    writeTranscript("projalpha", SESSION_A, "alpha body")
    const first = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 5_000 })
    expect(first.indexed).toBe(1)

    const second = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 5_000 })
    expect(second.indexed).toBe(0)
    expect(messageCount()).toBe(1)
  })

  test("the cap stops the pass before writing, counts every unread transcript, and says so loudly", async () => {
    writeTranscript("projalpha", SESSION_A, "alpha body")
    writeTranscript("projalpha", "session-gamma", "gamma body")
    writeTranscript("projbeta", SESSION_B, "beta body")

    const receipt = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 0 })

    expect(receipt).toMatchObject({ indexed: 0, notSearched: 3, stoppedBy: "cap" })
    expect(messageCount()).toBe(0)

    reportQueryRefresh(receipt, 0)
    expect(stderr()).toContain("3 newer transcripts were NOT searched")
    expect(stderr()).toContain("cap")
    expect(stderr()).toContain("rerun to include them")
    expect(stderr()).toContain("this answer may be missing them")
  })

  test("the cap-sized report names the cap and agrees on singular", () => {
    reportQueryRefresh({ indexed: 0, elapsedMs: 12, notSearched: 1, stoppedBy: "cap" })
    expect(stderr()).toContain("1 newer transcript was NOT searched (the refresh stopped at its 10s cap)")
    expect(QUERY_REFRESH_CAP_MS).toBe(10_000)
  })

  test("scopes to the queried project without claiming the whole index is current", async () => {
    writeTranscript("projalpha", SESSION_A, "alpha body")
    writeTranscript("projbeta", SESSION_B, "beta body")

    const receipt = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, projectRoot: "projalpha", capMs: 5_000 })

    expect(receipt).toMatchObject({ indexed: 1, notSearched: 0 })
    expect(sessionCount("projalpha")).toBe(1)
    expect(sessionCount("projbeta")).toBe(0)
    expect(lastRebuild()).toBeUndefined()
  })

  test("a whole-root query pass preserves the scheduled index watermark", async () => {
    writeTranscript("projalpha", SESSION_A, "alpha body")
    const lastScheduled = "2026-11-21T11:00:00.000Z"
    db.prepare("INSERT INTO index_meta (key, value) VALUES ('last_rebuild', ?)").run(lastScheduled)

    const receipt = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 5_000 })

    expect(receipt).toMatchObject({ indexed: 1, notSearched: 0 })
    expect(lastRebuild()).toBe(lastScheduled)
  })

  test("a held writer lock reports busy with the count instead of blocking or throwing", async () => {
    writeTranscript("projalpha", SESSION_A, "alpha body")
    using lock = tryAcquireFlock(`${realpathSync(dbPath)}.rebuild.lock`, {
      body: JSON.stringify({ startedAt: Date.now() }),
    })
    expect(lock).not.toBeNull()

    const receipt = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 5_000 })

    expect(receipt).toMatchObject({ indexed: 0, notSearched: 1, stoppedBy: "busy" })
    expect(messageCount()).toBe(0)
    reportQueryRefresh(receipt)
    expect(stderr()).toContain("1 newer transcript was NOT searched (another index writer is active)")
  })

  test("a missing transcript source is reported, never thrown at the caller", async () => {
    safeRemoveSync(projectsDir, { within: realpathSync(tmpdir()) })

    const receipt = await refreshIndexForQuery(db, { profileRoots: NO_ROOTS, capMs: 5_000 })

    expect(receipt).toMatchObject({ indexed: 0, notSearched: 0, stoppedBy: "source-missing" })
    reportQueryRefresh(receipt)
    expect(stderr()).toContain("transcript source missing")
    expect(stderr()).toContain("the Claude index was not refreshed")
  })

  // The bead's own reproduction ran `recall <text> --raw`, which reads the index through a second CLI path: a refresh
  // wired only into synthesis mode would leave the reported symptom exactly as it was.
  test("--raw refreshes the index before it reads", async () => {
    writeTranscript("projalpha", SESSION_A, "alpha body")
    db.prepare("INSERT INTO index_meta (key, value) VALUES ('last_rebuild', ?)").run(new Date().toISOString())
    const child = Bun.spawn(
      [
        process.execPath,
        fileURLToPath(new URL("../../src/cli.ts", import.meta.url)),
        "alpha body",
        "--raw",
        "--limit",
        "3",
      ],
      {
        env: { ...process.env, CLAUDE_DIR: claudeDir, RECALL_DB_PATH: dbPath, RECALL_PROFILE_ROOTS: "off" },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, childErr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code, childErr).toBe(0)
    expect(childErr).toContain("indexed 1 new transcripts")
    expect(stdout).toContain(TOKEN)
  })
})

/**
 * @cto 2026-12-03 (#37374 follow-on): the refresh facts stderr already prints must be readable in the machine result,
 * from the same receipt. `stoppedBy` is present exactly when `notSearched > 0`.
 */
describe("refreshScope — the receipt in machine form", () => {
  test("names stoppedBy exactly when notSearched > 0, and never for source-missing", () => {
    expect(refreshScope({ indexed: 3, elapsedMs: 1, notSearched: 0, providerPartial: [] }))
      .toEqual({ indexed: 3, notSearched: 0, providerPartial: [] })
    expect(refreshScope({ indexed: 3, elapsedMs: 1, notSearched: 0, stoppedBy: "source-missing", providerPartial: [] }))
      .not.toHaveProperty("stoppedBy")
    expect(refreshScope({ indexed: 3, elapsedMs: 1, notSearched: 2, stoppedBy: "cap", providerPartial: [] }))
      .toMatchObject({ notSearched: 2, stoppedBy: "cap" })
    expect(refreshScope({ indexed: 3, elapsedMs: 1, notSearched: 2, stoppedBy: "busy", providerPartial: [] }))
      .toMatchObject({ notSearched: 2, stoppedBy: "busy" })
  })

  test("carries the providers the pass could not read, and prints the same ones to stderr", () => {
    stderrSpy.mockClear()
    const receipt = {
      indexed: 0,
      elapsedMs: 1,
      notSearched: 0,
      providerPartial: [
        { provider: "codex" as const, reason: "Ag reported unreadable transcript sources" },
        { provider: "grok" as const, reason: "Ag reported unreadable transcript sources" },
      ],
    }
    expect(refreshScope(receipt).providerPartial).toEqual(receipt.providerPartial)
    reportQueryRefresh(receipt)
    expect(stderr()).toContain("codex transcript refresh partial (Ag reported unreadable transcript sources)")
    expect(stderr()).toContain("grok transcript refresh partial (Ag reported unreadable transcript sources)")
  })
})
