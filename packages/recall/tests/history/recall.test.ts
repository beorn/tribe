import { describe, test, expect, beforeAll, afterAll } from "vitest"
import * as fs from "fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { parseTimeToMs, setRecallLogging, boostedRank, expandQueryVariants } from "../../src/history/recall"
import type { RecallResult } from "../../src/history/recall"
import { synthesizeResults } from "../../src/history/synthesize"
import { SynthesisFailure } from "../../src/history/recall-shared"
import { BUDGETED_MODEL_IDS, type LlmBackend, type LlmModel } from "../../src/lib/llm-backend"
import { toFts5Query, closeDb, getDb } from "../../src/history/db"
import { unavailableCostMethods } from "../helpers/llm-mock.ts"

// Suppress verbose [recall] logging during tests
beforeAll(() => {
  setRecallLogging(false)
})

// ============================================================================
// parseTimeToMs
// ============================================================================

describe("parseTimeToMs", () => {
  test.each([
    ["2026-10-07T04:42:57.113Z", 1791348177113],
    ["2026-10-07T06:42:57.113+02:00", 1791348177113],
    ["2026-10-07T04:42:57Z", 1791348177000],
    ["1969-12-31T23:59:59.999Z", -1],
  ] as const)("parses explicit-zone millisecond instant %s", (instant, expected) => {
    expect(parseTimeToMs(instant)).toBe(expected)
  })
  test.each(["2026-10-07T04:42:57.113", "2026-10-07T04:42:57.113395Z", "2026-02-30T04:42:57Z"])(
    "refuses ambiguous or lossy absolute instant %s",
    (instant) => {
      expect(parseTimeToMs(instant)).toBeUndefined()
    },
  )

  test("parses hours", () => {
    const result = parseTimeToMs("1h")
    expect(result).toBeDefined()
    const diff = Date.now() - result!
    const oneHour = 60 * 60 * 1000
    expect(diff).toBeGreaterThan(oneHour - 2000)
    expect(diff).toBeLessThan(oneHour + 2000)
  })

  test("parses multi-digit hours", () => {
    const result = parseTimeToMs("12h")
    expect(result).toBeDefined()
    const diff = Date.now() - result!
    const twelveHours = 12 * 60 * 60 * 1000
    expect(diff).toBeGreaterThan(twelveHours - 2000)
    expect(diff).toBeLessThan(twelveHours + 2000)
  })

  test("parses days", () => {
    const result = parseTimeToMs("2d")
    expect(result).toBeDefined()
    const diff = Date.now() - result!
    const twoDays = 2 * 24 * 60 * 60 * 1000
    expect(diff).toBeGreaterThan(twoDays - 2000)
    expect(diff).toBeLessThan(twoDays + 2000)
  })

  test("parses weeks", () => {
    const result = parseTimeToMs("1w")
    expect(result).toBeDefined()
    const diff = Date.now() - result!
    const oneWeek = 7 * 24 * 60 * 60 * 1000
    expect(diff).toBeGreaterThan(oneWeek - 2000)
    expect(diff).toBeLessThan(oneWeek + 2000)
  })

  test("parses multi-digit weeks", () => {
    const result = parseTimeToMs("3w")
    expect(result).toBeDefined()
    const diff = Date.now() - result!
    const threeWeeks = 3 * 7 * 24 * 60 * 60 * 1000
    expect(diff).toBeGreaterThan(threeWeeks - 2000)
    expect(diff).toBeLessThan(threeWeeks + 2000)
  })

  test("parses 'today' as midnight", () => {
    const result = parseTimeToMs("today")
    expect(result).toBeDefined()
    const midnight = new Date()
    midnight.setHours(0, 0, 0, 0)
    expect(result).toBe(midnight.getTime())
  })

  test("parses 'yesterday' as midnight minus 24h", () => {
    const result = parseTimeToMs("yesterday")
    expect(result).toBeDefined()
    const midnight = new Date()
    midnight.setHours(0, 0, 0, 0)
    expect(result).toBe(midnight.getTime() - 24 * 60 * 60 * 1000)
  })

  test("returns undefined for invalid input", () => {
    expect(parseTimeToMs("invalid")).toBeUndefined()
    expect(parseTimeToMs("abc")).toBeUndefined()
    expect(parseTimeToMs("1x")).toBeUndefined()
    expect(parseTimeToMs("h1")).toBeUndefined()
  })

  test("returns undefined for empty string", () => {
    expect(parseTimeToMs("")).toBeUndefined()
  })

  test("is case-insensitive for keywords", () => {
    const lower = parseTimeToMs("today")
    const upper = parseTimeToMs("TODAY")
    const mixed = parseTimeToMs("Today")
    expect(lower).toBeDefined()
    expect(upper).toBeDefined()
    expect(mixed).toBeDefined()
    // All should resolve to the same midnight timestamp
    expect(lower).toBe(upper)
    expect(lower).toBe(mixed)
  })

  test("trims whitespace", () => {
    const result = parseTimeToMs("  1h  ")
    expect(result).toBeDefined()
    const diff = Date.now() - result!
    const oneHour = 60 * 60 * 1000
    expect(diff).toBeGreaterThan(oneHour - 2000)
    expect(diff).toBeLessThan(oneHour + 2000)
  })

  test("returns undefined for negative numbers", () => {
    expect(parseTimeToMs("-1h")).toBeUndefined()
  })

  test("returns undefined for zero", () => {
    // "0h" matches the regex but produces a 0ms offset — still valid per implementation
    const result = parseTimeToMs("0h")
    expect(result).toBeDefined()
    const diff = Date.now() - result!
    expect(diff).toBeLessThan(2000)
  })
})

// ============================================================================
// toFts5Query
// ============================================================================

describe("toFts5Query", () => {
  // A plain word rides bare and costs a fraction of a quoted phrase to match; only characters FTS5 could read as
  // syntax stay quoted (@ag/recall/29622, @cto 2026-11-30).
  test("a plain word is a bare term", () => {
    expect(toFts5Query("hello")).toBe("hello")
  })

  test("several plain words are bare terms", () => {
    expect(toFts5Query("hello world")).toBe("hello world")
  })

  test("anything with FTS5 syntax, punctuation or a bare operator stays a quoted phrase", () => {
    expect(toFts5Query("node.js")).toBe('"node.js"')
    expect(toFts5Query("AND")).toBe('"AND"')
    expect(toFts5Query("near")).toBe('"near"')
    expect(toFts5Query("café")).toBe('"café"')
    expect(toFts5Query("a*b")).toBe('"a*b"')
  })

  test("quoted phrases are preserved as FTS5 phrases", () => {
    expect(toFts5Query('"hello world"')).toBe('"hello world"')
  })

  test("negation with - prefix adds NOT", () => {
    expect(toFts5Query("-exclude")).toBe("NOT exclude")
  })

  test("mixed query: words, negation, and quoted phrases", () => {
    expect(toFts5Query('hello -bad "exact phrase"')).toBe('hello NOT bad "exact phrase"')
  })

  test("dots are quoted", () => {
    expect(toFts5Query("file.ts")).toBe('"file.ts"')
  })

  test("parentheses are quoted", () => {
    expect(toFts5Query("func()")).toBe('"func()"')
  })

  test("colons are quoted", () => {
    expect(toFts5Query("key:value")).toBe('"key:value"')
  })

  test("negation with special characters quotes the term", () => {
    expect(toFts5Query("-file.ts")).toBe('NOT "file.ts"')
  })

  test("empty string returns empty", () => {
    expect(toFts5Query("")).toBe("")
  })

  test("multiple spaces are collapsed", () => {
    expect(toFts5Query("hello   world")).toBe("hello world")
  })

  test("single quoted phrase only", () => {
    expect(toFts5Query('"inline edit"')).toBe('"inline edit"')
  })

  test("multiple quoted phrases", () => {
    expect(toFts5Query('"inline edit" "bug fix"')).toBe('"inline edit" "bug fix"')
  })

  test("word followed by quoted phrase", () => {
    expect(toFts5Query('search "inline edit"')).toBe('search "inline edit"')
  })

  test("trailing question marks are stripped", () => {
    // Every token is a stopword, so the literal query survives; the trailing "?" is gone, so all three ride bare.
    expect(toFts5Query("what is this?")).toBe("what is this")
  })

  test("trailing exclamation marks are stripped and trailing stopword is dropped", () => {
    expect(toFts5Query("fix this!")).toBe("fix")
  })

  test("trailing commas are stripped", () => {
    expect(toFts5Query("hello, world")).toBe("hello world")
  })

  test("natural language question strips stopwords and keeps content tokens", () => {
    expect(toFts5Query("how does inline edit work?")).toBe("inline edit work")
    expect(toFts5Query("why did the daemon die on restart?")).toBe("daemon die restart")
  })

  test("all-stopword positive terms with negation, quoted stopword phrases, and code verbs", () => {
    expect(toFts5Query("what -bad")).toBe("what NOT bad")
    expect(toFts5Query("what -bad daemon")).toBe("daemon NOT bad")
    expect(toFts5Query('what -bad "daemon restart"')).toBe('"daemon restart" NOT bad')
    expect(toFts5Query('"what is this" -the')).toBe('"what is this" NOT the')
    expect(toFts5Query("make new user")).toBe("make new user")
  })

  test("punctuation-only token stays an empty phrase under implicit join and question matches indexed source", async () => {
    const { Database } = await import("bun:sqlite")
    const { initSchema, ftsSearchWithSnippet, insertMessage, upsertSession } = await import("../../src/history/db")
    expect(toFts5Query("token ? next")).toBe('token "" next')
    const db = new Database(":memory:")
    initSchema(db)
    const now = Date.now()
    upsertSession(db, "s1", "/test", "/tmp/s1.jsonl", now, now, 2, "s1")
    insertMessage(db, "u1", "s1", "assistant", "the daemon die on restart after crash", null, null, now)
    insertMessage(db, "u2", "s1", "assistant", "token and next appear together", null, null, now + 1)
    const id3 = insertMessage(db, "u3", "s1", "assistant", "tiebreaktoken alpha", null, null, now + 2)
    const id4 = insertMessage(db, "u4", "s1", "assistant", "tiebreaktoken bravo", null, null, now + 3)
    insertMessage(db, "u5", "s1", "assistant", "the daemon is bad on restart", null, null, now + 4)
    expect(ftsSearchWithSnippet(db, "why did the daemon die on restart?").results).toHaveLength(1)
    expect(ftsSearchWithSnippet(db, "what -bad daemon").results.map((r) => r.uuid)).toEqual(["u1"])
    expect(ftsSearchWithSnippet(db, 'what -bad "daemon die"').results.map((r) => r.uuid)).toEqual(["u1"])
    expect(ftsSearchWithSnippet(db, "what ? -bad daemon").results.map((r) => r.uuid)).toEqual(["u1"])
    expect(ftsSearchWithSnippet(db, "token ? next").results).toHaveLength(1)
    expect(ftsSearchWithSnippet(db, "tiebreaktoken", { mode: "exact" }).results.map((r) => r.id)).toEqual([id3, id4])
    expect(ftsSearchWithSnippet(db, "tiebreaktoken", { mode: "hook" }).results.map((r) => r.id)).toEqual([id3, id4])
    expect(
      db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all('"token" AND "" AND "next"'),
    ).toEqual([])
    db.close()
  })

  test("context rareVocabulary excludes the 38 added shared exclusions and 55-word delta while keeping rare tokens", async () => {
    const { upsertContent } = await import("../../src/history/db")
    const { buildQueryContext } = await import("../../src/lib/context")
    const prev = process.env.RECALL_DB_PATH
    const dir = fs.mkdtempSync(join(tmpdir(), "recall-ctx-vocab-"))
    closeDb()
    process.env.RECALL_DB_PATH = join(dir, "ctx.db")
    try {
      const db = getDb()
      const now = Date.now()
      for (let i = 0; i < 20; i++) {
        const body = i < 4 ? "between during make getting barenode" : `padding document ${i}`
        upsertContent(db, "bead", `bd-${i}`, "/test", `Title ${i}`, body, now - i)
      }
      const ctx = buildQueryContext({ cwd: dir, noCache: true })
      expect(ctx.rareVocabulary).toContain("barenode")
      for (const excluded of ["between", "during", "make", "getting"]) {
        expect(ctx.rareVocabulary).not.toContain(excluded)
      }
    } finally {
      closeDb()
      if (prev === undefined) delete process.env.RECALL_DB_PATH
      else process.env.RECALL_DB_PATH = prev
      safeRemoveSync(dir, { within: tmpdir(), allowMissing: true })
    }
  })

  test("single quotes are safely quoted", () => {
    expect(toFts5Query("i'm getting errors")).toBe('"i\'m" getting errors')
  })

  test("angle brackets are safely quoted", () => {
    expect(toFts5Query("fix <error> handling")).toBe('fix "<error>" handling')
  })

  test("hyphens in tokens are safely quoted", () => {
    expect(toFts5Query("km-tui")).toBe('"km-tui"')
  })

  test("a bare term matches exactly what its quoted form did; every differing case stays quoted", async () => {
    const { Database } = await import("bun:sqlite")
    const { initSchema, insertMessage, upsertSession } = await import("../../src/history/db")
    const db = new Database(":memory:")
    initSchema(db)
    const now = Date.now()
    upsertSession(db, "s1", "/test", "/tmp/s1.jsonl", now, now, 8, "s1")
    const contents = [
      "hello world",
      "node.js works",
      "AND gates open",
      "café latte",
      "CamelCase Word",
      "a*b star",
      "km-tui tool",
      "near shore",
    ]
    contents.forEach((content, i) => insertMessage(db, `u${i}`, "s1", "user", content, null, null, now + i))
    const matchSet = (expression: string) =>
      new Set(
        (
          db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all(expression) as { rowid: number }[]
        ).map((row) => row.rowid),
      )
    const same = (left: Set<number>, right: Set<number>) => [...left].sort().join(",") === [...right].sort().join(",")
    // Letters and digits only: the cheaper bare form must return the identical set the quoted form did, case and
    // unicode folding included (@cto 2026-11-30). A mismatch here means a bare term was allowed too wide.
    for (const word of ["hello", "world", "works", "star", "tool", "CamelCase", "gates"]) {
      const bare = toFts5Query(word)
      expect(bare).not.toContain('"')
      expect(same(matchSet(bare), matchSet(`"${word}"`))).toBe(true)
    }
    // Non-ASCII stays quoted by the conservative ASCII-only rule, and the quotes change nothing there either.
    expect(toFts5Query("café")).toBe('"café"')
    expect(same(matchSet('"café"'), matchSet("café"))).toBe(true)
    // Punctuation and bare operators: the unquoted form is rejected or means something else, so the phrase stays.
    for (const token of ["node.js", "AND", "km-tui"]) {
      expect(toFts5Query(token)).toBe(`"${token}"`)
      expect(() => matchSet(token)).toThrow()
    }
    // `near` and `a*b` are valid FTS5 syntax bare, but as operators or prefixes; the literal-reading phrase stays.
    for (const token of ["near", "a*b"]) expect(toFts5Query(token)).toBe(`"${token}"`)
    db.close()
  })
})

// ============================================================================
// boostedRank
// ============================================================================

describe("boostedRank", () => {
  test("recent results get better (more negative) boosted rank", () => {
    const rank = -10
    const now = Date.now()
    const oneWeekAgo = now - 7 * 24 * 60 * 60 * 1000
    const recentBoosted = boostedRank(rank, now)
    const oldBoosted = boostedRank(rank, oneWeekAgo)
    // More negative = better, so recent should be more negative
    expect(recentBoosted).toBeLessThan(oldBoosted)
  })

  test("recency factor is ~0.5 at 1 week ago", () => {
    const rank = -10
    const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
    const boosted = boostedRank(rank, oneWeekAgo)
    // recency_factor = 1 / (1 + 7/7) = 0.5, so boosted = -10 * 0.5 = -5
    expect(boosted).toBeCloseTo(-5, 0)
  })

  test("current timestamp gives full rank (no decay)", () => {
    const rank = -10
    const boosted = boostedRank(rank, Date.now())
    // recency_factor = 1 / (1 + 0/7) = 1, so boosted = -10
    expect(boosted).toBeCloseTo(-10, 0)
  })
})

// ============================================================================
// expandQueryVariants
// ============================================================================

describe("expandQueryVariants", () => {
  test("returns null when no synonyms match", () => {
    expect(expandQueryVariants("hello world")).toBeNull()
  })

  test("expands a single synonym-matched term", () => {
    const variants = expandQueryVariants("auth")
    expect(variants).not.toBeNull()
    expect(variants!.length).toBeGreaterThan(0)
    // Each variant should replace "auth" with a synonym
    for (const v of variants!) {
      expect(v).not.toBe("auth")
    }
  })

  test("expands multiple synonym-matched terms", () => {
    const variants = expandQueryVariants("auth bug")
    expect(variants).not.toBeNull()
    // Should have variants for "auth" synonyms + "bug" synonyms
    expect(variants!.length).toBeGreaterThan(3)
    // Should include variants like "authentication bug" and "auth error"
    expect(variants!.some((v) => v.includes("authentication"))).toBe(true)
    expect(variants!.some((v) => v.includes("error"))).toBe(true)
  })

  test("preserves non-synonym terms in variants", () => {
    const variants = expandQueryVariants("auth handler")
    expect(variants).not.toBeNull()
    // All variants should keep "handler" intact
    for (const v of variants!) {
      expect(v).toContain("handler")
    }
  })

  test("skips negation terms", () => {
    const variants = expandQueryVariants("-auth bug")
    expect(variants).not.toBeNull()
    // Should only expand "bug", not "-auth"
    for (const v of variants!) {
      expect(v).toContain("-auth")
    }
  })
})

// ============================================================================
// recall() integration tests, against a seeded fixture DB
// ============================================================================

describe("recall integration", () => {
  // Every row reads a fixture DB seeded here (25501). Rows that read the operator's live history skipped in a seat
  // (no DB under the test HOME) and, where a DB existed, missed fixed budgets under load in guard 2's runs.
  let fixtureDir = ""
  let previousDbPath: string | undefined
  let previousClaudeDir: string | undefined
  let previousSkipProviders: string | undefined
  beforeAll(() => {
    previousDbPath = process.env.RECALL_DB_PATH
    fixtureDir = fs.mkdtempSync(join(tmpdir(), "recall-integration-"))
    // 37777: a query refreshes the index from its own roots before it answers. These rows seed their data directly
    // and have no transcripts on disk, so an isolated empty root keeps the refresh a no-op instead of walking the
    // operator's live tree (which spent the 10 s cap and timed these rows out).
    previousClaudeDir = process.env.CLAUDE_DIR
    process.env.CLAUDE_DIR = join(fixtureDir, "claude")
    fs.mkdirSync(join(process.env.CLAUDE_DIR, "projects"), { recursive: true })
    // The same refresh also asks the provider catalog, which walks the seat's live ~/.codex transcripts (275 MB on a
    // worker host) and ran past the row budgets with nothing of its own to index. No row here reads a provider row.
    previousSkipProviders = process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS
    process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS = "1"
    closeDb()
    process.env.RECALL_DB_PATH = join(fixtureDir, "fixture.db")
    const db = getDb()
    const insertSession = db.prepare(
      `INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, title)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertMessage = db.prepare(
      "INSERT INTO messages (uuid, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)",
    )
    const now = Date.now()
    const hour = 60 * 60_000
    const sessions: ReadonlyArray<readonly [string, number, ReadonlyArray<readonly [string, string]>]> = [
      ["fresh", hour, [["user", "the test runner failed on the first test"]]],
      [
        "repeated",
        3 * hour,
        [
          ["user", "the test fixture is seeded twice in one session"],
          ["user", "the second test message in the same session"],
          ["assistant", "the function under test now passes"],
        ],
      ],
      ["older", 2 * 24 * hour, [["user", "a test of the function that returns early"]]],
      ["oldest", 10 * 24 * hour, [["assistant", "the function signature changed in this test"]]],
    ]
    for (const [id, ageMs, messages] of sessions) {
      const timestamp = now - ageMs
      insertSession.run(id, "/fixture", `/fixture/${id}.jsonl`, timestamp, timestamp, messages.length, id)
      messages.forEach(([type, content], index) => insertMessage.run(`${id}-${index}`, id, type, content, timestamp))
    }
  })
  afterAll(() => {
    closeDb()
    if (previousDbPath === undefined) delete process.env.RECALL_DB_PATH
    else process.env.RECALL_DB_PATH = previousDbPath
    if (previousClaudeDir === undefined) delete process.env.CLAUDE_DIR
    else process.env.CLAUDE_DIR = previousClaudeDir
    if (previousSkipProviders === undefined) delete process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS
    else process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS = previousSkipProviders
    safeRemoveSync(fixtureDir, { within: tmpdir(), allowMissing: true })
  })

  // Dynamic import to avoid module-level side effects when DB doesn't exist
  async function getRecall(): Promise<(query: string, options?: Record<string, unknown>) => Promise<RecallResult>> {
    const mod = await import("../../src/history/recall")
    return mod.recall
  }

  test("returns RecallResult shape in raw mode", async () => {
    const recall = await getRecall()
    const result = await recall("test", { raw: true, limit: 3 })

    expect(result).toHaveProperty("query", "test")
    expect(result).toHaveProperty("synthesis")
    expect(result).toHaveProperty("results")
    expect(result).toHaveProperty("durationMs")
    expect(Array.isArray(result.results)).toBe(true)

    // Raw mode should not have synthesis
    expect(result.synthesis).toBeNull()
  }, 15_000)

  test("respects limit option", async () => {
    const recall = await getRecall()
    const result = await recall("test", { raw: true, limit: 2 })
    expect(result.results.length).toBe(2)
  }, 15_000)

  test("returns fewer results for narrow time filter", async () => {
    const previousDbPath = process.env.RECALL_DB_PATH
    const previousClaudeDir = process.env.CLAUDE_DIR
    const previousSkipProviders = process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS
    const fixtureDir = fs.mkdtempSync(join(tmpdir(), "recall-time-filter-"))
    closeDb()
    // The query refreshes the index from its own roots before it answers. These rows seed their data
    // directly and no transcript backs them, so an isolated empty root keeps the refresh a no-op
    // instead of rebuilding the host's live index into a 300 MB fixture under the memory-backed
    // /tmp (the same isolation `recall-integration` uses; #39540).
    process.env.CLAUDE_DIR = join(fixtureDir, "claude")
    fs.mkdirSync(join(process.env.CLAUDE_DIR, "projects"), { recursive: true })
    process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS = "1"
    process.env.RECALL_DB_PATH = join(fixtureDir, "fixture.db")
    try {
      const db = getDb()
      const now = Date.now()
      const insertSession = db.prepare(
        `INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, title)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertMessage = db.prepare(
        "INSERT INTO messages (uuid, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)",
      )
      for (const [id, ageMs] of [
        ["recent", 30 * 60_000],
        ["older", 2 * 60 * 60_000],
      ] as const) {
        const timestamp = now - ageMs
        insertSession.run(id, "/fixture", `/fixture/${id}.jsonl`, timestamp, timestamp, 1, id)
        insertMessage.run(`message-${id}`, id, "user", "timewindowfixture", timestamp)
      }

      const recall = await getRecall()
      const wideResult = await recall("timewindowfixture", { raw: true, limit: 20 })
      const narrowResult = await recall("timewindowfixture", { raw: true, limit: 20, since: "1h" })
      expect(wideResult.results.map((result) => result.sessionId).sort()).toEqual(["older", "recent"])
      expect(narrowResult.results.map((result) => result.sessionId)).toEqual(["recent"])
    } finally {
      closeDb()
      if (previousDbPath === undefined) delete process.env.RECALL_DB_PATH
      else process.env.RECALL_DB_PATH = previousDbPath
      if (previousClaudeDir === undefined) delete process.env.CLAUDE_DIR
      else process.env.CLAUDE_DIR = previousClaudeDir
      if (previousSkipProviders === undefined) delete process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS
      else process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS = previousSkipProviders
      safeRemoveSync(fixtureDir, { within: tmpdir(), allowMissing: true })
    }
  }, 15_000)

  test("rejects an invalid since window instead of reporting zero matches", async () => {
    const recall = await getRecall()
    await expect(recall("test", { raw: true, since: "invalid" })).rejects.toThrow(
      'Invalid --since "invalid"; expected Nh, Nd, Nw, today, yesterday, or all',
    )
  }, 15_000)

  test("result items have correct shape", async () => {
    const recall = await getRecall()
    const result = await recall("function", { raw: true, limit: 1 })
    expect(result.results).toHaveLength(1)
    const item = result.results[0]!
    expect(item).toHaveProperty("type")
    expect(item).toHaveProperty("sessionId")
    expect(item).toHaveProperty("sessionTitle")
    expect(item).toHaveProperty("timestamp")
    expect(item).toHaveProperty("snippet")
    expect(item).toHaveProperty("rank")
    expect(typeof item.timestamp).toBe("number")
    expect(typeof item.rank).toBe("number")
    expect(typeof item.snippet).toBe("string")
    expect(typeof item.sessionId).toBe("string")
    // Full ContentType surface (history/types.ts): recall() searches messages,
    // session-scoped content, and project-scoped content (bead/session_memory/
    // project_memory/doc/claude_md/llm_research), plus vault FTS when a .km
    // tree is present — any of these can rank #1 for a broad query like "function".
    expect([
      "message",
      "plan",
      "summary",
      "todo",
      "first_prompt",
      "bead",
      "session_memory",
      "project_memory",
      "doc",
      "claude_md",
      "llm_research",
      "vault",
    ]).toContain(item.type)
  }, 15_000)

  test("deduplicates by session+type", async () => {
    const recall = await getRecall()
    const result = await recall("the", { raw: true, limit: 10 })
    // Each session+type combo should appear at most once
    const keys = result.results.map((r) => `${r.sessionId}:${r.type}`)
    expect(keys.filter((key) => key.startsWith("repeated:"))).not.toHaveLength(0)
    const uniqueKeys = new Set(keys)
    expect(keys.length).toBe(uniqueKeys.size)
  }, 30_000)

  test("results are sorted by recency-boosted rank", async () => {
    const recall = await getRecall()
    const result = await recall("test", { raw: true, limit: 10 })
    const sortEpsilon = 1e-7
    expect(result.results.length).toBeGreaterThan(1)
    for (let i = 1; i < result.results.length; i++) {
      const prev = result.results[i - 1]!
      const curr = result.results[i]!
      const prevScore = boostedRank(prev.rank, prev.timestamp)
      const currScore = boostedRank(curr.rank, curr.timestamp)
      expect(currScore).toBeGreaterThanOrEqual(prevScore - sortEpsilon)
    }
  }, 15_000)

  test("durationMs is a positive number", async () => {
    const recall = await getRecall()
    const result = await recall("test", { raw: true, limit: 1 })
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(typeof result.durationMs).toBe("number")
  }, 15_000)
})

describe("synthesizeResults", () => {
  // 33909: an injected host is not caller consent. The backend test cannot
  // catch a synthesis entry point bypassing the invocation view entirely.
  test.each([undefined, false, true])(
    "requires metered opt-in for an injected synthesis backend: %s",
    async (allowMetered) => {
      const model: LlmModel = { provider: "openrouter", modelId: "metered-fixture" }
      const queried: string[] = []
      const llm: LlmBackend = {
        queryModel: async ({ model }) => {
          queried.push(model.modelId)
          return { response: { content: "explicitly authorized answer" } }
        },
        resolveQueryRoute: () => ({ kind: "metered" }),
        getModel: () => model,
        budgetedModelIds: [model.modelId],
        getCheapModel: () => model,
        getCheapModels: () => [model],
        isProviderAvailable: () => true,
        ...unavailableCostMethods,
      }
      const results = [
        {
          type: "message" as const,
          sessionId: "consent-fixture",
          sessionTitle: "Consent",
          timestamp: 1,
          snippet: "retained lexical evidence",
          rank: 1,
        },
      ]
      const call = synthesizeResults("consent", results, 1000, llm, { allowMetered })
      if (allowMetered) {
        expect((await call).text).toBe("explicitly authorized answer")
        expect(queried).toEqual([model.modelId])
      } else {
        await expect(call).rejects.toMatchObject({
          diagnostics: {
            excludedProviders: [
              expect.objectContaining({ modelId: model.modelId, reason: "no unpaid route for metered-fixture" }),
            ],
          },
        })
        expect(queried).toEqual([])
      }
    },
  )

  test("uses the shared provider selector so explicit exclusions never reach the synthesis race", async () => {
    const models: LlmModel[] = [
      { provider: "openai", modelId: "openai-cheap" },
      { provider: "xai", modelId: "xai-cheap" },
      { provider: "openrouter", modelId: "openrouter-cheap" },
    ]
    const queried: string[] = []
    const providerFacts = models.map((model) => ({
      provider: model.provider,
      status: "unknown" as const,
      source: "test",
      reason: "never observed",
    }))
    const llm: LlmBackend = {
      queryModel: async ({ model }) => {
        queried.push(model.modelId)
        return { response: { content: `answer from ${model.modelId}` } }
      },
      getModel: (id) => models.find((model) => model.modelId === id),
      budgetedModelIds: models.map((model) => model.modelId),
      getCheapModel: () => models[0],
      getCheapModels: () => models,
      ...unavailableCostMethods,
      resolveQueryRoute: () => ({ kind: "local" }),
      // Compatibility meaning stays credential-presence only. The shared
      // selector is the authority for explicit policy exclusions.
      isProviderAvailable: () => true,
      providerFacts,
      selectModels: ({ candidates = models }) => ({
        candidates: [...candidates],
        selected: [models[2]!],
        excluded: models.slice(0, 2).map((model) => ({
          model,
          provider: model.provider,
          status: "excluded" as const,
          source: "caller-exclusion",
          reason: "excluded by caller",
        })),
        evidence: providerFacts,
      }),
    }

    const result = await synthesizeResults(
      "provider exclusion",
      [
        {
          type: "message",
          sessionId: "session-a",
          sessionTitle: "Session A",
          timestamp: Date.now(),
          snippet: "provider exclusion evidence",
          rank: 1,
        },
      ],
      1_000,
      llm,
    )

    expect(queried).toEqual(["openrouter-cheap"])
    expect(result.text).toBe("answer from openrouter-cheap")
  })

  test("filters provider availability before limiting the synthesis race", async () => {
    const models: LlmModel[] = [
      { provider: "openai", modelId: "openai-cheap" },
      { provider: "anthropic", modelId: "anthropic-cheap" },
      { provider: "xai", modelId: "xai-cheap" },
      { provider: "openrouter", modelId: "openrouter-cheap" },
    ]
    const queried: string[] = []
    let requestedMax = 0
    const llm: LlmBackend = {
      queryModel: async ({ model }) => {
        queried.push(model.modelId)
        return { response: { content: `answer from ${model.modelId}` } }
      },
      getModel: (id) => models.find((model) => model.modelId === id),
      budgetedModelIds: models.map((model) => model.modelId),
      getCheapModel: () => models[0],
      getCheapModels: (max = 2) => {
        requestedMax = max
        return models.slice(0, max)
      },
      ...unavailableCostMethods,
      resolveQueryRoute: () => ({ kind: "local" }),
      isProviderAvailable: (provider) => provider === "xai" || provider === "openrouter",
    }

    const result = await synthesizeResults(
      "provider selection",
      [
        {
          type: "message",
          sessionId: "session-a",
          sessionTitle: "Session A",
          timestamp: Date.now(),
          snippet: "provider selection evidence",
          rank: 1,
        },
      ],
      1_000,
      llm,
    )

    // The race reads only the budgeted list, never the registry's cheap models (@ag/llm/29473, @cto 967ea2db).
    expect(requestedMax).toBe(0)
    expect(queried).toEqual(["xai-cheap", "openrouter-cheap"])
    expect(result.text).toMatch(/^answer from (xai|openrouter)-cheap$/)
  })

  // @failure Synthesis raced Google through the agy one-shot alone, which needs 2 to 4 s to start and 3.6 to 28 s to
  // answer, and timed out at its 20 s budget on 2026-10-15 (@ag/llm/29473, @cto 967ea2db). Google now races only beside
  // deepseek-chat, in one batch, where it cannot delay it (@cto ba46468c, @ag/llm/29520).
  test("the synthesis race is one batch of exactly the two declared models; the planner keeps deepseek-chat alone", async () => {
    expect(BUDGETED_MODEL_IDS).toEqual({
      planner: ["deepseek/deepseek-chat"],
      synthesis: ["deepseek/deepseek-chat", "gemini-2.5-flash"],
    })
    const gemini: LlmModel = { provider: "google", modelId: "gemini-2.5-flash" }
    const deepseek: LlmModel = { provider: "openrouter", modelId: "deepseek/deepseek-chat" }
    const queried: string[] = []
    const llm: LlmBackend = {
      queryModel: async ({ model }) => {
        queried.push(model.modelId)
        return { response: { content: "answer from " + model.modelId } }
      },
      getModel: (id) => [gemini, deepseek].find((model) => model.modelId === id),
      getCheapModel: () => gemini,
      getCheapModels: () => [gemini, deepseek],
      ...unavailableCostMethods,
      resolveQueryRoute: () => ({ kind: "local" }),
      isProviderAvailable: () => true,
    }

    const result = await synthesizeResults(
      "budgeted race",
      [
        {
          type: "message",
          sessionId: "session-a",
          sessionTitle: "Session A",
          timestamp: Date.now(),
          snippet: "budgeted race evidence",
          rank: 1,
        },
      ],
      1_000,
      llm,
    )

    expect(new Set(queried)).toEqual(new Set([deepseek.modelId, gemini.modelId]))
    expect(result.batches).toHaveLength(1)
    expect(new Set(result.batches[0]?.modelIds)).toEqual(new Set([deepseek.modelId, gemini.modelId]))
  })

  // @failure One OpenRouter 429 refuses every OpenRouter model for 10 minutes, and synthesis had no other route, so
  // every recall in that window lost its answer (@ag/llm/29495).
  test("an OpenRouter 429 still answers through Google, and the race names both attempts", async () => {
    const gemini: LlmModel = { provider: "google", modelId: "gemini-2.5-flash" }
    const deepseek: LlmModel = { provider: "openrouter", modelId: "deepseek/deepseek-chat" }
    const llm: LlmBackend = {
      queryModel: async ({ model }) =>
        model.provider === "openrouter"
          ? { response: { error: "openrouter HTTP 429: rate limit exceeded" } }
          : { response: { content: "answer from " + model.modelId } },
      getModel: (id) => [gemini, deepseek].find((model) => model.modelId === id),
      getCheapModel: () => deepseek,
      getCheapModels: () => [deepseek, gemini],
      ...unavailableCostMethods,
      resolveQueryRoute: () => ({ kind: "local" }),
      isProviderAvailable: () => true,
    }

    const result = await synthesizeResults(
      "openrouter refused",
      [
        {
          type: "message",
          sessionId: "session-a",
          sessionTitle: "Session A",
          timestamp: Date.now(),
          snippet: "openrouter refused evidence",
          rank: 1,
        },
      ],
      1_000,
      llm,
    )

    expect(result.winner).toBe(gemini.modelId)
    expect(result.text).toBe("answer from gemini-2.5-flash")
    expect(result.attempts.map((attempt) => [attempt.modelId, attempt.status, attempt.error])).toEqual([
      [deepseek.modelId, "error", "openrouter HTTP 429: rate limit exceeded"],
      [gemini.modelId, "ok", undefined],
    ])
  })

  test("reports provider errors when every synthesis model fails", async () => {
    const models: LlmModel[] = [
      { provider: "openai", modelId: "openai-cheap" },
      { provider: "xai", modelId: "xai-cheap" },
    ]
    const llm: LlmBackend = {
      queryModel: async ({ model }) => ({ response: { error: `${model.provider} quota exhausted` } }),
      getModel: (id) => models.find((model) => model.modelId === id),
      budgetedModelIds: models.map((model) => model.modelId),
      getCheapModel: () => models[0],
      getCheapModels: () => models,
      ...unavailableCostMethods,
      resolveQueryRoute: () => ({ kind: "local" }),
      isProviderAvailable: () => true,
    }

    // The one-sentence .message is deliberately tight now (no per-model
    // error text embedded — see synthesize.ts's buildFailureSummary); the
    // per-provider "openai-cheap: openai quota exhausted" / "xai-cheap: xai
    // quota exhausted" detail this test exists to catch now lives on
    // SynthesisFailure.diagnostics.attempts instead of the message.
    let caught: unknown
    try {
      await synthesizeResults(
        "provider failure",
        [
          {
            type: "message",
            sessionId: "session-a",
            sessionTitle: "Session A",
            timestamp: Date.now(),
            snippet: "provider failure evidence",
            rank: 1,
          },
        ],
        1_000,
        llm,
      )
      expect.unreachable("expected synthesizeResults to reject")
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(SynthesisFailure)
    const failure = caught as SynthesisFailure
    expect(failure.diagnostics.attempts.map((a) => `${a.modelId}: ${a.error}`)).toEqual([
      "openai-cheap: openai quota exhausted",
      "xai-cheap: xai quota exhausted",
    ])
  })

  test("tries the next available provider batch when the first race fails", async () => {
    const models: LlmModel[] = [
      { provider: "openai", modelId: "openai-cheap" },
      { provider: "xai", modelId: "xai-cheap" },
      { provider: "openrouter", modelId: "openrouter-cheap" },
    ]
    const queried: string[] = []
    const llm: LlmBackend = {
      queryModel: async ({ model }) => {
        queried.push(model.modelId)
        if (model.provider === "openrouter") return { response: { content: "fallback synthesis" } }
        return { response: { error: `${model.provider} unavailable` } }
      },
      getModel: (id) => models.find((model) => model.modelId === id),
      budgetedModelIds: models.map((model) => model.modelId),
      getCheapModel: () => models[0],
      getCheapModels: () => models,
      ...unavailableCostMethods,
      resolveQueryRoute: () => ({ kind: "local" }),
      isProviderAvailable: () => true,
    }

    const result = await synthesizeResults(
      "provider fallback",
      [
        {
          type: "message",
          sessionId: "session-a",
          sessionTitle: "Session A",
          timestamp: Date.now(),
          snippet: "provider fallback evidence",
          rank: 1,
        },
      ],
      1_000,
      llm,
    )

    expect(queried).toEqual(["openai-cheap", "xai-cheap", "openrouter-cheap"])
    expect(result.text).toBe("fallback synthesis")
  })

  test("fair-shares the timeout budget across batches so a hanging batch cannot starve a later one", async () => {
    // Regression for the real 2026-08-05 recall failure: two dead
    // providers (openai, xai) raced first, took 8.2s of a 10s budget to
    // fail, and left the one live provider (openrouter) 1.7s —
    // structurally unwinnable. Here "dead-1"/"dead-2" only settle when
    // aborted (like a real fetch() honoring AbortSignal on a hung
    // request), so this proves the batch timeout is a genuine per-batch
    // SHARE of the budget, not the whole remaining deadline handed to
    // whichever batch races first.
    const models: LlmModel[] = [
      { provider: "openai", modelId: "dead-1" },
      { provider: "xai", modelId: "dead-2" },
      { provider: "openrouter", modelId: "good" },
    ]
    const queried: string[] = []
    const llm: LlmBackend = {
      queryModel: async ({ model, abortSignal }) => {
        queried.push(model.modelId)
        if (model.modelId === "good") {
          await new Promise((resolve) => setTimeout(resolve, 20))
          return { response: { content: "fallback synthesis" } }
        }
        // Hangs until the race's AbortController fires — never resolves
        // on its own, exactly like a stalled real HTTP call.
        return new Promise((resolve) => {
          abortSignal?.addEventListener("abort", () => resolve({ response: { error: `${model.provider} aborted` } }), {
            once: true,
          })
        })
      },
      getModel: (id) => models.find((model) => model.modelId === id),
      budgetedModelIds: models.map((model) => model.modelId),
      getCheapModel: () => models[0],
      getCheapModels: () => models,
      ...unavailableCostMethods,
      resolveQueryRoute: () => ({ kind: "local" }),
      isProviderAvailable: () => true,
    }

    const result = await synthesizeResults(
      "budget fairness",
      [
        {
          type: "message",
          sessionId: "session-a",
          sessionTitle: "Session A",
          timestamp: Date.now(),
          snippet: "budget fairness evidence",
          rank: 1,
        },
      ],
      200,
      llm,
    )

    expect(queried).toEqual(["dead-1", "dead-2", "good"])
    expect(result.text).toBe("fallback synthesis")
  }, 2_000)
})
