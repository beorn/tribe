import { assertSingleStatement } from "@bearly/sqlite"
/**
 * bounded-status — `recall status` must return prompt index/hook diagnostics
 * without running searches during chief recovery (km-bead
 * @km/bearly/19925): those run with `--bench` alone.
 *
 * Driven through the CLI as a subprocess so it is hermetic (HOME → temp dir, so
 * an empty session index is auto-created) and so the diagnostic `log()` output
 * stays in the child rather than tripping the console-clean test gate.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { getActiveSessionsInWindow, getActivitySummary } from "../src/history/db-queries.ts"
import { initSchema } from "../src/history/db-schema.ts"

const CLI = join(import.meta.dirname, "..", "src", "cli.ts")

let home: string

function runStatus(
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  cwd?: string,
): { status: number | null; stdout: string; stderr: string; elapsedMs: number } {
  const start = Date.now()
  const res = spawnSync(process.execPath, [CLI, "status", ...args], {
    encoding: "utf8",
    timeout: 60_000,
    cwd,
    env: { ...process.env, HOME: home, ...extraEnv },
  })
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", elapsedMs: Date.now() - start }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "recall-status-"))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe("recall status (bounded by default)", () => {
  test.each([
    ["Active Now", getActiveSessionsInWindow],
    ["Today's Activity", getActivitySummary],
  ])("%s starts from the newest messages and not from every conversation", (_part, ask) => {
    const db = new Database(":memory:")
    initSchema(db)
    // SQLite's statistics of a real index with 8 million messages; without them it happens to choose well.
    db.run("ANALYZE")
    db.run(`INSERT INTO sqlite_stat1 VALUES
      ('sessions', 'idx_sessions_project', '21793 51'), ('sessions', 'sqlite_autoindex_sessions_1', '21793 1'),
      ('messages', 'idx_messages_timestamp', '8139133 2'), ('messages', 'idx_messages_session', '8139133 61')`)
    db.run("ANALYZE sqlite_schema")
    const plan: string[] = []
    const explained = new Proxy(db, {
      get: (_db, name) =>
        name !== "prepare"
          ? Reflect.get(db, name)
          : (sql: string) => ({
              all: (since: number) => {
                const steps = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(since) as { detail: string }[]
                plan.push(...steps.map(({ detail }) => detail))
                return []
              },
            }),
    })

    ask(explained, 60_000)

    expect(plan[0]).toBe("SEARCH m USING INDEX idx_messages_timestamp (timestamp>?)")
    db.close()
  })

  // 33909 / CTO d7ecb647: exercise the real CLI and benchmark paths against
  // a host that records EVERY dispatch and deliberately has no consent guard.
  // The opted-in control proves the same corpus actually reaches model calls.
  test("default JSON pins status to no searches (search benchmarks skipped by default)", () => {
    const { status, stdout } = runStatus(["--json"])
    expect(status).toBe(0)

    const review = JSON.parse(stdout) as {
      searchBenchmarks: unknown[]
      recommendations: string[]
    }
    expect(review.searchBenchmarks).toEqual([])
    expect(review.recommendations.join(" ")).toMatch(/search benchmarks skipped \(bounded mode\)/i)
  })

  test("status reports blocked rebuild when recall-index schedule is held", () => {
    const fakeHabDir = join(home, "main.hab", "state", "units", "recall-index")
    mkdirSync(fakeHabDir, { recursive: true })
    const overridesPath = join(fakeHabDir, "overrides.json")
    writeFileSync(
      overridesPath,
      JSON.stringify({
        schemaVersion: 1,
        unit: "recall-index",
        deltas: [
          {
            field: "runLevel",
            value: "stopped",
            actor: "@chief",
            reason: "@chief: held pending investigation",
            at: "2026-10-06T14:02:04.045Z",
          },
        ],
      }),
    )

    const res = spawnSync(process.execPath, [CLI, "status", "--json"], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, HOME: home, HAB_DIR: join(home, "main.hab") },
    })
    expect(res.status).toBe(0)
    const review = JSON.parse(res.stdout) as {
      indexHealth: { isStale: boolean; blockedRebuild?: { actor: string; reason: string } | null }
      recommendations: string[]
    }
    expect(review.indexHealth.isStale).toBe(true)
    expect(review.indexHealth.blockedRebuild?.actor).toBe("@chief")
    expect(review.recommendations.join(" ")).toMatch(/rebuild is blocked by @chief/i)
  })

  test("--bench opts back into search benchmarks", () => {
    const { status, stdout } = runStatus(["--json", "--bench"])
    expect(status).toBe(0)
    const review = JSON.parse(stdout) as {
      searchBenchmarks: Array<{ query: string; resultCount: number }>
      recommendations: string[]
    }
    // With --bench the bounded-skip notices must NOT be emitted and searches must run
    expect(review.recommendations.join(" ")).not.toMatch(/search benchmarks skipped/i)
    expect(review.searchBenchmarks).toHaveLength(4)
  })

  // @km/bearly/19943 — the JSON status must be machine-safe AND carry the
  // session-discovery diagnostics, so a "refreshed index but found nothing"
  // recovery is diagnosable (which roots were searched, how many candidates,
  // freshness, and which configured providers recall cannot read).
  test("default JSON includes index age + active-session discovery diagnostics", () => {
    const { status, stdout } = runStatus(["--json"])
    expect(status).toBe(0)
    const review = JSON.parse(stdout) as {
      indexHealth: { isStale: boolean; lastRebuild: string | null }
      sessionDiscovery: {
        cwd: string
        searchedRoots: string[]
        missingRoots: string[]
        unsupportedProviders: { provider: string; reason: string }[]
        candidateCount: number
        exclusions: string[]
        chosen: { ageMs: number } | null
      }
    }
    // Index age (freshness) — the field chief needs to judge staleness.
    expect(review.indexHealth).toHaveProperty("isStale")
    expect(review.indexHealth).toHaveProperty("lastRebuild")
    // Active-session candidate roots + counts.
    const sd = review.sessionDiscovery
    expect(Array.isArray(sd.searchedRoots)).toBe(true)
    expect(Array.isArray(sd.missingRoots)).toBe(true)
    expect(typeof sd.candidateCount).toBe("number")
    expect(Array.isArray(sd.exclusions)).toBe(true)
    // Unsupported-provider diagnostics (loud, not silently skipped).
    expect(Array.isArray(sd.unsupportedProviders)).toBe(true)
  })

  test("default JSON returns within a small bounded time", () => {
    const { status, elapsedMs } = runStatus(["--json"])
    expect(status).toBe(0)
    expect(elapsedMs).toBeLessThan(30_000)
  })

  test("asks nobody for the retired per-prompt hook, and still for a missing session end", () => {
    const statusWith = (...events: string[]): string => {
      const hooks = Object.fromEntries(events.map((event) => [event, []]))
      writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks }))
      const { status, stdout, stderr } = runStatus([], {}, home)
      expect(status, stderr).toBe(0)
      return stdout
    }
    mkdirSync(join(home, ".claude"))

    const installed = statusWith("SessionStart", "SessionEnd", "PreCompact")
    const ownPromptHook = statusWith("UserPromptSubmit")
    expect(installed).not.toMatch(/UserPromptSubmit|recall\.ts hook|SessionEnd hook not configured/)
    expect(ownPromptHook).not.toMatch(/UserPromptSubmit|recall\.ts hook/)
    expect(ownPromptHook).toContain("SessionEnd hook not configured")
  })

  test("status on unmigrated database exits non-zero and names schema version and migrate command", () => {
    const claudeDir = join(home, ".claude")
    mkdirSync(claudeDir, { recursive: true })
    const dbPath = join(claudeDir, "session-index.db")
    writeFileSync(dbPath, "", { mode: 0o600 })
    const db = new Database(dbPath)
    for (const sql of [
      `
      PRAGMA user_version = 3;`,
      `      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_path TEXT, jsonl_path TEXT);`,
      `      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT);`,
    ]) {
      db.exec(assertSingleStatement(sql))
    }
    db.close()

    const { status, stdout, stderr } = runStatus([])
    expect(status).not.toBe(0)
    const combined = stdout + stderr
    expect(combined).toMatch(/Database schema version 3 requires migration to \d+/)
    expect(combined).toContain("recall index --migrate")
  })
})
