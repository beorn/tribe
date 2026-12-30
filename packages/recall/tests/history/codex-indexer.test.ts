/**
 * @reach fs-walk <fixture-only: Codex indexer tests walk temporary session trees>
 */
import { Database } from "bun:sqlite"
import {
  writeFileSync,
  readFileSync,
  mkdtempSync,
  chmodSync,
  mkdirSync,
  renameSync,
  utimesSync,
  existsSync,
  statSync,
  realpathSync,
} from "node:fs"
import { safeRemoveSync } from "removely"
import { createHash } from "node:crypto"
import { tmpdir, homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { initSchema } from "../../src/history/db-schema.ts"
import {
  getSession,
  getSessionContext,
  upsertSession,
  insertMessage,
  ftsSearchWithSnippet,
} from "../../src/history/db-queries.ts"
import { getSessionStatus } from "../helpers/db-queries.ts"
import { closeDb } from "../../src/history/db.ts"
import {
  resolveAgBin,
  fetchCodexCatalog,
  indexCodexTranscripts,
  safeRollback,
  type CodexCatalog,
} from "../../src/history/codex-indexer.ts"
// indexer.ts memoizes the parsed .recall-ignore list, so a fresh module graph
// per test is what the removed resetIgnoreCache export used to give. Rebinding
// these names in beforeEach keeps every call site unchanged. Only the rebound
// names come from the fresh graph; cmdIndex and closeDb stay on the static
// graph (through sessions.ts and db.ts), which keeps closeDb paired with
// cmdIndex's connection. No cmdIndex test writes a .recall-ignore, and the memo
// re-reads on mtime change.
import type * as Indexer from "../../src/history/indexer.ts"
let rebuildIndex: typeof Indexer.rebuildIndex
let isRecallIgnored: typeof Indexer.isRecallIgnored
import { getPersistedFailedSessions } from "../../src/lib/status.ts"
import { cmdIndex } from "../../src/lib/sessions.ts"
import { refreshIndexForQuery, reportQueryRefresh } from "../../src/history/query-refresh.ts"
import { OUTPUT_FOR_MS, SAID_ONLY, thinOldSessions, WHOLE_FOR_MS, WITHOUT_OUTPUT } from "../../src/history/said.ts"

const runReal = Boolean(
  process.env.TEST_REAL_PRODUCER === "1" ||
  process.env.RUN_REAL_PRODUCER === "1" ||
  (process.env.AG_BIN && existsSync(process.env.AG_BIN)),
)
const realProducerEntry = process.env.AG_REAL_PRODUCER_ENTRY || process.env.AG_BIN
const nativeFixtures = process.env.AG_TRANSCRIPT_FIXTURES
const nativeReady = runReal && Boolean(realProducerEntry && nativeFixtures)

// Fixtures passed to the Recall CLI must match its on-disk permission contract.
function privateIndex(file: string): Database {
  writeFileSync(file, "", { mode: 0o600, flag: "wx" })
  return new Database(file)
}

describe("Codex Transcript Indexer", () => {
  let tempDir: string
  let db: Database
  let origClaudeDir: string | undefined

  beforeEach(async () => {
    vi.resetModules()
    ;({ rebuildIndex, isRecallIgnored } = await import("../../src/history/indexer.ts"))
    tempDir = mkdtempSync(join(tmpdir(), "recall-codex-test-"))
    origClaudeDir = process.env.CLAUDE_DIR
    const testClaudeDir = join(tempDir, "isolated-claude")
    mkdirSync(join(testClaudeDir, "projects"), { recursive: true })
    process.env.CLAUDE_DIR = testClaudeDir
    db = new Database(":memory:")
    initSchema(db)
  })

  afterEach(() => {
    process.exitCode = 0
    closeDb()
    if (origClaudeDir !== undefined) {
      process.env.CLAUDE_DIR = origClaudeDir
    } else {
      delete process.env.CLAUDE_DIR
    }
    db.close()
    // Every fixture lives under one per-test tempDir whose query-index.db is hundreds of MB; a
    // killed run left it behind on the memory-backed /tmp (#39540). Remove it on the normal path.
    safeRemoveSync(tempDir, { within: realpathSync(tmpdir()), allowMissing: true })
  })

  function makeMockAg(content: string): string {
    const scriptPath = join(tempDir, `mock-ag-${Math.random().toString(36).slice(2)}.ts`)
    writeFileSync(
      scriptPath,
      `#!/usr/bin/env bun
${content}
`,
    )
    chmodSync(scriptPath, 0o755)
    return scriptPath
  }

  async function searchRefreshedProvider(db: Database, agBin: string, query: string): Promise<void> {
    db.prepare("INSERT INTO index_meta (key, value) VALUES ('last_rebuild', ?)").run(new Date().toISOString())
    const child = Bun.spawn(
      [process.execPath, fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), query, "--raw", "--json"],
      {
        env: { ...process.env, AG_BIN: agBin, RECALL_DB_PATH: db.filename, RECALL_PROFILE_ROOTS: "off" },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code, stderr).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ total: 1, results: [{ snippet: expect.stringContaining(query) }] })
  }

  test("query refresh makes an appended Codex turn searchable before the scheduled index", async () => {
    const transcript = join(tempDir, "rollout-query-refresh.jsonl")
    const timestamp = new Date().toISOString()
    const header = JSON.stringify({
      type: "session_meta",
      payload: { id: "query-refresh-provider", cwd: "/fixture", timestamp },
    })
    const turn = (message: string) =>
      JSON.stringify({ type: "event_msg", timestamp, payload: { type: "user_message", message } })
    const older = [header, turn("queryrefresholdercontrol")].join("\n") + "\n"
    writeFileSync(transcript, older)
    const agBin = makeFixtureProducer()
    using queryDb = privateIndex(join(tempDir, "query-index.db"))
    initSchema(queryDb)

    await indexCodexTranscripts(queryDb, { agBin, incremental: true })
    expect(ftsSearchWithSnippet(queryDb, "queryrefresholdercontrol").results).toHaveLength(1)
    writeFileSync(transcript, older + turn("queryrefreshfreshturn") + "\n")
    expect(ftsSearchWithSnippet(queryDb, "queryrefreshfreshturn").results).toHaveLength(0)

    await searchRefreshedProvider(queryDb, agBin, "queryrefreshfreshturn")

    expect(ftsSearchWithSnippet(queryDb, "queryrefreshfreshturn").results).toHaveLength(1)
  })

  test("query refresh reports both provider scopes when the Ag catalog reaches the cap", async () => {
    const agBin = makeMockAg(`
if (!process.argv.includes("--changed-since")) throw new Error("expected bounded catalog")
await Bun.sleep(30_000)
`)
    using queryDb = privateIndex(join(tempDir, "query-index.db"))
    initSchema(queryDb)

    const refreshed = await refreshIndexForQuery(queryDb, {
      agBin,
      capMs: 150,
      profileRoots: { roots: [], failures: [] },
    })

    expect(refreshed.providerPartial).toEqual([
      { provider: "codex", reason: "the refresh reached its 0.15s cap" },
      { provider: "grok", reason: "the refresh reached its 0.15s cap" },
    ])
  })

  test("query refresh commits the requested session before an unrelated export exhausts the budget", async () => {
    const blocked = join(tempDir, "rollout-blocked.jsonl")
    const requested = join(tempDir, "rollout-requested.jsonl")
    const now = new Date()
    const timestamp = now.toISOString()
    for (const [file, id] of [
      [blocked, "blocked"],
      [requested, "requested"],
    ] as const) {
      const rows = [
        { type: "session_meta", payload: { id, cwd: "/fixture", timestamp } },
        { type: "event_msg", timestamp, payload: { type: "user_message", message: "priorityrefreshneedle" } },
      ]
      writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    }
    utimesSync(requested, now, new Date(now.getTime() - 10_000))
    const fixtureAg = makeFixtureProducer()
    const agBin = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("export") && args.includes(${JSON.stringify(blocked)})) await Bun.sleep(30_000)
const child = Bun.spawn([${JSON.stringify(fixtureAg)}, ...args], { stdio: ["ignore", "inherit", "inherit"] })
process.exit(await child.exited)
`)
    using queryDb = privateIndex(join(tempDir, "query-index.db"))
    initSchema(queryDb)

    const refreshed = await refreshIndexForQuery(queryDb, {
      agBin,
      session: "codex:requested",
      capMs: 1_500,
      profileRoots: { roots: [], failures: [] },
    })

    expect(refreshed).toMatchObject({ indexed: 1, providerPartial: [{ provider: "codex" }] })
    expect(ftsSearchWithSnippet(queryDb, "priorityrefreshneedle").results).toMatchObject([
      { session_id: "codex:requested" },
    ])
  })

  test("a conversation whose program names no start begins with its first message", async () => {
    const first = Date.now() - 7_200_000
    const turn = (at: number) =>
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(at).toISOString(),
        payload: { type: "user_message", message: `said at ${at}` },
      })
    const header = JSON.stringify({ type: "session_meta", payload: { id: "no-start", cwd: "/fixture" } })
    writeFileSync(
      join(tempDir, "rollout-no-start.jsonl"),
      [header, turn(first), turn(first + 3_600_000)].join("\n") + "\n",
    )

    await indexCodexTranscripts(db, { full: true, agBin: makeFixtureProducer() })

    expect(getSession(db, "codex:no-start")).toMatchObject({ created_at: first, message_count: 2 })
  })

  test("query refresh reads the newest conversation alone and all others in one Ag call", async () => {
    const now = Date.now()
    for (const [at, id] of ["newest", "second", "third", "fourth"].entries()) {
      const file = join(tempDir, `rollout-${id}.jsonl`)
      const timestamp = new Date(now - at * 10_000)
      const rows = [
        { type: "session_meta", payload: { id, cwd: "/fixture", timestamp: timestamp.toISOString() } },
        {
          type: "event_msg",
          timestamp: timestamp.toISOString(),
          payload: { type: "user_message", message: `onecallneedle ${id}` },
        },
      ]
      writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
      utimesSync(file, timestamp, timestamp)
    }
    const calls = join(tempDir, "ag-calls.txt")
    const fixtureAg = makeFixtureProducer()
    const agBin = makeMockAg(`
const args = process.argv.slice(2)
const named = args.filter((arg) => arg.endsWith(".jsonl")).map((arg) => arg.replace(/^.*rollout-|\\.jsonl$/g, ""))
if (args.includes("export")) require("node:fs").appendFileSync(${JSON.stringify(calls)}, named.join(" ") + "\\n")
const child = Bun.spawn([${JSON.stringify(fixtureAg)}, ...args], { stdio: ["ignore", "inherit", "inherit"] })
process.exit(await child.exited)
`)
    using queryDb = privateIndex(join(tempDir, "query-index.db"))
    initSchema(queryDb)

    const refreshed = await refreshIndexForQuery(queryDb, { agBin, profileRoots: { roots: [], failures: [] } })

    expect(refreshed).toMatchObject({ indexed: 4, providerPartial: [] })
    expect(ftsSearchWithSnippet(queryDb, "onecallneedle").results).toHaveLength(4)
    expect(readFileSync(calls, "utf8")).toBe("newest\nsecond third fourth\n")
  })

  function makeFixtureProducer(isolatedHome?: string): string {
    const homeVal = isolatedHome ?? tempDir
    const tsPath = join(tempDir, `fixture-ag-${Math.random().toString(36).slice(2)}.ts`)
    const shPath = join(tempDir, `fixture-ag-${Math.random().toString(36).slice(2)}.sh`)
    const content = `import * as fs from "node:fs"
import * as path from "node:path"

const homeDir = ${JSON.stringify(homeVal)}
const args = process.argv.slice(2)
const command = args[0]
const subcommand = args[1]

function findFiles(dir: string, ext: string): string[] {
  const results: string[] = []
  if (!fs.existsSync(dir)) return results
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        results.push(...findFiles(full, ext))
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        results.push(full)
      }
    }
  } catch {}
  return results
}

interface DiscoveredSession {
  path: string
  nativeId: string
  account: string | null
  key: string
  sizeBytes: number
  mtimeMs: number
  cwd: string | null
  createdAt: string | null
  aside?: boolean
}

function discoverSessions(): DiscoveredSession[] {
  const allJsonl = findFiles(homeDir, ".jsonl")
  const results: DiscoveredSession[] = []
  for (const f of allJsonl) {
    try {
      const st = fs.statSync(f)
      const content = fs.readFileSync(f, "utf8")
      const lines = content.split("\\n")
      const firstLine = lines.find((l) => l.trim().length > 0)
      if (!firstLine) continue
      const parsed = JSON.parse(firstLine)
      if (parsed.type !== "session_meta" || !parsed.payload?.id) continue
      const nativeId = parsed.payload.id
      const cwd = parsed.payload.cwd ?? null
      const createdAt = parsed.payload.timestamp ?? null
      let account: string | null = null
      const profMatch = f.match(/\\/profiles\\/codex\\/([^\\/]+)\\//)
      if (profMatch) {
        account = profMatch[1]!
      }
      const key = account ? \`codex:\${account}:\${nativeId}\` : \`codex:\${nativeId}\`
      results.push({
        path: f,
        nativeId,
        account,
        key,
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        cwd,
        createdAt,
        aside: path.basename(f).startsWith("archive-"),
      })
    } catch {}
  }
  return results
}

if (command === "transcript" && subcommand === "list") {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  const sessions = discoverSessions()
  const byId = new Map<string, DiscoveredSession[]>()
  for (const s of sessions) {
    const list = byId.get(s.nativeId) ?? []
    list.push(s)
    byId.set(s.nativeId, list)
  }

  let canonicalCount = 0
  let ambiguousCount = 0

  for (const [nativeId, copies] of byId.entries()) {
    const live = copies.filter((c) => !c.aside)
    if (live.length === 1) {
      canonicalCount++
      const copy = live[0]!
      console.log(
        JSON.stringify({
          kind: "session",
          provider: "codex",
          nativeId,
          canonicalPath: copy.path,
          copies: copies.map((c) => ({
            path: c.path,
            account: c.account,
            sizeBytes: c.sizeBytes,
            mtimeMs: c.mtimeMs,
            lastEventAtMs: null,
            decision: c.aside ? "stale" : "canonical",
            key: c.key,
            kind: c.aside ? "archived-prefix" : "rollout",
          })),
          status: "canonical",
          key: copy.key,
        }),
      )
    } else {
      ambiguousCount++
      console.log(
        JSON.stringify({
          kind: "session",
          provider: "codex",
          nativeId,
          canonicalPath: null,
          copies: copies.map((c) => ({
            path: c.path,
            account: c.account,
            sizeBytes: c.sizeBytes,
            mtimeMs: c.mtimeMs,
            lastEventAtMs: null,
            decision: "ambiguous",
            key: c.key,
          })),
          status: "ambiguous",
          key: null,
        }),
      )
    }
  }

  console.log(
    JSON.stringify({
      kind: "done",
      discovered: sessions.length,
      canonical: canonicalCount,
      ambiguous: ambiguousCount,
      stale: 0,
      invalid: 0,
    }),
  )
  process.exit(0)
}

if (command === "transcript" && subcommand === "export") {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))

  let targetPaths: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--path" && args[i + 1]) {
      targetPaths.push(path.resolve(args[i + 1]!))
      i++
    }
  }
  const pathsIdx = args.indexOf("--paths")
  if (pathsIdx !== -1) {
    let i = pathsIdx + 1
    while (i < args.length && !args[i]!.startsWith("-")) {
      targetPaths.push(path.resolve(args[i]!))
      i++
    }
  }

  let sessions = discoverSessions()
  if (targetPaths.length > 0) {
    sessions = sessions.filter((s) => targetPaths.includes(path.resolve(s.path)))
    for (const tp of targetPaths) {
      if (!sessions.some((s) => path.resolve(s.path) === tp)) {
        try {
          const st = fs.statSync(tp)
          const content = fs.readFileSync(tp, "utf8")
          const lines = content.split("\\n")
          const firstLine = lines.find((l) => l.trim().length > 0)
          if (firstLine) {
            const parsed = JSON.parse(firstLine)
            if (parsed.type === "session_meta" && parsed.payload?.id) {
              const nativeId = parsed.payload.id
              const key = \`codex:\${nativeId}\`
              sessions.push({
                path: tp,
                nativeId,
                account: null,
                key,
                sizeBytes: st.size,
                mtimeMs: Math.round(st.mtimeMs),
                cwd: parsed.payload.cwd ?? null,
                createdAt: parsed.payload.timestamp ?? null,
              })
            }
          }
        } catch {}
      }
    }
  }

  const byId = new Map<string, DiscoveredSession[]>()
  for (const s of sessions) {
    const list = byId.get(s.nativeId) ?? []
    list.push(s)
    byId.set(s.nativeId, list)
  }

  let totalExportedRows = 0
  let sessionExportCount = 0

  for (const [nativeId, named] of byId.entries()) {
    sessionExportCount++
    const live = named.filter((c) => !c.aside)
    const copies = live.length > 0 ? live : named
    const isAmbiguous = copies.length > 1
    const stableKeys = copies.map((c) => c.key)
    const sessionKey = isAmbiguous ? null : copies[0]!.key
    const primary = copies[0]!

    console.log(
      JSON.stringify({
        kind: "session",
        provider: "codex",
        nativeId,
        sessionKey,
        key: sessionKey,
        keys: stableKeys,
        path: primary.path,
        home: homeDir,
        account: primary.account,
        cwd: primary.cwd,
        createdAt: primary.createdAt,
        sizeBytes: primary.sizeBytes,
        mtimeMs: primary.mtimeMs,
        copies: copies.map((c) => ({
          path: c.path,
          account: c.account,
          sizeBytes: c.sizeBytes,
          mtimeMs: c.mtimeMs,
          lastEventAtMs: null,
          decision: isAmbiguous ? "ambiguous" : "canonical",
          key: c.key,
        })),
      }),
    )

    let sessionRows = 0
    for (const copy of copies) {
      try {
        const content = fs.readFileSync(copy.path, "utf8")
        const lines = content.split("\\n")
        let lineNumber = 0
        for (const line of lines) {
          lineNumber++
          const trimmed = line.trim()
          if (!trimmed) continue
          const parsed = JSON.parse(trimmed)
          if (parsed.type === "event_msg") {
            const payload = parsed.payload
            if (payload?.type === "user_message" && typeof payload.message === "string") {
              sessionRows++
              console.log(
                JSON.stringify({
                  kind: "row",
                  sessionKey: copy.key,
                  line: lineNumber,
                  role: "user",
                  text: payload.message,
                  timestamp: parsed.timestamp ?? primary.createdAt,
                  recordKind: "event_msg",
                  duplicateOf: null,
                }),
              )
            }
          } else if (parsed.type === "response_item") {
            const payload = parsed.payload
            if (payload?.type === "message") {
              const role = payload.role ?? "assistant"
              let text = ""
              if (Array.isArray(payload.content)) {
                for (const item of payload.content) {
                  if (item?.type === "text" && item.text) {
                    text += item.text
                  }
                }
              } else if (typeof payload.content === "string") {
                text = payload.content
              }
              if (text) {
                sessionRows++
                console.log(
                  JSON.stringify({
                    kind: "row",
                    sessionKey: copy.key,
                    line: lineNumber,
                    role,
                    text,
                    timestamp: parsed.timestamp ?? primary.createdAt,
                    recordKind: "response_item",
                    duplicateOf: null,
                  }),
                )
              }
            }
          }
        }
      } catch {}
    }

    totalExportedRows += sessionRows
    console.log(
      JSON.stringify({
        kind: "end",
        nativeId,
        keys: stableKeys,
        rows: sessionRows,
        skipped: 0,
        status: "complete",
      }),
    )
  }

  console.log(
    JSON.stringify({
      kind: "done",
      sessions: sessionExportCount,
      rows: totalExportedRows,
      errors: 0,
    }),
  )
  process.exit(0)
}

process.exit(0)
`
    writeFileSync(tsPath, content)
    writeFileSync(
      shPath,
      `#!/bin/sh
export HOME="${homeVal}"
exec bun "${tsPath}" "$@"
`,
    )
    chmodSync(shPath, 0o755)
    return shPath
  }

  function makeRealAg(isolatedHome?: string): string {
    const realAgEntry = process.env.AG_REAL_PRODUCER_ENTRY || process.env.AG_BIN
    if (!realAgEntry) {
      throw new Error(
        "makeRealAg: AG_REAL_PRODUCER_ENTRY or AG_BIN is required for real-producer tests; no sibling repository lookup",
      )
    }
    if (!existsSync(realAgEntry)) {
      throw new Error(
        `makeRealAg: real ag producer entry does not exist at ${realAgEntry}. Real-producer variant refuses loudly when ag is absent instead of switching silently.`,
      )
    }
    const scriptPath = join(tempDir, `real-ag-${Math.random().toString(36).slice(2)}.sh`)
    const homeVal = isolatedHome ?? tempDir
    writeFileSync(
      scriptPath,
      `#!/bin/sh
export HOME="${homeVal}"
exec bun "${realAgEntry}" "$@"
`,
    )
    chmodSync(scriptPath, 0o755)
    return scriptPath
  }

  /**
   * @failure native conversations absent from Recall despite an Ag-readable transcript
   * @level l2
   * @consumer Recall index and FTS search through the runtime Ag producer
   * @testonly none
   */
  function makeNativeFixture(provider: "grok" | "agy"): string {
    const fixtures = nativeFixtures
    if (!fixtures) {
      throw new Error("AG_TRANSCRIPT_FIXTURES is required for native producer samples; no sibling repository lookup")
    }
    const id = "native-sample"
    mkdirSync(join(tempDir, ".codex", "sessions"), { recursive: true })
    let file: string
    if (provider === "grok") {
      const dir = join(tempDir, ".grok", "sessions", "%2Ffixture%2Fproject", id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "summary.json"), readFileSync(join(fixtures, "grok-summary.json")))
      file = join(dir, "chat_history.jsonl")
      writeFileSync(file, readFileSync(join(fixtures, "grok-history.jsonl")))
    } else {
      const dir = join(tempDir, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs")
      mkdirSync(dir, { recursive: true })
      file = join(dir, "transcript.jsonl")
      writeFileSync(file, readFileSync(join(fixtures, "agy-transcript.jsonl")))
    }
    return file
  }

  describe(
    nativeReady
      ? "native real producer"
      : "native real producer (requires producer opt-in, AG_REAL_PRODUCER_ENTRY/AG_BIN and AG_TRANSCRIPT_FIXTURES)",
    () => {
      test.skipIf(!nativeReady).each(["grok", "agy"] as const)(
        "indexes and searches %s through the real Ag catalog/export",
        async (provider) => {
          const id = "native-sample"
          const file = makeNativeFixture(provider)
          const result = await indexCodexTranscripts(db, { agBin: makeRealAg(tempDir), full: true })
          expect(result.sessions).toBe(1)
          expect(result.rows).toBe(2)
          expect(getSession(db, `${provider}:${id}`)).toMatchObject({ jsonl_path: file, message_count: 2 })
          expect(ftsSearchWithSnippet(db, `${provider} catalog`).results.length).toBeGreaterThan(0)
        },
      )

      test.skipIf(!nativeReady)("query refresh makes an appended Grok turn searchable", async () => {
        const transcript = makeNativeFixture("grok")
        const summary = join(dirname(transcript), "summary.json")
        writeFileSync(
          summary,
          JSON.stringify({
            ...(JSON.parse(readFileSync(summary, "utf8")) as Record<string, unknown>),
            created_at: new Date(Date.now() - 10_000).toISOString(),
          }),
        )
        const realAg = makeRealAg(tempDir)
        const agBin = makeMockAg(`
import { statSync } from "node:fs"

const args = process.argv.slice(2)
if (args[1] !== "list") {
  const child = Bun.spawn([${JSON.stringify(realAg)}, ...args], { stdio: ["ignore", "inherit", "inherit"] })
  process.exit(await child.exited)
}

const path = ${JSON.stringify(transcript)}
const { size: sizeBytes, mtimeMs } = statSync(path)
const key = "grok:native-sample"
for (const row of [
  { kind: "schema", version: 1 },
  {
    kind: "session", provider: "grok", nativeId: "native-sample", canonicalPath: path, status: "canonical", key,
    copies: [{ path, sizeBytes, mtimeMs, lastEventAtMs: null, decision: "canonical", key }],
  },
  { kind: "done", discovered: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 },
]) console.log(JSON.stringify(row))
`)
        using queryDb = privateIndex(join(tempDir, "query-index.db"))
        initSchema(queryDb)

        await indexCodexTranscripts(queryDb, { agBin, incremental: true })
        expect(ftsSearchWithSnippet(queryDb, "Find the Grok catalog").results).not.toHaveLength(0)
        const turn = JSON.stringify({
          type: "user",
          content: "queryrefreshgrokfreshturn",
          timestamp: new Date().toISOString(),
        })
        writeFileSync(transcript, turn + "\n", { flag: "a" })
        expect(ftsSearchWithSnippet(queryDb, "queryrefreshgrokfreshturn").results).toHaveLength(0)

        await searchRefreshedProvider(queryDb, agBin, "queryrefreshgrokfreshturn")

        expect(ftsSearchWithSnippet(queryDb, "queryrefreshgrokfreshturn").results).toHaveLength(1)
      })

      // Full rebuild must not interpret a failed provider census as permission to prune its old rows.
      test.skipIf(!nativeReady).each(["full", "incremental"] as const)(
        "retains a failed Grok scope through %s rebuild pruning",
        async (mode) => {
          makeNativeFixture("agy")
          const saved = process.env.GROK_HOME
          const missing = join(tempDir, "missing-configured-grok")
          process.env.GROK_HOME = missing
          try {
            upsertSession(db, "grok:retained", "", join(missing, "old.jsonl"), 1000, 1000, 1)
            insertMessage(
              db,
              "grok:retained:1",
              "grok:retained",
              "user",
              "retained grok history",
              null,
              null,
              Date.now(),
            )
            const result = await rebuildIndex(db, {
              agBin: makeRealAg(tempDir),
              full: mode === "full",
              incremental: mode === "incremental",
            })
            expect(result.codexFailures?.some((failure) => failure.path === missing)).toBe(true)
            expect(getSession(db, "grok:retained")?.message_count).toBe(1)
            expect(getSession(db, "agy:native-sample")?.message_count).toBe(2)
            expect(ftsSearchWithSnippet(db, "retained grok history").results.length).toBe(1)
          } finally {
            if (saved === undefined) delete process.env.GROK_HOME
            else process.env.GROK_HOME = saved
          }
        },
      )

      test.skipIf(!nativeReady)("skipCodex still indexes Agy and preserves existing Codex rows", async () => {
        makeNativeFixture("agy")
        upsertSession(db, "codex:retained", "", join(tempDir, ".codex", "old.jsonl"), Date.now(), Date.now(), 1)
        insertMessage(
          db,
          "codex:retained:1",
          "codex:retained",
          "user",
          "retained codex history",
          null,
          null,
          Date.now(),
        )
        await rebuildIndex(db, { agBin: makeRealAg(tempDir), full: true, skipCodex: true })
        expect(getSession(db, "codex:retained")?.message_count).toBe(1)
        expect(getSession(db, "agy:native-sample")?.message_count).toBe(2)
      })
    },
  )

  describe("resolveAgBin", () => {
    test("returns explicit valid binary path", () => {
      const mock = makeMockAg('console.log("ok")')
      expect(resolveAgBin(mock)).toBe(mock)
    })

    test("throws fail-loud error when binary cannot be found", () => {
      expect(() => resolveAgBin("/nonexistent/path/to/ag")).toThrow("Specified ag binary does not exist")
    })
  })

  describe("Protocol Negotiation & Fail-Loud Validation", () => {
    test("rejects unsupported schema version in list", async () => {
      const mock = makeMockAg(`
console.log(JSON.stringify({ kind: "schema", version: 2 }))
console.log(JSON.stringify({ kind: "done", discovered: 0 }))
`)
      await expect(fetchCodexCatalog(mock)).rejects.toThrow(
        "Unsupported ag transcript schema version: expected 1, got 2",
      )
    })

    test("rejects stream ending without done in list", async () => {
      const mock = makeMockAg(`
console.log(JSON.stringify({ kind: "schema", version: 1 }))
`)
      await expect(fetchCodexCatalog(mock)).rejects.toThrow("ag transcript list stream ended without done record")
    })

    test("rejects stream cut off abruptly in active transaction during export", async () => {
      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "cut-test-123",
    canonicalPath: "/fake/cut.jsonl",
    copies: [{ path: "/fake/cut.jsonl", account: null, sizeBytes: 100, mtimeMs: 1000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:cut-test-123"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "cut-test-123",
    sessionKey: "codex:cut-test-123",
    path: "/fake/cut.jsonl",
    keys: ["codex:cut-test-123"]
  }))
  // Terminate without end or done
  process.exit(0)
}
`)
      await expect(indexCodexTranscripts(db, { agBin: mock })).rejects.toThrow(
        "ag transcript export stream ended abruptly during active transaction",
      )
      // Assert database holds no partial session
      expect(getSession(db, "codex:cut-test-123")).toBeFalsy()
    })
  })

  describe("Ingestion, Skip-Key & Search", () => {
    test("indexes canonical session and exposes content to FTS search", async () => {
      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "session-abc",
    canonicalPath: "/fake/session-abc.jsonl",
    copies: [{ path: "/fake/session-abc.jsonl", account: null, sizeBytes: 500, mtimeMs: 1700000000000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:session-abc"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "session-abc",
    sessionKey: "codex:session-abc",
    path: "/fake/session-abc.jsonl",
    cwd: "/workspace/project",
    createdAt: "2026-09-21T10:00:00.000Z",
    sizeBytes: 500,
    mtimeMs: 1700000000000,
    lastEventAtMs: null,
    keys: ["codex:session-abc"]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:session-abc",
    line: 10,
    role: "user",
    text: "please implement the silverize algorithm",
    timestamp: "2026-09-21T10:00:01.000Z",
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:session-abc",
    line: 12,
    role: "assistant",
    text: "Here is the silverize implementation for Silvery reconciler",
    timestamp: "2026-09-21T10:00:05.000Z",
    recordKind: "response_item",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "session-abc",
    keys: ["codex:session-abc"],
    rows: 2,
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 2, errors: 0 }))
}
`)

      // First run: ingests session
      const res1 = await indexCodexTranscripts(db, { agBin: mock })
      expect(res1.sessions).toBe(1)
      expect(res1.rows).toBe(2)
      expect(res1.skipped).toBe(0)

      const stored = getSession(db, "codex:session-abc")
      expect(stored).toBeDefined()
      expect(stored?.status).toBe("complete")
      expect(stored?.message_count).toBe(2)
      expect(stored?.size_bytes).toBe(500)
      expect(stored?.mtime_ms).toBe(1700000000000)
      expect(stored?.cwd).toBe("/workspace/project")

      // Verify messages table
      const msgs = db
        .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp")
        .all("codex:session-abc") as {
        uuid: string
        type: string
        content: string
      }[]
      expect(msgs).toHaveLength(2)
      expect(msgs[0]!.uuid).toBeNull()
      expect(msgs[0]!.type).toBe("user")
      expect(msgs[0]!.content).toContain("silverize algorithm")
      expect(msgs[1]!.uuid).toBeNull()
      expect(msgs[1]!.type).toBe("assistant")
      expect(msgs[1]!.content).toContain("Silvery reconciler")

      // Verify FTS search
      const ftsMatches = db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'silverize'").all()
      expect(ftsMatches.length).toBeGreaterThan(0)

      // Second run: skip key matches, skipped = 1
      const res2 = await indexCodexTranscripts(db, { agBin: mock })
      expect(res2.sessions).toBe(0)
      expect(res2.skipped).toBe(1)

      // Third run with full: true: re-indexes even when skip key matches
      const res3 = await indexCodexTranscripts(db, { agBin: mock, full: true })
      expect(res3.sessions).toBe(1)
      expect(res3.rows).toBe(2)
    })
  })

  describe("Error Outcomes & Shrink Safety (CTO C3 & D1)", () => {
    test("incomplete-tail commits valid rows with incomplete-tail status", async () => {
      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "tail-test",
    canonicalPath: "/fake/tail.jsonl",
    copies: [{ path: "/fake/tail.jsonl", account: null, sizeBytes: 200, mtimeMs: 1000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:tail-test"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "tail-test",
    sessionKey: "codex:tail-test",
    path: "/fake/tail.jsonl",
    keys: ["codex:tail-test"]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:tail-test",
    line: 1,
    role: "user",
    text: "partial tail query",
    timestamp: "2026-09-21T10:00:00.000Z",
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "tail-test",
    keys: ["codex:tail-test"],
    rows: 1,
    skipped: 0,
    status: "incomplete-tail"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 1, errors: 0 }))
}
`)
      const res = await indexCodexTranscripts(db, { agBin: mock })
      expect(res.sessions).toBe(1)
      const stored = getSession(db, "codex:tail-test")
      expect(stored?.status).toBe("incomplete-tail")
      expect(stored?.message_count).toBe(1)
    })

    test("shrunk file without --force rolls back and marks session shrunk without deleting rows", async () => {
      // Pre-seed a session with 5 messages
      db.prepare(`INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, status, size_bytes, mtime_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        "codex:shrink-test",
        "/cwd",
        "/fake/shrink.jsonl",
        1000,
        1000,
        5,
        "complete",
        500,
        1000,
      )
      for (let i = 1; i <= 5; i++) {
        db.prepare(`INSERT INTO messages (uuid, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)`).run(
          `codex:shrink-test:${i}`,
          "codex:shrink-test",
          "user",
          `old message ${i}`,
          1000 + i,
        )
      }

      // Mock returns 2 messages (fewer than 5) with changed mtime
      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "shrink-test",
    canonicalPath: "/fake/shrink.jsonl",
    copies: [{ path: "/fake/shrink.jsonl", account: null, sizeBytes: 300, mtimeMs: 2000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:shrink-test"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "shrink-test",
    sessionKey: "codex:shrink-test",
    path: "/fake/shrink.jsonl",
    keys: ["codex:shrink-test"]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:shrink-test",
    line: 1,
    role: "user",
    text: "new truncated row 1",
    timestamp: "2026-09-21T10:00:00.000Z",
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:shrink-test",
    line: 2,
    role: "user",
    text: "new truncated row 2",
    timestamp: "2026-09-21T10:00:01.000Z",
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "shrink-test",
    keys: ["codex:shrink-test"],
    rows: 2,
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 2, errors: 0 }))
}
`)

      // Without --force: should NOT delete old rows; marks status as shrunk
      await indexCodexTranscripts(db, { agBin: mock, force: false })
      const stored = getSession(db, "codex:shrink-test")
      expect(stored?.status).toBe("shrunk")
      const msgCount = (
        db.prepare("SELECT COUNT(*) as n FROM messages WHERE session_id = ?").get("codex:shrink-test") as { n: number }
      ).n
      expect(msgCount).toBe(5) // original rows kept!

      // With --force: commits the shrunk session
      await indexCodexTranscripts(db, { agBin: mock, force: true })
      const forcedStored = getSession(db, "codex:shrink-test")
      expect(forcedStored?.status).toBe("complete")
      expect(forcedStored?.message_count).toBe(2)
      const forcedMsgCount = (
        db.prepare("SELECT COUNT(*) as n FROM messages WHERE session_id = ?").get("codex:shrink-test") as { n: number }
      ).n
      expect(forcedMsgCount).toBe(2)
    })

    test("unreadable session preserves existing rows and sets status to stale-unreadable", async () => {
      // Pre-seed session
      db.prepare(`INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, status, size_bytes, mtime_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        "codex:unreadable-test",
        "/cwd",
        "/fake/unread.jsonl",
        1000,
        1000,
        3,
        "complete",
        300,
        1000,
      )
      for (let i = 1; i <= 3; i++) {
        db.prepare(`INSERT INTO messages (uuid, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)`).run(
          `codex:unreadable-test:${i}`,
          "codex:unreadable-test",
          "user",
          `unread msg ${i}`,
          1000 + i,
        )
      }

      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "unreadable-test",
    canonicalPath: "/fake/unread.jsonl",
    copies: [{ path: "/fake/unread.jsonl", account: null, sizeBytes: 300, mtimeMs: 2000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:unreadable-test"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "unreadable-test",
    sessionKey: "codex:unreadable-test",
    path: "/fake/unread.jsonl",
    keys: ["codex:unreadable-test"]
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "unreadable-test",
    keys: ["codex:unreadable-test"],
    rows: 0,
    skipped: 0,
    status: "unreadable"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 0, unreadable: 1 }))
}
`)

      await indexCodexTranscripts(db, { agBin: mock })
      const stored = getSession(db, "codex:unreadable-test")
      expect(stored?.status).toBe("stale-unreadable")
      const msgCount = (
        db.prepare("SELECT COUNT(*) as n FROM messages WHERE session_id = ?").get("codex:unreadable-test") as {
          n: number
        }
      ).n
      expect(msgCount).toBe(3) // rows kept!
    })
  })

  describe("Ambiguous Copies (CTO C1 & E2)", () => {
    test("indexes ambiguous copies under distinct keys with 64 hex hash", async () => {
      const hash1 = createHash("sha256").update("/fake/copy1.jsonl").digest("hex")
      const hash2 = createHash("sha256").update("/fake/copy2.jsonl").digest("hex")
      const key1 = `codex:amb-123@${hash1}`
      const key2 = `codex:amb-123@${hash2}`

      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "amb-123",
    canonicalPath: "/fake/copy1.jsonl",
    copies: [
      { key: "${key1}", path: "/fake/copy1.jsonl", account: "acc1", sizeBytes: 100, mtimeMs: 1000, lastEventAtMs: null },
      { key: "${key2}", path: "/fake/copy2.jsonl", account: "acc2", sizeBytes: 100, mtimeMs: 1000, lastEventAtMs: null }
    ],
    status: "ambiguous",
    key: "codex:amb-123"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, ambiguous: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "amb-123",
    sessionKey: "${key1}",
    path: "/fake/copy1.jsonl",
    keys: ["${key1}", "${key2}"],
    copies: [
      { key: "${key1}", path: "/fake/copy1.jsonl", sizeBytes: 100, decision: "ambiguous" },
      { key: "${key2}", path: "/fake/copy2.jsonl", sizeBytes: 100, decision: "ambiguous" }
    ]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "${key1}",
    line: 1,
    role: "user",
    text: "copy 1 text",
    timestamp: null,
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "${key2}",
    line: 1,
    role: "user",
    text: "copy 2 text",
    timestamp: null,
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "amb-123",
    keys: ["${key1}", "${key2}"],
    rows: 2,
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 2, errors: 0 }))
}
`)

      await indexCodexTranscripts(db, { agBin: mock })

      const sess1 = getSession(db, key1)
      const sess2 = getSession(db, key2)
      expect(sess1).toBeDefined()
      expect(sess2).toBeDefined()
      expect(sess1?.jsonl_path).toBe("/fake/copy1.jsonl")
      expect(sess2?.jsonl_path).toBe("/fake/copy2.jsonl")

      const msg1 = db.prepare("SELECT content FROM messages WHERE session_id = ?").get(key1) as { content: string }
      const msg2 = db.prepare("SELECT content FROM messages WHERE session_id = ?").get(key2) as { content: string }
      expect(msg1.content).toBe("copy 1 text")
      expect(msg2.content).toBe("copy 2 text")

      upsertSession(db, "codex:amb-123", "", "/fake/plain.jsonl", 1000, 1000, 1, null, { status: "complete" })
      insertMessage(db, null, "codex:amb-123", "user", "copy 1 text", null, null, 1000)
      await indexCodexTranscripts(db, { agBin: mock })
      const holders = db.prepare("SELECT DISTINCT session_id AS id FROM messages ORDER BY id").all()
      expect(holders, "the plain key is gone, though both others were there").toEqual(
        [key1, key2].toSorted().map((id) => ({ id })),
      )
      expect(getSession(db, "codex:amb-123")).toBeNull()
    })
  })

  describe("Batching & Multi-Session Atomic Transactions", () => {
    // Acceptance: a ledgered missing path and exit 1 retain the good session in the same done batch.
    // Skip-only exit-1 coverage has no unreadable record or searchable good message.
    test("keeps good rows from a completed export batch beside a missing path and exit 1", async () => {
      const agBin = makeMockAg(`
const args = process.argv.slice(2)
console.log(JSON.stringify({ kind: "schema", version: args.includes("list") ? 1 : 2 }))
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "session", provider: "codex", nativeId: "good-batch", canonicalPath: "/fixture/good.jsonl", key: "codex:good-batch", status: "canonical",
    copies: [{ path: "/fixture/good.jsonl", key: "codex:good-batch", sizeBytes: 100, mtimeMs: 1000, lastEventAtMs: 1000, account: null, decision: "canonical" }] }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "unreadable", path: "/fixture/missing.jsonl", reason: "ENOENT: supplied file missing" }))
  console.log(JSON.stringify({ kind: "session", provider: "codex", nativeId: "good-batch", sessionKey: "codex:good-batch", path: "/fixture/good.jsonl", keys: ["codex:good-batch"] }))
  console.log(JSON.stringify({ kind: "row", sessionKey: "codex:good-batch", line: 2, role: "user", text: "retainedgoodbatch", timestamp: null }))
  console.log(JSON.stringify({ kind: "end", nativeId: "good-batch", keys: ["codex:good-batch"], status: "complete", rows: 1, tools: 0, meta: 0, skipped: 0 }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 1, tools: 0, meta: 0, unreadable: 1, errors: 0 }))
  process.exitCode = 1
}
`)
      const result = await indexCodexTranscripts(db, { agBin })
      expect(result).toMatchObject({ sessions: 1, rows: 1, unreadable: 1, errors: 0 })
      expect(result.failures).toMatchObject([{ kind: "unreadable", path: "/fixture/missing.jsonl" }])
      expect(getSession(db, "codex:good-batch")?.status).toBe("complete")
      expect(ftsSearchWithSnippet(db, "retainedgoodbatch").results).toHaveLength(1)
    })

    // Intentional per-record skips must stay counted without a retained object per record.
    // The second export exits 1 without its own skips: compatibility depends on the shared count.
    test.each([false, true])(
      "skip-only exit 1 retains counts without failure rows across byte batches=%s",
      async (separateBatches) => {
        const paths = [0, 1].map((i) => `/fixture/skip-${i}-${"x".repeat(separateBatches ? 35_000 : 1)}.jsonl`)
        const skippedRecords = 512
        const catalog: CodexCatalog = {
          sessions: paths.map((path, i) => ({
            kind: "session",
            provider: "codex",
            nativeId: `skip-${i}`,
            key: `codex:skip-${i}`,
            canonicalPath: path,
            status: "canonical",
            copies: [
              {
                path,
                key: `codex:skip-${i}`,
                account: null,
                sizeBytes: 100,
                mtimeMs: 1000,
                lastEventAtMs: 2000,
                decision: "canonical",
              },
            ],
          })),
          discovered: 2,
          canonical: 2,
          ambiguous: 0,
          stale: 0,
          invalid: 0,
          failures: [],
        }
        const catalogFile = join(tempDir, "skipped-record-catalog.json")
        const invocationsFile = join(tempDir, "skipped-record-invocations.jsonl")
        writeFileSync(catalogFile, JSON.stringify(catalog))
        const agBin = makeMockAg(`
import { appendFileSync, readFileSync } from "node:fs"
const catalog = JSON.parse(readFileSync(${JSON.stringify(catalogFile)}, "utf8"))
const args = process.argv.slice(2)
const paths = new Set(args.filter((_, i) => args[i - 1] === "--path"))
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify([...paths]) + "\\n")
console.log(JSON.stringify({ kind: "schema", version: 1 }))
let sessions = 0
for (const session of catalog.sessions) {
  if (!paths.has(session.canonicalPath)) continue
  const keys = session.copies.map(copy => copy.key)
  console.log(JSON.stringify({ kind: "session", provider: "codex", nativeId: session.nativeId,
    path: session.canonicalPath, copies: session.copies, keys, sizeBytes: 100, mtimeMs: 1000, lastEventAtMs: 2000 }))
  const skipped = session.nativeId === "skip-0" ? ${skippedRecords} : 0
  for (let line = 1; line <= skipped; line++) {
    console.log(JSON.stringify({ kind: "skipped", reason: "unprojected-type", line }))
  }
  console.log(JSON.stringify({ kind: "end", nativeId: session.nativeId, keys, status: "complete", rows: 0, skipped }))
  sessions++
}
console.log(JSON.stringify({ kind: "done", sessions, rows: 0, errors: 0 }))
process.exitCode = 1
`)

        const result = await indexCodexTranscripts(db, { agBin, catalog })
        expect(result.reasonCounts["unprojected-type"]).toBe(skippedRecords)
        expect(result.failures.length).toBe(0)
        expect(result.sessions).toBe(2)
        const calls = readFileSync(invocationsFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[])
        expect(calls).toHaveLength(separateBatches ? 2 : 1)
        expect(calls.flat()).toEqual(paths)
      },
    )

    function batchFixture(groups: string[][], failSecondBatch = false) {
      const invocationsFile = join(tempDir, "batch-invocations.jsonl")
      const catalog: CodexCatalog = {
        sessions: groups.map((paths, i) => ({
          kind: "session",
          provider: "codex",
          nativeId: `batch-${i}`,
          key: `codex:batch-${i}`,
          canonicalPath: paths.length === 1 ? paths[0]! : null,
          status: paths.length === 1 ? "canonical" : "ambiguous",
          copies: paths.map((path, c) => ({
            path,
            key: paths.length === 1 ? `codex:batch-${i}` : `codex:batch-${i}@copy-${c}`,
            account: null,
            sizeBytes: 100,
            mtimeMs: 1000,
            lastEventAtMs: 2000,
            decision: paths.length === 1 ? "canonical" : "ambiguous",
          })),
        })),
        discovered: groups.length,
        canonical: groups.filter((g) => g.length === 1).length,
        ambiguous: groups.filter((g) => g.length > 1).length,
        stale: 0,
        invalid: 0,
        failures: [],
      }
      const catalogFile = join(tempDir, "batch-catalog.json")
      writeFileSync(catalogFile, JSON.stringify(catalog))
      const agBin = makeMockAg(`
import { appendFileSync, readFileSync, existsSync } from "node:fs"
const catalog = JSON.parse(readFileSync(${JSON.stringify(catalogFile)}, "utf8"))
const args = process.argv.slice(2)
const invocationFile = ${JSON.stringify(invocationsFile)}
const previous = existsSync(invocationFile) ? readFileSync(invocationFile, "utf8").trim().split("\\n").length : 0
appendFileSync(invocationFile, JSON.stringify(args) + "\\n")
if (${failSecondBatch} && previous === 1) {
  console.error("fixture later batch failed")
  process.exit(2)
}
const paths = new Set(args.filter((_, i) => args[i - 1] === "--path"))
console.log(JSON.stringify({ kind: "schema", version: 1 }))
let sessions = 0, rows = 0
for (const session of catalog.sessions) {
  const copies = session.copies.filter(copy => paths.has(copy.path))
  if (!copies.length) continue
  const keys = copies.map(copy => copy.key)
  console.log(JSON.stringify({ kind: "session", provider: "codex", nativeId: session.nativeId,
    path: copies[0].path, copies, keys, sizeBytes: 100, mtimeMs: 1000, lastEventAtMs: 2000 }))
  for (const copy of copies) {
    console.log(JSON.stringify({ kind: "row", sessionKey: copy.key, line: 1, role: "user",
      text: "message " + copy.key, timestamp: "2026-11-05T00:00:00Z" }))
    console.log(JSON.stringify({ kind: "tool", sessionKey: copy.key, line: 2, phase: "call",
      toolName: "Read", text: "{}", timestamp: "2026-11-05T00:00:00Z" }))
    rows++
  }
  console.log(JSON.stringify({ kind: "end", nativeId: session.nativeId, keys, status: "complete", rows: copies.length }))
  sessions++
}
console.log(JSON.stringify({ kind: "skipped", reason: "fixture skipped event" }))
console.log(JSON.stringify({ kind: "done", sessions, rows, errors: 0 }))
`)
      return { agBin, catalog, invocationsFile }
    }

    // Acceptance: strict export must receive the complete ambiguous group on both routes.
    // Historical failures stay skipped incrementally but recover through the existing path route.
    // Fresh-index tests cannot catch an unchanged failed row remaining stuck or being duplicated.
    test.each(["bad-header", "stale-bad-header", "unreadable", "stale-unreadable"])(
      "recovers an unchanged %s archive through explicit reindex exactly once",
      async (status) => {
        const path = "/fixture/archive-rollout.jsonl"
        const fixture = batchFixture([[path]])
        fixture.catalog.sessions[0]!.status = "invalid"
        fixture.catalog.sessions[0]!.canonicalPath = null
        fixture.catalog.sessions[0]!.copies[0]!.decision = "stale"
        fixture.catalog.canonical = 0
        fixture.catalog.invalid = 1
        db.prepare(`INSERT INTO sessions
          (id, project_path, jsonl_path, created_at, updated_at, message_count, status, size_bytes, mtime_ms, last_event_at_ms)
          VALUES ('codex:batch-0', '/fixture', ?, 1000, 1000, 1, ?, 100, 1000, 2000)`).run(path, status)
        insertMessage(db, null, "codex:batch-0", "user", "old retained archive", null, null, 1000, null, 1)

        expect((await indexCodexTranscripts(db, { ...fixture, incremental: true })).skipped).toBe(1)
        expect(existsSync(fixture.invocationsFile)).toBe(false)
        expect(ftsSearchWithSnippet(db, "retained").results).toHaveLength(1)

        // The fixture supplies a valid complete wire; the real DB consumer decides replacement/commit.
        const recovered = await indexCodexTranscripts(db, { ...fixture, path })
        expect(recovered.rows).toBe(2)
        expect(getSession(db, "codex:batch-0")?.status).toBe("complete")
        const rows = db
          .prepare("SELECT type, content FROM messages WHERE session_id = ? ORDER BY id")
          .all("codex:batch-0")
        expect(rows).toEqual([
          { type: "user", content: "message codex:batch-0" },
          { type: "tool_use", content: "{}" },
        ])
        expect((await indexCodexTranscripts(db, { ...fixture, incremental: true })).skipped).toBe(1)
        expect(
          db.prepare("SELECT type, content FROM messages WHERE session_id = ? ORDER BY id").all("codex:batch-0"),
        ).toEqual(rows)
        expect(readFileSync(fixture.invocationsFile, "utf8").trim().split("\n")).toHaveLength(1)
      },
    )

    // Existing full-group tests never change just one fork or select one path.
    test.each(["incremental", "path"] as const)("refreshes both ambiguous copies through %s", async (route) => {
      const paths = ["/fixture/fork-a.jsonl", "/fixture/fork-b.jsonl"]
      const fixture = batchFixture([paths])
      const session = fixture.catalog.sessions[0]!
      for (const copy of session.copies) {
        copy.key = `codex:batch-0@${createHash("sha256").update(copy.path).digest("hex")}`
      }
      writeFileSync(join(tempDir, "batch-catalog.json"), JSON.stringify(fixture.catalog))
      await indexCodexTranscripts(db, fixture)
      const changed = session.copies[0]!
      const updatedCatalog: CodexCatalog = {
        ...fixture.catalog,
        sessions: [{ ...session, copies: [{ ...changed, mtimeMs: 2000 }, session.copies[1]!] }],
      }
      writeFileSync(join(tempDir, "batch-catalog.json"), JSON.stringify(updatedCatalog))

      const result = await indexCodexTranscripts(db, {
        agBin: fixture.agBin,
        catalog: updatedCatalog,
        ...(route === "path" ? { path: paths[0] } : { incremental: true }),
      })
      const calls = readFileSync(fixture.invocationsFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
      const args = calls[1]!
      expect(args.filter((_, i) => args[i - 1] === "--path")).toEqual(paths)
      expect(result.rows).toBe(4) // Each copy contributes one text row and one tool row.
      expect(result.indexedSessionIds.sort()).toEqual(session.copies.map((copy) => copy.key).sort())
      expect(db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual(
        session.copies
          .map((copy) => copy.key)
          .sort()
          .map((id) => ({ id })),
      )
      expect(getSession(db, "codex:batch-0")).toBeNull()

      const unchanged = await indexCodexTranscripts(db, {
        agBin: fixture.agBin,
        catalog: updatedCatalog,
        incremental: true,
      })
      expect(unchanged.sessions).toBe(0)
      expect(unchanged.skipped).toBe(1)
      expect(readFileSync(fixture.invocationsFile, "utf8").trim().split("\n")).toHaveLength(2)
    })

    // Acceptance: failed group discovery must never silently downgrade a path to one copy.
    // Existing catalog-failure tests cover broad indexing, not the explicit-path branch.
    test("refuses explicit path export when catalog group discovery failed", async () => {
      const fixture = batchFixture([["/fixture/known.jsonl"]])
      await expect(
        indexCodexTranscripts(db, {
          ...fixture,
          path: "/fixture/unknown.jsonl",
          catalog: {
            ...fixture.catalog,
            failures: [{ kind: "unreadable", reason: "fixture catalog read failed", timestamp: 1000 }],
          },
        }),
      ).rejects.toThrow(/catalog.*fixture catalog read failed/)
      expect(existsSync(fixture.invocationsFile)).toBe(false)
    })

    // @failure Legacy NULL event metadata must not force unchanged files through export;
    // known event changes and real path/size/mtime changes must still be imported.
    // @level l2 — public index operation, isolated SQLite and real exporter subprocess.
    // @consumer incremental Recall after a producer freshness upgrade.
    test("skips legacy NULL event metadata only when path size and mtime are unchanged", async () => {
      const fixture = batchFixture(Array.from({ length: 6 }, (_, i) => [`/fixture/skip-${i}.jsonl`]))
      for (const [i, session] of fixture.catalog.sessions.entries()) {
        const copy = session.copies[0]!
        db.prepare(`INSERT INTO sessions
          (id, project_path, jsonl_path, created_at, updated_at, message_count, status, size_bytes, mtime_ms, last_event_at_ms)
          VALUES (?, '/fixture', ?, 1000, 1000, 1, 'complete', ?, ?, ?)`).run(
          copy.key,
          i === 3 ? "/fixture/old-path.jsonl" : copy.path,
          i === 4 ? 99 : copy.sizeBytes,
          i === 5 ? 999 : copy.mtimeMs,
          i === 1 ? 2000 : i === 2 ? 1000 : null,
        )
        insertMessage(db, null, copy.key, "user", "legacy message", null, null, 1000, null, 1)
      }
      const result = await indexCodexTranscripts(db, { ...fixture, incremental: true })
      expect(result.skipped).toBe(2)
      expect(result.sessions).toBe(4)
      const args = JSON.parse(readFileSync(fixture.invocationsFile, "utf8").trim()) as string[]
      expect(args.filter((_, i) => args[i - 1] === "--path")).toEqual(
        fixture.catalog.sessions.slice(2).map((s) => s.copies[0]!.path),
      )
      for (const session of fixture.catalog.sessions.slice(0, 2)) {
        const row = db.prepare("SELECT content FROM messages WHERE session_id = ?").get(session.key!) as {
          content: string
        }
        expect(row.content).toBe("legacy message")
      }
    })

    // @failure A valid catchup population exceeds exec argv capacity; all paths and
    // ambiguous copies must survive byte-bounded batching, with cumulative results.
    // Existing three-path coverage cannot reach this OS/process boundary.
    test("exports a large UTF8 path population once in order without splitting sessions", async () => {
      const prefix = "/fixture/" + Array.from({ length: 18 }, () => "界".repeat(40)).join("/")
      const groups = Array.from({ length: 1200 }, (_, i) =>
        Array.from({ length: i % 7 === 0 ? 2 : 1 }, (_, c) => `${prefix}/session-${i}-copy-${c}.jsonl`),
      )
      const fixture = batchFixture(groups)
      fixture.catalog.failures.push({ kind: "unreadable", reason: "fixture catalog issue", timestamp: 1000 })
      fixture.catalog.failedProviders = ["grok"]
      db.prepare(`INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count)
        VALUES ('grok:retained', '/fixture', '/fixture/grok.jsonl', 1000, 1000, 0)`).run()
      const progress: number[] = []
      const result = await indexCodexTranscripts(db, {
        ...fixture,
        onProgress: (p) => progress.push(p.sessionsProcessed),
      })
      const invocations = readFileSync(fixture.invocationsFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
      expect(invocations.length).toBeGreaterThan(1)
      const exportedPaths = invocations.map((args) => args.filter((_, i) => args[i - 1] === "--path"))
      expect(exportedPaths.flat()).toEqual(groups.flat())
      for (const args of invocations) {
        expect(
          [fixture.agBin, ...args].reduce((bytes, arg) => bytes + Buffer.byteLength(arg) + 1, 0),
        ).toBeLessThanOrEqual(64 * 1024)
      }
      for (const group of groups) {
        expect(exportedPaths.filter((batch) => group.some((path) => batch.includes(path)))).toHaveLength(1)
      }
      expect(result.sessions).toBe(groups.length)
      expect(result.rows).toBe(groups.flat().length * 2)
      expect(result.tools).toBe(groups.flat().length)
      expect(result.reasonCounts).toEqual({
        "fixture catalog issue": 1,
        "fixture skipped event": invocations.length,
      })
      expect(result.failures).toEqual(fixture.catalog.failures)
      expect(result.retainedSessionIds).toEqual(["grok:retained"])
      expect(result.indexedSessionIds).toEqual(fixture.catalog.sessions.flatMap((s) => s.copies.map((c) => c.key)))
      expect(progress).toEqual(Array.from({ length: groups.length }, (_, i) => i + 1))
      for (const key of result.indexedSessionIds) {
        const row = db.prepare("SELECT content FROM messages WHERE session_id = ? AND type = 'user'").get(key) as {
          content: string
        }
        expect(row.content).toBe("message " + key)
      }
    }, 30_000)

    test("exports an oversized session alone without rejecting or splitting its copies", async () => {
      const groups = [
        ["/fixture/before.jsonl"],
        Array.from({ length: 80 }, (_, i) => `/fixture/${"x".repeat(1000)}/${i}.jsonl`),
        ["/fixture/after.jsonl"],
      ]
      const fixture = batchFixture(groups)
      const result = await indexCodexTranscripts(db, fixture)
      const invocations = readFileSync(fixture.invocationsFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
      expect(invocations.map((args) => args.filter((_, i) => args[i - 1] === "--path"))).toEqual(groups)
      expect(result.sessions).toBe(3)
      expect(result.rows).toBe(groups.flat().length * 2)
      expect(result.indexedSessionIds).toEqual(fixture.catalog.sessions.flatMap((s) => s.copies.map((c) => c.key)))
    })

    test("a later batch failure aborts loudly and reports earlier committed sessions", async () => {
      const groups = Array.from({ length: 100 }, (_, i) => [`/fixture/${"x".repeat(1000)}/${i}.jsonl`])
      const fixture = batchFixture(groups, true)
      let error: Error | undefined
      try {
        await indexCodexTranscripts(db, fixture)
      } catch (e) {
        error = e as Error
      }
      expect(error?.message).toContain("fixture later batch failed")
      const committed = db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }
      expect(committed.n).toBeGreaterThan(0)
      expect(committed.n).toBeLessThan(groups.length)
      expect(error?.message).toContain(`committed ${committed.n} sessions`)
      const invocations = readFileSync(fixture.invocationsFile, "utf8").trim().split("\n")
      expect(invocations).toHaveLength(2)
    })

    test("passes all changed paths in ONE single invocation of ag transcript export", async () => {
      const invocationsFile = join(tempDir, "export-invocations.txt")
      const mock = makeMockAg(`
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s1",
    canonicalPath: "/path/s1.jsonl",
    copies: [{ path: "/path/s1.jsonl", account: null, sizeBytes: 100, mtimeMs: 1000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:s1"
  }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s2",
    canonicalPath: "/path/s2.jsonl",
    copies: [{ path: "/path/s2.jsonl", account: null, sizeBytes: 200, mtimeMs: 1000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:s2"
  }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s3",
    canonicalPath: "/path/s3.jsonl",
    copies: [{ path: "/path/s3.jsonl", account: null, sizeBytes: 300, mtimeMs: 1000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:s3"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 3, canonical: 3 }))
} else {
  appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify(args) + "\\n")
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  for (const id of ["s1", "s2", "s3"]) {
    console.log(JSON.stringify({
      kind: "session",
      provider: "codex",
      nativeId: id,
      sessionKey: "codex:" + id,
      path: "/path/" + id + ".jsonl",
      keys: ["codex:" + id]
    }))
    console.log(JSON.stringify({
      kind: "row",
      sessionKey: "codex:" + id,
      line: 1,
      role: "user",
      text: "hello " + id,
      timestamp: null,
      recordKind: "event_msg",
      duplicateOf: null
    }))
    console.log(JSON.stringify({
      kind: "end",
      nativeId: id,
      keys: ["codex:" + id],
      rows: 1,
      skipped: 0,
      status: "complete"
    }))
  }
  console.log(JSON.stringify({ kind: "done", sessions: 3, rows: 3, errors: 0 }))
}
`)

      const res = await indexCodexTranscripts(db, { agBin: mock })
      expect(res.sessions).toBe(3)
      expect(res.rows).toBe(3)

      const invocations = (await Bun.file(invocationsFile).text()).trim().split("\n")
      // Assert ag transcript export was spawned exactly ONCE
      expect(invocations).toHaveLength(1)
      const recordedArgs = JSON.parse(invocations[0]!) as string[]
      expect(recordedArgs).toContain("/path/s1.jsonl")
      expect(recordedArgs).toContain("/path/s2.jsonl")
      expect(recordedArgs).toContain("/path/s3.jsonl")
      expect(recordedArgs.filter((a) => a === "--path")).toHaveLength(3)
    })

    test("atomic per-session boundaries: failing session rolls back without affecting peers in stream", async () => {
      // Pre-seed s2
      db.prepare(`INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, status, size_bytes, mtime_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        "codex:s2",
        "/cwd",
        "/path/s2.jsonl",
        1000,
        1000,
        1,
        "complete",
        200,
        1000,
      )
      db.prepare(`INSERT INTO messages (uuid, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)`).run(
        "codex:s2:1",
        "codex:s2",
        "user",
        "original s2 text",
        1000,
      )

      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s1",
    canonicalPath: "/path/s1.jsonl",
    copies: [{ path: "/path/s1.jsonl", account: null, sizeBytes: 100, mtimeMs: 2000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:s1"
  }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s2",
    canonicalPath: "/path/s2.jsonl",
    copies: [{ path: "/path/s2.jsonl", account: null, sizeBytes: 250, mtimeMs: 2000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:s2"
  }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s3",
    canonicalPath: "/path/s3.jsonl",
    copies: [{ path: "/path/s3.jsonl", account: null, sizeBytes: 300, mtimeMs: 2000, lastEventAtMs: null }],
    status: "canonical",
    key: "codex:s3"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 3, canonical: 3 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  // s1: valid
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s1",
    sessionKey: "codex:s1",
    path: "/path/s1.jsonl",
    keys: ["codex:s1"]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:s1",
    line: 1,
    role: "user",
    text: "s1 query",
    timestamp: null,
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "s1",
    keys: ["codex:s1"],
    rows: 1,
    skipped: 0,
    status: "complete"
  }))

  // s2: unreadable / bad-header in same stream
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s2",
    sessionKey: "codex:s2",
    path: "/path/s2.jsonl",
    keys: ["codex:s2"]
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "s2",
    keys: ["codex:s2"],
    rows: 0,
    skipped: 0,
    status: "bad-header"
  }))

  // s3: valid
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "s3",
    sessionKey: "codex:s3",
    path: "/path/s3.jsonl",
    keys: ["codex:s3"]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:s3",
    line: 1,
    role: "user",
    text: "s3 query",
    timestamp: null,
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "s3",
    keys: ["codex:s3"],
    rows: 1,
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 2, rows: 2, unreadable: 1, errors: 0 }))
}
`)

      const res = await indexCodexTranscripts(db, { agBin: mock })
      expect(res.sessions).toBe(2)
      expect(res.rows).toBe(2)
      expect(res.unreadable).toBe(1)

      // s1 and s3 committed cleanly
      expect(getSession(db, "codex:s1")?.status).toBe("complete")
      expect(getSession(db, "codex:s3")?.status).toBe("complete")

      // s2 marked stale-bad-header, existing messages preserved
      const s2 = getSession(db, "codex:s2")
      expect(s2?.status).toBe("stale-bad-header")
      const s2Msg = db.prepare("SELECT content FROM messages WHERE session_id = ?").get("codex:s2") as {
        content: string
      }
      expect(s2Msg.content).toBe("original s2 text")
    })
  })

  describe("Growth, Skip Keys & Full History", () => {
    function agWithGrowingFiles() {
      const [files, log] = [join(tempDir, "growing.json"), join(tempDir, "growing.log")]
      const ag = makeMockAg(`
const fs = require("node:fs")
const say = (record) => console.log(JSON.stringify(record))
say({ kind: "schema", version: 1 })
const files = JSON.parse(fs.readFileSync(${JSON.stringify(files)}, "utf8")).map(({ id, ...file }) => ({ id, path: "/hosted/" + id + ".jsonl", lastEventAtMs: file.mtimeMs, ...file }))
for (const { id, aside, ...file } of files) {
  const whole = { ...file, path: "/hosted/archive-" + id + ".jsonl", sizeBytes: aside }
  if (process.argv.includes("list")) say({ kind: "session", provider: "codex", nativeId: id, canonicalPath: file.path, copies: aside ? [file, { ...whole, kind: "archived-prefix" }] : [file], status: "canonical", key: "codex:" + id })
  else for (const copy of [whole, file].filter(({ path }) => process.argv.includes(path))) {
    fs.appendFileSync(${JSON.stringify(log)}, (copy === whole ? "whole-" : "") + id + " ")
    say({ kind: "session", provider: "codex", nativeId: id, sessionKey: "codex:" + id, ...copy, keys: ["codex:" + id] })
    say({ kind: "row", sessionKey: "codex:" + id, line: 1, role: "user", text: "size " + copy.sizeBytes, timestamp: null, recordKind: "event_msg", duplicateOf: null })
    say({ kind: "end", nativeId: id, keys: ["codex:" + id], rows: 1, skipped: 0, status: "complete" })
  }
}
say({ kind: "done", discovered: files.length, canonical: files.length, sessions: files.length, rows: files.length, errors: 0 })
`)
      const now = (sizes: Record<string, number>, hoursAgo: number, aside: Record<string, number> = {}) => {
        writeFileSync(log, "")
        const mtimeMs = Date.now() - hoursAgo * 3_600_000
        writeFileSync(
          files,
          JSON.stringify(
            Object.entries(sizes).map(([id, sizeBytes]) => ({ id, sizeBytes, mtimeMs, aside: aside[id] })),
          ),
        )
      }
      return { ag, now, read: () => readFileSync(log, "utf8").trim() }
    }

    test("a long conversation that only grew is read whole once a day, everything else in every run", async () => {
      const { ag, now, read } = agWithGrowingFiles()
      const run = async (sizeBytes: number, hoursAgo: number, rereadLongAfterMs?: number) => {
        now({ long: sizeBytes }, hoursAgo)
        const { codexWaiting } = await rebuildIndex(db, { incremental: true, agBin: ag, rereadLongAfterMs })
        return { read: read(), waiting: codexWaiting }
      }
      const lastTime = (column: "status" | "tail_fingerprint", value: string | null) =>
        db.run(`UPDATE sessions SET ${column} = ? WHERE id = 'codex:long'`, [value])
      const [day, long, isRead, waits] = [
        86_400_000,
        60_000_000,
        { read: "long", waiting: 0 },
        { read: "", waiting: 1 },
      ]
      expect(await run(long, 30, day)).toEqual(isRead)
      expect(await run(long + 1, 5, day)).toEqual(isRead)
      expect(await run(long + 2, 1, day)).toEqual(waits)
      expect(getSession(db, "codex:long")).toMatchObject({ status: "complete", message_count: 1, size_bytes: long + 1 })
      lastTime("status", "incomplete-tail")
      expect(await run(long + 3, 1, day)).toEqual(waits)
      expect(await run(long, 1, day)).toEqual(isRead)
      lastTime("status", "stale-unreadable")
      expect(await run(long + 4, 1, day)).toEqual(isRead)
      expect(await run(long + 5, 1)).toEqual(isRead)
      lastTime("tail_fingerprint", "compacted:1")
      expect(await run(long + 6, 1, day)).toEqual(isRead)
      lastTime("tail_fingerprint", null)
      expect(await run(1_000, 0, day)).toEqual(isRead)
      expect(await run(1_001, 0, day)).toEqual(isRead)
    })

    test("a search leaves a long conversation that grew to the next run, says so, and reads the short one behind it", async () => {
      const { ag, now, read } = agWithGrowingFiles()
      using queryDb = privateIndex(join(tempDir, "query-index.db"))
      initSchema(queryDb)
      const search = (session?: string) =>
        refreshIndexForQuery(queryDb, { agBin: ag, capMs: 20_000, session, profileRoots: { roots: [], failures: [] } })
      now({ long: 60_000_000, short: 1_000 }, 2)
      await rebuildIndex(queryDb, { incremental: true, agBin: ag })
      now({ long: 60_000_001, short: 1_001 }, 1)
      const refreshed = await search()
      expect(refreshed.indexed).toBe(1)
      expect(read()).toBe("short")
      const said = vi.spyOn(process.stderr, "write").mockReturnValue(true)
      reportQueryRefresh({ ...refreshed, roots: [] })
      const lines = said.mock.calls.map(([line]) => String(line))
      said.mockRestore()
      expect(lines.filter((line) => line.includes("partial"))).toEqual([
        "[recall] codex transcript refresh partial (long conversations left to the index run: 1). --session <id> reads one now.\n",
      ])
      queryDb.run("UPDATE sessions SET status = ? WHERE id = 'codex:long'", [SAID_ONLY])
      now({ long: 60_000_002, short: 1_001 }, 1)
      await search()
      expect(read(), "also when it was old and goes on").toBe("short")
      queryDb.run("UPDATE sessions SET tail_fingerprint = 'compacted:1' WHERE id = 'codex:long'")
      now({ long: 60_000_000, short: 1_001 }, 1)
      await search()
      expect(read(), "also when it was ever rewritten or got shorter").toBe("short")
      expect((await search("long")).providerPartial).toEqual([])
      expect(read()).toBe("short long")
    })

    test("a search leaves a long whole copy laid aside to the next run, which reads it and the live file at once", async () => {
      const { ag, now, read } = agWithGrowingFiles()
      using queryDb = privateIndex(join(tempDir, "query-index.db"))
      initSchema(queryDb)
      now({ cut: 60_000_000 }, 2)
      await rebuildIndex(queryDb, { incremental: true, agBin: ag })
      now({ cut: 1_000, back: 1_000 }, 1, { cut: 60_000_001, back: 60_000_001 })
      await refreshIndexForQuery(queryDb, { agBin: ag, capMs: 20_000, profileRoots: { roots: [], failures: [] } })
      expect(read(), "also of a conversation the index doesn't hold").toBe("")
      await rebuildIndex(queryDb, { incremental: true, agBin: ag, rereadLongAfterMs: 86_400_000 })
      expect(read()).toBe("whole-cut cut whole-back back")
    })

    test("session growth updates message count and ingests new messages", async () => {
      // First version with 2 messages
      const mockV1 = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "grow-test",
    canonicalPath: "/path/grow.jsonl",
    copies: [{ path: "/path/grow.jsonl", account: null, sizeBytes: 200, mtimeMs: 1000, lastEventAtMs: 1000 }],
    status: "canonical",
    key: "codex:grow-test"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "grow-test",
    sessionKey: "codex:grow-test",
    path: "/path/grow.jsonl",
    sizeBytes: 200,
    mtimeMs: 1000,
    lastEventAtMs: 1000,
    keys: ["codex:grow-test"]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:grow-test",
    line: 1,
    role: "user",
    text: "m1",
    timestamp: null,
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:grow-test",
    line: 2,
    role: "assistant",
    text: "m2",
    timestamp: null,
    recordKind: "response_item",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "grow-test",
    keys: ["codex:grow-test"],
    rows: 2,
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 2, errors: 0 }))
}
`)

      await indexCodexTranscripts(db, { agBin: mockV1 })
      expect(getSession(db, "codex:grow-test")?.message_count).toBe(2)

      // Second version grown to 4 messages with new size/mtime
      const mockV2 = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "grow-test",
    canonicalPath: "/path/grow.jsonl",
    copies: [{ path: "/path/grow.jsonl", account: null, sizeBytes: 400, mtimeMs: 2000, lastEventAtMs: 2000 }],
    status: "canonical",
    key: "codex:grow-test"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "grow-test",
    sessionKey: "codex:grow-test",
    path: "/path/grow.jsonl",
    sizeBytes: 400,
    mtimeMs: 2000,
    lastEventAtMs: 2000,
    keys: ["codex:grow-test"]
  }))
  for (let i = 1; i <= 4; i++) {
    console.log(JSON.stringify({
      kind: "row",
      sessionKey: "codex:grow-test",
      line: i,
      role: i % 2 === 1 ? "user" : "assistant",
      text: "grown m" + i,
      timestamp: null,
      recordKind: "event_msg",
      duplicateOf: null
    }))
  }
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "grow-test",
    keys: ["codex:grow-test"],
    rows: 4,
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 4, errors: 0 }))
}
`)

      const res = await indexCodexTranscripts(db, { agBin: mockV2 })
      expect(res.sessions).toBe(1)
      expect(res.rows).toBe(4)
      const updated = getSession(db, "codex:grow-test")
      expect(updated?.message_count).toBe(4)
      expect(updated?.size_bytes).toBe(400)
      expect(updated?.mtime_ms).toBe(2000)

      const msgs = db
        .prepare("SELECT content FROM messages WHERE session_id = ? ORDER BY id")
        .all("codex:grow-test") as { content: string }[]
      expect(msgs).toHaveLength(4)
      expect(msgs[3]!.content).toBe("grown m4")
    })
  })

  describe("29170: codex tool events reach the index", () => {
    function makeToolProducer(opts: { version: number; tools: boolean; meta?: boolean }): string {
      const toolLines = opts.tools
        ? `
const cmd = JSON.stringify({ cmd: "herdr pane list", workdir: "/hh" })
for (const line of [2, 3]) {
  console.log(JSON.stringify({
    kind: "tool",
    sessionKey: "codex:tool-test",
    line,
    phase: "call",
    toolName: "exec_command",
    toolCallId: "call_" + line,
    text: cmd,
    timestamp: "2026-04-30T19:06:26.965Z",
    recordKind: "response_item",
    duplicateOf: null
  }))
}
console.log(JSON.stringify({
  kind: "tool",
  sessionKey: "codex:tool-test",
  line: 4,
  phase: "output",
  toolName: "exec_command",
  toolCallId: "call_2",
  text: "Chunk ID: abc\\nWall time: 0.0 seconds\\nOutput:\\nhabitants",
  timestamp: "2026-04-30T19:06:27.089Z",
  recordKind: "response_item",
  duplicateOf: null
}))
`
        : ""
      const endTools = opts.tools ? 3 : 0
      return makeMockAg(`
const args = process.argv.slice(2)
const listSchema = JSON.stringify({ kind: "schema", version: 1, generator: "ag-transcript-list" })
const exportSchema = JSON.stringify({ kind: "schema", version: ${opts.version}, generator: "ag-transcript-export" })
if (args.includes("list")) {
  console.log(listSchema)
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "tool-test",
    canonicalPath: "/path/tool.jsonl",
    copies: [{ path: "/path/tool.jsonl", account: null, sizeBytes: 300, mtimeMs: 1000, lastEventAtMs: 1000 }],
    status: "canonical",
    key: "codex:tool-test"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(exportSchema)
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "tool-test",
    sessionKey: "codex:tool-test",
    path: "/path/tool.jsonl",
    sizeBytes: 300,
    mtimeMs: 1000,
    lastEventAtMs: 1000,
    keys: ["codex:tool-test"]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:tool-test",
    line: 1,
    role: "user",
    text: "run the census twice",
    timestamp: "2026-04-30T19:06:26.900Z",
    recordKind: "event_msg",
    duplicateOf: null
  }))
${toolLines}
if (${Boolean(opts.meta)}) {
  for (const [line, metaType] of [[5, "token_usage_record"], [6, "task_complete"]]) {
    console.log(JSON.stringify({ kind: "meta", sessionKey: "codex:tool-test", line, metaType,
      timestamp: "2026-04-30T19:06:27.100Z", ordinal: line, turnId: "metadata-turn-id", responseId: null,
      usageKey: metaType === "token_usage_record" ? "codex:metadata-turn-id#5" : null,
      totalTokens: metaType === "token_usage_record" ? 17 : null,
      usage: metaType === "token_usage_record" ? { total_tokens: 17 } : null, turnUsage: null, threadUsage: null }))
  }
}
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "tool-test",
    keys: ["codex:tool-test"],
    rows: 1,
    tools: ${endTools},
    meta: ${opts.meta ? 2 : 0},
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 1, tools: ${endTools}, errors: 0 }))
}
`)
    }

    // Acceptance: additive metadata never creates prose or changes text/tool counts.
    // The existing version-2 fixture had only known row/tool kinds.
    test.each([false, true])("stores text and tools with unchanged counts when metadata=%s", async (meta) => {
      const res = await indexCodexTranscripts(db, { agBin: makeToolProducer({ version: 2, tools: true, meta }) })
      // rows is every stored message (narration + tool events); tools is the tool subset.
      expect(res.rows).toBe(4)
      expect(res.tools).toBe(3)

      const rows = db
        .prepare("SELECT type, tool_name, content, line FROM messages WHERE session_id = ? ORDER BY line")
        .all("codex:tool-test") as {
        type: string
        tool_name: string | null
        content: string | null
        line: number
      }[]

      expect(rows.map((r) => r.type)).toEqual(["user", "tool_use", "tool_use", "tool_result"])
      expect(rows.filter((r) => r.tool_name === "exec_command")).toHaveLength(3)
      expect(rows[2]!.line).toBe(3)
      expect(rows[3]!.content).toContain("Chunk ID")
      expect(JSON.stringify(rows)).not.toContain("metadata-turn-id")

      const repeated = db
        .prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND type = 'tool_use' AND content = ?")
        .get("codex:tool-test", JSON.stringify({ cmd: "herdr pane list", workdir: "/hh" })) as { n: number }
      expect(repeated.n).toBe(2)
    })

    test("a version 1 stream still indexes narration and never synthesizes tool rows", async () => {
      const res = await indexCodexTranscripts(db, { agBin: makeToolProducer({ version: 1, tools: false }) })
      expect(res.rows).toBe(1)
      expect(res.tools).toBe(0)

      const toolRows = db
        .prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND tool_name IS NOT NULL")
        .get("codex:tool-test") as { n: number }
      expect(toolRows.n).toBe(0)
    })
  })

  describe("Chief Review Correction 1: Top-Level Clearing & Targeted Force", () => {
    test("throws fail-loud error if --force is used without explicit --path", async () => {
      await expect(rebuildIndex(db, { force: true, skipCodex: true })).rejects.toThrow(
        "--force is only permitted when an explicit --path is specified",
      )
    })

    test("targeted force preserves existing sessions and does not wipe the database", async () => {
      // Seed prior session A in DB
      upsertSession(db, "codex:prior-sess-a", "/prior/cwd", "/prior/sess-a.jsonl", 1000, 1000, 2, null, {
        status: "complete",
      })
      insertMessage(db, "codex:prior-sess-a:1", "codex:prior-sess-a", "user", "prior msg 1", null, null, 1000)
      insertMessage(db, "codex:prior-sess-a:2", "codex:prior-sess-a", "assistant", "prior msg 2", null, null, 1000)

      const targetPath = join(tempDir, "target-sess-b.jsonl")
      writeFileSync(targetPath, '{"type":"session_meta"}\n')

      const mock = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({ kind: "done", discovered: 0, canonical: 0, ambiguous: 0, stale: 0, invalid: 0 }))
  process.exit(0)
}
console.log(JSON.stringify({ kind: "schema", version: 1 }))
console.log(JSON.stringify({
  kind: "session",
  provider: "codex",
  nativeId: "sess-b",
  sessionKey: "codex:sess-b",
  path: ${JSON.stringify(targetPath)},
  keys: ["codex:sess-b"]
}))
console.log(JSON.stringify({
  kind: "row",
  sessionKey: "codex:sess-b",
  line: 1,
  role: "user",
  text: "target msg 1",
  timestamp: null,
  recordKind: "event_msg",
  duplicateOf: null
}))
console.log(JSON.stringify({
  kind: "end",
  nativeId: "sess-b",
  keys: ["codex:sess-b"],
  rows: 1,
  skipped: 0,
  status: "complete"
}))
console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 1, errors: 0 }))
`)

      const res = await rebuildIndex(db, {
        path: targetPath,
        force: true,
        agBin: mock,
      })

      expect(res.codexSessions).toBe(1)
      // Prior session A must survive intact!
      const priorSess = getSession(db, "codex:prior-sess-a")
      expect(priorSess).toBeDefined()
      expect(priorSess?.message_count).toBe(2)
      const priorMsgs = db.prepare("SELECT * FROM messages WHERE session_id = ?").all("codex:prior-sess-a")
      expect(priorMsgs).toHaveLength(2)

      // Target session B was indexed
      const targetSess = getSession(db, "codex:sess-b")
      expect(targetSess).toBeDefined()
      expect(targetSess?.message_count).toBe(1)
    })

    test("arbitrary path without .codex or rollout- heuristic is exported and indexed", async () => {
      const arbitraryPath = join(tempDir, "custom-name-no-prefix.jsonl")
      writeFileSync(arbitraryPath, '{"type":"session_meta"}\n')

      const invocationLog = join(tempDir, "arbitrary-invocations.txt")
      const mock = makeMockAg(`
import { appendFileSync } from "node:fs"
appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(process.argv.slice(2)) + "\\n")
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({ kind: "done", discovered: 0, canonical: 0, ambiguous: 0, stale: 0, invalid: 0 }))
  process.exit(0)
}
console.log(JSON.stringify({ kind: "schema", version: 1 }))
console.log(JSON.stringify({
  kind: "session",
  provider: "codex",
  nativeId: "custom-native-id",
  sessionKey: "codex:custom-native-id",
  path: ${JSON.stringify(arbitraryPath)},
  keys: ["codex:custom-native-id"]
}))
console.log(JSON.stringify({
  kind: "row",
  sessionKey: "codex:custom-native-id",
  line: 1,
  role: "user",
  text: "custom text",
  timestamp: null,
  recordKind: "event_msg",
  duplicateOf: null
}))
console.log(JSON.stringify({
  kind: "end",
  nativeId: "custom-native-id",
  keys: ["codex:custom-native-id"],
  rows: 1,
  skipped: 0,
  status: "complete"
}))
console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 1, errors: 0 }))
`)

      const res = await rebuildIndex(db, {
        path: arbitraryPath,
        agBin: mock,
      })

      expect(res.codexSessions).toBe(1)
      const sess = getSession(db, "codex:custom-native-id")
      expect(sess).toBeDefined()
      expect(sess?.message_count).toBe(1)
    })
  })

  describe("Chief Review Correction 2: Real Copy Metadata & Keys Without SHA-256", () => {
    test("consumes real copy metadata and keys directly without SHA-256 rederivation", async () => {
      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "meta-test",
    canonicalPath: "/path/meta.jsonl",
    copies: [{
      path: "/path/meta.jsonl",
      account: "test@example.com",
      sizeBytes: 12345,
      mtimeMs: 1726000000000,
      lastEventAtMs: 1726000050000,
      decision: "canonical",
      key: "codex:meta-test"
    }],
    status: "canonical",
    key: "codex:meta-test"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "meta-test",
    sessionKey: "codex:meta-test",
    path: "/path/meta.jsonl",
    sizeBytes: 12345,
    mtimeMs: 1726000000000,
    lastEventAtMs: 1726000050000,
    keys: ["codex:meta-test"],
    copies: [{
      path: "/path/meta.jsonl",
      account: "test@example.com",
      sizeBytes: 12345,
      mtimeMs: 1726000000000,
      lastEventAtMs: 1726000050000,
      decision: "canonical",
      key: "codex:meta-test"
    }]
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:meta-test",
    line: 1,
    role: "user",
    text: "meta msg",
    timestamp: null,
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "meta-test",
    keys: ["codex:meta-test"],
    rows: 1,
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 1, errors: 0 }))
}
`)

      const pass1 = await indexCodexTranscripts(db, { agBin: mock })
      expect(pass1.sessions).toBe(1)
      const sess = getSession(db, "codex:meta-test")
      expect(sess?.size_bytes).toBe(12345)
      expect(sess?.mtime_ms).toBe(1726000000000)
      expect(sess?.last_event_at_ms).toBe(1726000050000)

      // Second pass: unchanged metadata skips export
      const pass2 = await indexCodexTranscripts(db, { agBin: mock })
      expect(pass2.skipped).toBe(1)
      expect(pass2.sessions).toBe(0)
    })
  })

  describe("Chief Review Correction 4: Duplicate Provenance & Search Semantics", () => {
    test("representation pair collapses to 1 search hit while retaining both physical rows and naming duplicate line", () => {
      const sessId = "codex:dup-provenance-test"
      upsertSession(db, sessId, "/test/path", "/test/dup.jsonl", 1000, 1000, 2)

      // Canonical row (e.g. from response_item) at line 10
      insertMessage(db, `${sessId}:10`, sessId, "user", "quantum superposition query", null, null, 1000, null, 10)
      // Duplicate row (e.g. from event_msg) at line 11 pointing to line 10
      insertMessage(db, `${sessId}:11`, sessId, "user", "quantum superposition query", null, null, 1000, 10, 11)

      // Both physical rows exist in messages table
      const rows = db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY line").all(sessId) as {
        line: number
        duplicate_of: number | null
      }[]
      expect(rows).toHaveLength(2)
      expect(rows[0]!.line).toBe(10)
      expect(rows[0]!.duplicate_of).toBeNull()
      expect(rows[1]!.line).toBe(11)
      expect(rows[1]!.duplicate_of).toBe(10)

      // Search returns 1 hit for line 10 with duplicate_line: 11
      const searchRes = ftsSearchWithSnippet(db, "quantum superposition")
      expect(searchRes.results).toHaveLength(1)
      const hit = searchRes.results[0]!
      expect(hit.line).toBe(10)
      expect((hit as unknown as { duplicate_line: number }).duplicate_line).toBe(11)
    })

    test("repeated utterances across turn/tool boundaries remain distinct search hits", () => {
      const sessId = "codex:repeated-turns-test"
      upsertSession(db, sessId, "/test/path", "/test/turns.jsonl", 1000, 1000, 2)

      // Turn 1 utterance
      insertMessage(db, `${sessId}:10`, sessId, "user", "recurrent deployment trigger", null, null, 1000, null, 10)
      // Turn 2 utterance (after tool/agent events) - duplicate_of is null
      insertMessage(db, `${sessId}:30`, sessId, "user", "recurrent deployment trigger", null, null, 2000, null, 30)

      const searchRes = ftsSearchWithSnippet(db, "recurrent deployment trigger")
      expect(searchRes.results).toHaveLength(2)
    })
  })

  describe("Chief Review Correction 5: Reason-Coded Failures & Status Reporting", () => {
    test("ingests wire skipped, unreadable, and error records with reason breakdown", async () => {
      const mock = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "reason-test",
    canonicalPath: "/path/reason.jsonl",
    copies: [{ path: "/path/reason.jsonl", account: null, sizeBytes: 100, mtimeMs: 1000, lastEventAtMs: null, decision: "canonical", key: "codex:reason-test" }],
    status: "canonical",
    key: "codex:reason-test"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "reason-test",
    sessionKey: "codex:reason-test",
    path: "/path/reason.jsonl",
    keys: ["codex:reason-test"]
  }))
  console.log(JSON.stringify({ kind: "skipped", line: 5, reason: "no-text", path: "/path/reason.jsonl" }))
  console.log(JSON.stringify({ kind: "unreadable", reason: "bad-decompression", path: "/path/unreadable.jsonl" }))
  console.log(JSON.stringify({ kind: "error", message: "network-timeout", path: "/path/error.jsonl" }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "reason-test",
    keys: ["codex:reason-test"],
    rows: 0,
    skipped: 1,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 0, errors: 1 }))
}
`)

      const res = await indexCodexTranscripts(db, { agBin: mock })
      expect(res.failures.map(({ kind, reason }) => ({ kind, reason }))).toEqual([
        { kind: "unreadable", reason: "bad-decompression" },
        { kind: "error", reason: "network-timeout" },
      ])
      expect(res.reasonCounts["no-text"]).toBe(1)
      expect(res.reasonCounts["bad-decompression"]).toBe(1)
      expect(res.reasonCounts["network-timeout"]).toBe(1)
    })

    test("safeRollback throws loud critical error if rollback fails", () => {
      const mockDb = {
        run: (sql: string) => {
          if (sql === "ROLLBACK") throw new Error("database is locked")
        },
      } as unknown as Database

      expect(() => safeRollback(mockDb)).toThrow("CRITICAL: Database transaction rollback failed: database is locked")
    })
  })

  describe("Chief Review Correction 6: Streaming Row Inserts & Bounded Memory", () => {
    test("rollback on shrink completely undoes streamed row inserts and restores prior messages", async () => {
      // Seed prior session with 3 messages
      upsertSession(db, "codex:stream-shrink", "/p", "/stream.jsonl", 1000, 1000, 3, null, { status: "complete" })
      for (let i = 1; i <= 3; i++) {
        insertMessage(db, `codex:stream-shrink:${i}`, "codex:stream-shrink", "user", `orig msg ${i}`, null, null, 1000)
      }

      const mockShrunk = makeMockAg(`
const args = process.argv.slice(2)
if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "stream-shrink",
    canonicalPath: "/path/stream.jsonl",
    copies: [{ path: "/path/stream.jsonl", account: null, sizeBytes: 50, mtimeMs: 2000, lastEventAtMs: null, decision: "canonical", key: "codex:stream-shrink" }],
    status: "canonical",
    key: "codex:stream-shrink"
  }))
  console.log(JSON.stringify({ kind: "done", discovered: 1, canonical: 1 }))
} else {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "stream-shrink",
    sessionKey: "codex:stream-shrink",
    path: "/path/stream.jsonl",
    keys: ["codex:stream-shrink"]
  }))
  // Stream only 1 row (shrunk from 3)
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:stream-shrink",
    line: 1,
    role: "user",
    text: "shrunk msg",
    timestamp: null,
    recordKind: "event_msg",
    duplicateOf: null
  }))
  console.log(JSON.stringify({
    kind: "end",
    nativeId: "stream-shrink",
    keys: ["codex:stream-shrink"],
    rows: 1,
    skipped: 0,
    status: "complete"
  }))
  console.log(JSON.stringify({ kind: "done", sessions: 1, rows: 1, errors: 0 }))
}
`)

      await indexCodexTranscripts(db, { agBin: mockShrunk })

      // Status marked shrunk
      const sess = getSession(db, "codex:stream-shrink")
      expect(sess?.status).toBe("shrunk")
      // Prior 3 messages must remain in database intact
      const msgs = db.prepare("SELECT * FROM messages WHERE session_id = ?").all("codex:stream-shrink")
      expect(msgs).toHaveLength(3)
    })
  })

  describe("Chief Review 2106: Correction 1 - Public Rebuild Preserves Good Data", () => {
    test("public rebuildIndex preserves prior rows when Ag readiness preflight fails", async () => {
      upsertSession(db, "prior-session-1", "/hh", "prior.jsonl", Date.now() - 1000, Date.now(), 1)
      insertMessage(db, "uuid-1", "prior-session-1", "user", "Prior good message", null, null, Date.now())

      const brokenAg = join(tempDir, "broken-ag-nonexistent")
      await expect(rebuildIndex(db, { agBin: brokenAg })).rejects.toThrow()

      const stored = getSession(db, "prior-session-1")
      expect(stored).toBeDefined()
      const msgs = db.prepare("SELECT * FROM messages WHERE session_id = ?").all("prior-session-1")
      expect(msgs).toHaveLength(1)
    })
  })

  describe("Chief Review 2106: Correction 2 - Skip, Growth & Ambiguous Copies", () => {
    describe("fixture producer", () => {
      test("fixture producer two-pass skip exports 0 paths on second pass", async () => {
        const codexHome = join(tempDir, "codex-home-skip-fixture")
        const producerAg = makeFixtureProducer(codexHome)
        const sessionDir = join(codexHome, ".codex/sessions/2026/09/21")
        mkdirSync(sessionDir, { recursive: true })
        const rolloutFile = join(sessionDir, "rollout-2026-09-21T10-00-00-019fce85-test-skip.jsonl")
        writeFileSync(
          rolloutFile,
          JSON.stringify({
            type: "session_meta",
            payload: { id: "019fce85-test-skip", cwd: "/home/work", timestamp: "2026-09-21T10:00:00.000Z" },
          }) +
            "\n" +
            JSON.stringify({
              type: "event_msg",
              payload: { type: "user_message", message: "Fixture producer message 1" },
            }) +
            "\n",
        )

        // Pass 1: explicit path indexing
        const pass1 = await indexCodexTranscripts(db, { agBin: producerAg, path: rolloutFile })
        expect(pass1.sessions).toBe(1)
        expect(pass1.rows).toBe(1)
        expect(pass1.skipped).toBe(0)

        // Pass 2: catalog indexing with same unchanged file -> 0 paths exported, 1 skipped
        const pass2 = await indexCodexTranscripts(db, { agBin: producerAg })
        expect(pass2.sessions).toBe(0)
        expect(pass2.rows).toBe(0)
        expect(pass2.skipped).toBe(1)
      })

      test("fixture producer grown file selects and updates session", async () => {
        const codexHome = join(tempDir, "codex-home-growth-fixture")
        const producerAg = makeFixtureProducer(codexHome)
        const sessionDir = join(codexHome, ".codex/sessions/2026/09/21")
        mkdirSync(sessionDir, { recursive: true })
        const rolloutFile = join(sessionDir, "rollout-2026-09-21T11-00-00-019fce85-test-grow.jsonl")
        writeFileSync(
          rolloutFile,
          JSON.stringify({
            type: "session_meta",
            payload: { id: "019fce85-test-grow", cwd: "/home/work", timestamp: "2026-09-21T11:00:00.000Z" },
          }) +
            "\n" +
            JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Initial message" } }) +
            "\n",
        )

        const pass1 = await indexCodexTranscripts(db, { agBin: producerAg })
        expect(pass1.sessions).toBe(1)
        expect(pass1.rows).toBe(1)

        // Grow file by adding a second message
        writeFileSync(
          rolloutFile,
          JSON.stringify({
            type: "session_meta",
            payload: { id: "019fce85-test-grow", cwd: "/home/work", timestamp: "2026-09-21T11:00:00.000Z" },
          }) +
            "\n" +
            JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Initial message" } }) +
            "\n" +
            JSON.stringify({
              type: "response_item",
              payload: { type: "message", role: "assistant", content: [{ type: "text", text: "Grown message 2" }] },
            }) +
            "\n",
        )

        const pass2 = await indexCodexTranscripts(db, { agBin: producerAg })
        expect(pass2.sessions).toBe(1)
        expect(pass2.rows).toBe(2)
        expect(pass2.skipped).toBe(0)

        const sess = getSession(db, "codex:019fce85-test-grow")
        expect(sess?.message_count).toBe(2)
      })

      test("fixture producer indexes genuinely ambiguous copies under distinct keys", async () => {
        const codexHome = join(tempDir, "codex-home-ambig-fixture")
        const producerAg = makeFixtureProducer(codexHome)
        mkdirSync(join(codexHome, ".codex/sessions"), { recursive: true })
        const acc1Dir = join(codexHome, ".config/ag/profiles/codex/work/sessions/2026/09/21")
        const acc2Dir = join(codexHome, ".config/ag/profiles/codex/personal/sessions/2026/09/21")
        mkdirSync(acc1Dir, { recursive: true })
        mkdirSync(acc2Dir, { recursive: true })

        const file1 = join(acc1Dir, "rollout-2026-09-21T12-00-00-019fce85-test-ambig.jsonl")
        const file2 = join(acc2Dir, "rollout-2026-09-21T12-00-00-019fce85-test-ambig.jsonl")

        const content =
          JSON.stringify({
            type: "session_meta",
            payload: { id: "019fce85-test-ambig", cwd: "/home/work", timestamp: "2026-09-21T12:00:00.000Z" },
          }) +
          "\n" +
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Ambiguous message" } }) +
          "\n"
        writeFileSync(file1, content)
        writeFileSync(file2, content)
        const fixedTime = new Date("2026-09-21T12:00:00.000Z")
        utimesSync(file1, fixedTime, fixedTime)
        utimesSync(file2, fixedTime, fixedTime)

        const result = await indexCodexTranscripts(db, { agBin: producerAg })
        expect(result.sessions).toBe(1)
        expect(result.ambiguous).toBe(1)

        const allSessions = db.prepare("SELECT id, status, size_bytes FROM sessions WHERE id LIKE 'codex:%'").all() as {
          id: string
          status: string
          size_bytes: number
        }[]
        expect(allSessions).toHaveLength(2)
        expect(allSessions[0]?.id).not.toBe(allSessions[1]?.id)
        for (const s of allSessions) {
          expect(s.status).toBe("complete")
        }
      })
    })

    describe(
      runReal && realProducerEntry
        ? "real producer"
        : "real producer (requires producer opt-in and AG_REAL_PRODUCER_ENTRY/AG_BIN)",
      () => {
        test("real producer variant refuses loudly when ag is absent instead of switching silently", () => {
          const origAgBin = process.env.AG_BIN
          const origTestEntry = process.env.AG_REAL_PRODUCER_ENTRY
          try {
            delete process.env.AG_REAL_PRODUCER_ENTRY
            process.env.AG_BIN = join(tempDir, "nonexistent-ag-bin.ts")
            expect(() => makeRealAg()).toThrow(
              /makeRealAg: real ag producer entry does not exist at .* Real-producer variant refuses loudly when ag is absent instead of switching silently\./,
            )
          } finally {
            if (origTestEntry === undefined) delete process.env.AG_REAL_PRODUCER_ENTRY
            else process.env.AG_REAL_PRODUCER_ENTRY = origTestEntry
            if (origAgBin === undefined) {
              delete process.env.AG_BIN
            } else {
              process.env.AG_BIN = origAgBin
            }
          }
        })

        test.skipIf(!runReal || !realProducerEntry)(
          "real producer two-pass skip exports 0 paths on second pass",
          async () => {
            const codexHome = join(tempDir, "codex-home-skip-real")
            const realAg = makeRealAg(codexHome)
            const sessionDir = join(codexHome, ".codex/sessions/2026/09/21")
            mkdirSync(sessionDir, { recursive: true })
            const rolloutFile = join(sessionDir, "rollout-2026-09-21T10-00-00-019fce85-test-skip.jsonl")
            writeFileSync(
              rolloutFile,
              JSON.stringify({
                type: "session_meta",
                timestamp: "2026-09-21T12:00:00.000Z",
                payload: { id: "019fce85-test-skip", cwd: "/home/work", timestamp: "2026-09-21T10:00:00.000Z" },
              }) +
                "\n" +
                JSON.stringify({
                  type: "event_msg",
                  payload: { type: "user_message", message: "Real producer message 1" },
                }) +
                "\n",
            )

            // Pass 1: explicit path indexing
            const pass1 = await indexCodexTranscripts(db, { agBin: realAg, path: rolloutFile })
            expect(pass1.sessions).toBe(1)
            expect(pass1.rows).toBe(1)
            expect(pass1.skipped).toBe(0)

            // Pass 2: catalog indexing with same unchanged file -> 0 paths exported, 1 skipped
            const pass2 = await indexCodexTranscripts(db, { agBin: realAg })
            expect(pass2.sessions).toBe(0)
            expect(pass2.rows).toBe(0)
            expect(pass2.skipped).toBe(1)
          },
        )

        test.skipIf(!runReal || !realProducerEntry)(
          "real producer grown file selects and updates session",
          async () => {
            const codexHome = join(tempDir, "codex-home-growth-real")
            const realAg = makeRealAg(codexHome)
            const sessionDir = join(codexHome, ".codex/sessions/2026/09/21")
            mkdirSync(sessionDir, { recursive: true })
            const rolloutFile = join(sessionDir, "rollout-2026-09-21T11-00-00-019fce85-test-grow.jsonl")
            writeFileSync(
              rolloutFile,
              JSON.stringify({
                type: "session_meta",
                timestamp: "2026-09-21T12:00:00.000Z",
                payload: { id: "019fce85-test-grow", cwd: "/home/work", timestamp: "2026-09-21T11:00:00.000Z" },
              }) +
                "\n" +
                JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Initial message" } }) +
                "\n",
            )

            const pass1 = await indexCodexTranscripts(db, { agBin: realAg })
            expect(pass1.sessions).toBe(1)
            expect(pass1.rows).toBe(1)

            // Grow file by adding a second message
            writeFileSync(
              rolloutFile,
              JSON.stringify({
                type: "session_meta",
                timestamp: "2026-09-21T12:00:00.000Z",
                payload: { id: "019fce85-test-grow", cwd: "/home/work", timestamp: "2026-09-21T11:00:00.000Z" },
              }) +
                "\n" +
                JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Initial message" } }) +
                "\n" +
                JSON.stringify({
                  type: "response_item",
                  payload: { type: "message", role: "assistant", content: [{ type: "text", text: "Grown message 2" }] },
                }) +
                "\n",
            )

            const pass2 = await indexCodexTranscripts(db, { agBin: realAg })
            expect(pass2.sessions).toBe(1)
            expect(pass2.rows).toBe(2)
            expect(pass2.skipped).toBe(0)

            const sess = getSession(db, "codex:019fce85-test-grow")
            expect(sess?.message_count).toBe(2)
          },
        )

        test.skipIf(!runReal || !realProducerEntry)(
          "real producer indexes genuinely ambiguous copies under distinct keys",
          async () => {
            const codexHome = join(tempDir, "codex-home-ambig-real")
            const realAg = makeRealAg(codexHome)
            mkdirSync(join(codexHome, ".codex/sessions"), { recursive: true })
            const acc1Dir = join(codexHome, ".config/ag/profiles/codex/work/sessions/2026/09/21")
            const acc2Dir = join(codexHome, ".config/ag/profiles/codex/personal/sessions/2026/09/21")
            mkdirSync(acc1Dir, { recursive: true })
            mkdirSync(acc2Dir, { recursive: true })

            const file1 = join(acc1Dir, "rollout-2026-09-21T12-00-00-019fce85-test-ambig.jsonl")
            const file2 = join(acc2Dir, "rollout-2026-09-21T12-00-00-019fce85-test-ambig.jsonl")

            const content =
              JSON.stringify({
                type: "session_meta",
                timestamp: "2026-09-21T12:00:00.000Z",
                payload: { id: "019fce85-test-ambig", cwd: "/home/work", timestamp: "2026-09-21T12:00:00.000Z" },
              }) +
              "\n" +
              JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Ambiguous message" } }) +
              "\n"
            writeFileSync(file1, content)
            writeFileSync(file2, content)
            const fixedTime = new Date("2026-09-21T12:00:00.000Z")
            utimesSync(file1, fixedTime, fixedTime)
            utimesSync(file2, fixedTime, fixedTime)

            const result = await indexCodexTranscripts(db, { agBin: realAg })
            expect(result.sessions).toBe(1)
            expect(result.ambiguous).toBe(1)

            const allSessions = db
              .prepare("SELECT id, status, size_bytes FROM sessions WHERE id LIKE 'codex:%'")
              .all() as {
              id: string
              status: string
              size_bytes: number
            }[]
            expect(allSessions).toHaveLength(2)
            expect(allSessions[0]?.id).not.toBe(allSessions[1]?.id)
            for (const s of allSessions) {
              expect(s.status).toBe("complete")
            }
          },
        )
      },
    )
  })

  describe("Chief Review 2106 / 2150: Correction 3 - 42-Day Retention & 30-Day Search Default", () => {
    test("public rebuild indexes older-than-30d native fixtures; 30d default search omits them; extended search finds them", async () => {
      const now = Date.now()
      const thirtyFiveDaysAgo = now - 35 * 24 * 60 * 60 * 1000

      // Create native Claude fixture
      const claudeDir = join(tempDir, "claude-corpus")
      mkdirSync(claudeDir, { recursive: true })
      const claudeFile = join(claudeDir, "claude-35d.jsonl")
      const claudeLines = [
        JSON.stringify({
          type: "user",
          message: { content: "Searching ancient thirty-five day old topic claude" },
          timestamp: new Date(thirtyFiveDaysAgo).toISOString(),
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Answer from thirty-five days ago" }] },
          timestamp: new Date(thirtyFiveDaysAgo + 1000).toISOString(),
        }),
      ]
      writeFileSync(claudeFile, claudeLines.join("\n") + "\n", "utf8")
      utimesSync(claudeFile, new Date(thirtyFiveDaysAgo), new Date(thirtyFiveDaysAgo))

      // Create native Codex fixture
      const codexHome = join(tempDir, "codex-corpus")
      const sessionDir = join(codexHome, ".codex/sessions/2026/12/13")
      mkdirSync(sessionDir, { recursive: true })
      const codexFile = join(sessionDir, "rollout-2026-12-13T10-00-00-019fce85-test-35d.jsonl")
      const codexLines = [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "019fce85-test-35d", cwd: "/home/work", timestamp: new Date(thirtyFiveDaysAgo).toISOString() },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "user_message", message: "Searching ancient thirty-five day old topic codex" },
          timestamp: new Date(thirtyFiveDaysAgo).toISOString(),
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Codex answer from thirty-five days ago" }],
          },
          timestamp: new Date(thirtyFiveDaysAgo + 1000).toISOString(),
        }),
      ]
      writeFileSync(codexFile, codexLines.join("\n") + "\n", "utf8")
      utimesSync(codexFile, new Date(thirtyFiveDaysAgo), new Date(thirtyFiveDaysAgo))

      const fixtureAg = makeFixtureProducer(codexHome)

      // Ingest via public path/indexer
      await rebuildIndex(db, { path: claudeFile, skipCodex: true })
      await rebuildIndex(db, { path: codexFile, agBin: fixtureAg })

      // Verify both sessions and messages exist in SQLite
      const claudeSess = getSession(db, "claude-35d")
      expect(claudeSess).toBeDefined()
      expect(claudeSess?.message_count).toBeGreaterThan(0)

      const codexSess = getSession(db, "codex:019fce85-test-35d")
      expect(codexSess).toBeDefined()
      expect(codexSess?.message_count).toBeGreaterThan(0)

      // Default 30-day search window omits 45-day-old records
      const defaultSearch = ftsSearchWithSnippet(db, "thirty-five", { sinceTime: now - 30 * 24 * 60 * 60 * 1000 })
      expect(defaultSearch.results).toHaveLength(0)

      // Extended search window (cutoffTime / 42 days) finds both
      const cutoffTime = now - WHOLE_FOR_MS
      const extendedSearch = ftsSearchWithSnippet(db, "thirty-five", { sinceTime: cutoffTime })
      expect(extendedSearch.results.length).toBeGreaterThanOrEqual(2)

      // Actual public incremental rebuild with native fixtures preserves them across prune
      await rebuildIndex(db, { incremental: true, agBin: fixtureAg })

      const claudeSessAfter = getSession(db, "claude-35d")
      expect(claudeSessAfter).toBeDefined()
      expect(claudeSessAfter?.message_count).toBeGreaterThan(0)

      const codexSessAfter = getSession(db, "codex:019fce85-test-35d")
      expect(codexSessAfter).toBeDefined()
      expect(codexSessAfter?.message_count).toBeGreaterThan(0)

      const defaultSearchAfter = ftsSearchWithSnippet(db, "thirty-five", { sinceTime: now - 30 * 24 * 60 * 60 * 1000 })
      expect(defaultSearchAfter.results).toHaveLength(0)

      const extendedSearchAfter = ftsSearchWithSnippet(db, "thirty-five", { sinceTime: cutoffTime })
      expect(extendedSearchAfter.results.length).toBeGreaterThanOrEqual(2)
    })
  })

  describe("Chief Review 2106: Correction 4 - Public Search Output Line Provenance", () => {
    test("public search output formats line and duplicateLine while keeping unmarked repeated utterance distinct", () => {
      const sessionId = "search-line-provenance"
      upsertSession(db, sessionId, "/hh", "session.jsonl", Date.now(), Date.now(), 3)

      insertMessage(db, "m1", sessionId, "user", "exact match query", null, null, Date.now(), null, 1)
      insertMessage(db, "m2", sessionId, "user", "exact match query", null, null, Date.now(), 1, 2)
      insertMessage(db, "m3", sessionId, "user", "exact match query", null, null, Date.now(), null, 5)

      const searchRes = ftsSearchWithSnippet(db, "exact match query")
      expect(searchRes.results).toHaveLength(2)

      const firstHit = searchRes.results.find((r) => r.line === 1)
      expect(firstHit).toBeDefined()
      expect(firstHit?.line).toBe(1)
      expect((firstHit as { duplicate_line?: number | null }).duplicate_line).toBe(2)

      const secondHit = searchRes.results.find((r) => r.line === 5)
      expect(secondHit).toBeDefined()
      expect(secondHit?.line).toBe(5)
      expect((secondHit as { duplicate_line?: number | null }).duplicate_line).toBeNull()
    })
  })

  describe("Chief Review 2150: Corrections 1 & 2 - Prior Good Data Preservation & Shrink Prune Safety", () => {
    test("public rebuild preserves prior good Claude session when subsequent read fails or is malformed after valid first record", async () => {
      const claudeDir = join(tempDir, "claude-preservation")
      mkdirSync(claudeDir, { recursive: true })
      const sessionPath = join(claudeDir, "session-preserve.jsonl")

      // Write initial valid transcript
      const lines = [
        JSON.stringify({ type: "user", message: { content: "Original preserved query" } }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Original preserved response" }] },
        }),
      ]
      writeFileSync(sessionPath, lines.join("\n") + "\n", "utf8")

      // Initial public rebuild
      await rebuildIndex(db, { path: sessionPath, skipCodex: true })
      const initialSess = getSession(db, "session-preserve")
      expect(initialSess).toBeDefined()
      expect(initialSess?.message_count).toBe(2)
      expect(initialSess?.status).toBe("complete")

      // Corrupt the file: valid first user line followed by malformed second line!
      const corruptLines = [
        JSON.stringify({ type: "user", message: { content: "First valid user prompt in v2" } }),
        "NOT_VALID_JSON_AT_ALL\n\n{{{corrupt",
      ]
      writeFileSync(sessionPath, corruptLines.join("\n") + "\n", "utf8")

      // Re-run public rebuild
      await rebuildIndex(db, { path: sessionPath, skipCodex: true })

      // Prior good data remains completely preserved in SQLite via transaction savepoint rollback!
      const preservedSess = getSession(db, "session-preserve")
      expect(preservedSess).toBeDefined()
      expect(preservedSess?.message_count).toBe(2)

      const searchRes = ftsSearchWithSnippet(db, "Original preserved query")
      expect(searchRes.results).toHaveLength(1)

      // Status and failure fields are visible
      const statusDetails = getSessionStatus(db, "session-preserve")
      expect(statusDetails?.status).toBe("stale-unreadable")
      expect(statusDetails?.failureReason).toContain("Malformed JSON in Claude transcript")

      // Persisted failures in status module returns the failed session
      const failed = getPersistedFailedSessions(db)
      expect(failed.some((f) => f.id === "session-preserve" && f.status === "stale-unreadable")).toBe(true)

      // Recovery: write valid replacement transcript with 3 messages
      const recoveryLines = [
        JSON.stringify({ type: "user", message: { content: "Recovered query 1" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Recovered response 1" }] } }),
        JSON.stringify({ type: "user", message: { content: "Recovered query 2" } }),
      ]
      writeFileSync(sessionPath, recoveryLines.join("\n") + "\n", "utf8")

      await rebuildIndex(db, { path: sessionPath, skipCodex: true })
      const recoveredSess = getSessionStatus(db, "session-preserve")
      expect(recoveredSess?.status).toBe("complete")
      expect(recoveredSess?.failureReason).toBeNull()
      expect(recoveredSess?.messageCount).toBe(3)

      const failedAfter = getPersistedFailedSessions(db)
      expect(failedAfter.some((f) => f.id === "session-preserve")).toBe(false)
    })

    test("public rebuild salvages a brand new malformed Claude session with a reason-coded finding and recovers cleanly", async () => {
      const claudeDir = join(tempDir, "claude-new-fail")
      mkdirSync(claudeDir, { recursive: true })
      const sessionPath = join(claudeDir, "session-new-fail.jsonl")

      // Brand new session: valid first user record followed by malformed second line
      const corruptLines = [
        JSON.stringify({ type: "user", message: { content: "Brand new user prompt" } }),
        "NOT_VALID_JSON_AT_ALL\n\n{{{corrupt",
      ]
      writeFileSync(sessionPath, corruptLines.join("\n") + "\n", "utf8")

      // Public rebuild on this brand-new path
      await rebuildIndex(db, { path: sessionPath, skipCodex: true })

      // A brand-new source keeps its valid record and carries the reason-coded finding in existing storage (33868)
      const statusDetails = getSessionStatus(db, "session-new-fail")
      expect(statusDetails).toBeDefined()
      expect(statusDetails?.status).toBe("complete")
      expect(statusDetails?.messageCount).toBe(1)
      expect(statusDetails?.failureReason).toContain("Malformed JSON in Claude transcript")
      expect(typeof statusDetails?.failureTime).toBe("number")

      // Appears in persisted failed sessions
      const failed = getPersistedFailedSessions(db)
      expect(failed.some((f) => f.id === "session-new-fail" && f.failure_reason !== null)).toBe(true)

      // Recovery: repair the file with 2 valid records
      const recoveryLines = [
        JSON.stringify({ type: "user", message: { content: "Recovered brand new query" } }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Recovered brand new response" }] },
        }),
      ]
      writeFileSync(sessionPath, recoveryLines.join("\n") + "\n", "utf8")

      await rebuildIndex(db, { path: sessionPath, skipCodex: true })

      const recoveredSess = getSessionStatus(db, "session-new-fail")
      expect(recoveredSess?.status).toBe("complete")
      expect(recoveredSess?.failureReason).toBeNull()
      expect(recoveredSess?.failureTime).toBeNull()
      expect(recoveredSess?.messageCount).toBe(2)

      const failedAfter = getPersistedFailedSessions(db)
      expect(failedAfter.some((f) => f.id === "session-new-fail")).toBe(false)
    })

    test("public rebuild preserves prior good Claude session on unreadable source at public entry", async () => {
      const claudeDir = join(tempDir, "claude-async-fail")
      mkdirSync(claudeDir, { recursive: true })
      const sessionPath = join(claudeDir, "session-async-fail.jsonl")

      const lines = [
        JSON.stringify({ type: "user", message: { content: "Async read fail query" } }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Async read fail response" }] },
        }),
      ]
      writeFileSync(sessionPath, lines.join("\n") + "\n", "utf8")

      await rebuildIndex(db, { path: sessionPath, skipCodex: true })
      const initialSess = getSession(db, "session-async-fail")
      expect(initialSess?.message_count).toBe(2)

      // Make file unreadable
      chmodSync(sessionPath, 0o000)
      try {
        await rebuildIndex(db, { path: sessionPath, skipCodex: true })
      } finally {
        chmodSync(sessionPath, 0o644)
      }

      // Prior good data remains preserved
      const preservedSess = getSession(db, "session-async-fail")
      expect(preservedSess).toBeDefined()
      expect(preservedSess?.message_count).toBe(2)
      expect(preservedSess?.status).toBe("stale-unreadable")
    })

    test("public rebuild preserves prior Codex rows when shrink is rejected without force", async () => {
      const codexHome = join(tempDir, "codex-shrink-home")
      const sessionDir = join(codexHome, ".codex/sessions/2026/09/21")
      mkdirSync(sessionDir, { recursive: true })
      const rolloutPath = join(sessionDir, "rollout-2026-09-21T12-00-00-019fce85-test-shrink.jsonl")

      // Version 1: 3 rows
      const v1Lines = [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "019fce85-test-shrink", cwd: "/home/work", timestamp: "2026-09-21T12:00:00.000Z" },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Shrink test message 1" } }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "text", text: "Shrink test message 2" }] },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Shrink test message 3" } }),
      ]
      writeFileSync(rolloutPath, v1Lines.join("\n") + "\n", "utf8")

      const fixtureAg = makeFixtureProducer(codexHome)

      // Initial rebuild via full public rebuild branch
      await rebuildIndex(db, { full: true, agBin: fixtureAg })
      const initialSess = getSession(db, "codex:019fce85-test-shrink")
      expect(initialSess?.message_count).toBe(3)
      expect(initialSess?.status).toBe("complete")

      // Version 2: truncated to 1 row (shrink)
      const v2Lines = [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "019fce85-test-shrink", cwd: "/home/work", timestamp: "2026-09-21T12:00:00.000Z" },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Shrink test message 1" } }),
      ]
      writeFileSync(rolloutPath, v2Lines.join("\n") + "\n", "utf8")
      const later = new Date(Date.now() + 5000)
      utimesSync(rolloutPath, later, later)

      // Full public rebuild without force (exercises full unreferenced pruning branch)
      await rebuildIndex(db, { full: true, agBin: fixtureAg })

      // Prior rows are PRESERVED, not pruned or deleted!
      const shrunkSess = getSession(db, "codex:019fce85-test-shrink")
      expect(shrunkSess?.status).toBe("shrunk")
      expect(shrunkSess?.message_count).toBe(3) // Prior 3 rows retained!

      // Per-session status query shows shrink details
      const statusDetails = getSessionStatus(db, "codex:019fce85-test-shrink")
      expect(statusDetails?.status).toBe("shrunk")
      expect(statusDetails?.failureReason).toContain("shrunk")
      expect(statusDetails?.shrinkOldCount).toBe(3)
      expect(statusDetails?.shrinkNewCount).toBe(1)

      // Persisted failures in status module returns shrink details
      const failed = getPersistedFailedSessions(db)
      const failedEntry = failed.find((f) => f.id === "codex:019fce85-test-shrink")
      expect(failedEntry).toBeDefined()
      expect(failedEntry?.shrink_old_count).toBe(3)
      expect(failedEntry?.shrink_new_count).toBe(1)

      // Now re-run with force: should recover and update status to complete, clearing failure fields
      await rebuildIndex(db, { path: rolloutPath, agBin: fixtureAg, force: true })
      const forcedSess = getSessionStatus(db, "codex:019fce85-test-shrink")
      expect(forcedSess?.status).toBe("complete")
      expect(forcedSess?.messageCount).toBe(1)
      expect(forcedSess?.failureReason).toBeNull()
      expect(forcedSess?.shrinkOldCount).toBeNull()

      const failedAfter = getPersistedFailedSessions(db)
      expect(failedAfter.find((f) => f.id === "codex:019fce85-test-shrink")).toBeUndefined()
    })

    test("shrunk session records current size and mtime, skips on incremental without re-exporting, and cmdIndex exits 0", async () => {
      const origExitCode = process.exitCode
      const origAgBin = process.env.AG_BIN
      const origDbPath = process.env.RECALL_DB_PATH
      try {
        process.exitCode = undefined
        const isolatedDbPath = join(tempDir, "isolated-shrink-exit0-test.db")
        const isolatedDb = privateIndex(isolatedDbPath)
        initSchema(isolatedDb)
        isolatedDb.close()
        process.env.RECALL_DB_PATH = isolatedDbPath

        const codexHome = join(tempDir, "codex-shrink-exit0-home")
        const sessionDir = join(codexHome, ".codex/sessions/2026/09/21")
        mkdirSync(sessionDir, { recursive: true })
        const rolloutPath = join(sessionDir, "rollout-2026-09-21T12-00-00-019fce85-test-shrink-exit0.jsonl")

        // Version 1: 3 rows
        const v1Lines = [
          JSON.stringify({
            type: "session_meta",
            payload: { id: "019fce85-test-shrink-exit0", cwd: "/home/work", timestamp: "2026-09-21T12:00:00.000Z" },
          }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Shrink test message 1" } }),
          JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "assistant", content: [{ type: "text", text: "Shrink test message 2" }] },
          }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Shrink test message 3" } }),
        ]
        writeFileSync(rolloutPath, v1Lines.join("\n") + "\n", "utf8")

        const fixtureAg = makeFixtureProducer(codexHome)
        process.env.AG_BIN = fixtureAg

        // Initial run via cmdIndex: exitCode should be 0
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
        await cmdIndex({ path: rolloutPath })
        expect(process.exitCode).toBe(0)

        // Version 2: truncated to 1 row (shrink)
        const v2Lines = [
          JSON.stringify({
            type: "session_meta",
            payload: { id: "019fce85-test-shrink-exit0", cwd: "/home/work", timestamp: "2026-09-21T12:00:00.000Z" },
          }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Shrink test message 1" } }),
        ]
        writeFileSync(rolloutPath, v2Lines.join("\n") + "\n", "utf8")
        const later = new Date(Date.now() + 5000)
        utimesSync(rolloutPath, later, later)

        // Second run via cmdIndex: shrink is detected, reported, and process.exitCode must be 0 (clean with skips reported)
        process.exitCode = undefined
        await cmdIndex({ path: rolloutPath })
        expect(process.exitCode).toBe(0)

        // Stored session has status 'shrunk', 3 prior rows preserved, and size_bytes and mtime_ms updated to v2
        const checkDb = new Database(isolatedDbPath)
        const stored = getSession(checkDb, "codex:019fce85-test-shrink-exit0")
        expect(stored?.status).toBe("shrunk")
        expect(stored?.message_count).toBe(3)
        const stat = statSync(rolloutPath)
        expect(stored?.size_bytes).toBe(stat.size)
        expect(stored?.mtime_ms).toBe(Math.floor(stat.mtimeMs))
        checkDb.close()

        // Third run (incremental): should recognize unchanged stored copy with status 'shrunk' and skip re-exporting
        process.exitCode = undefined
        await cmdIndex({ path: rolloutPath, incremental: true })
        expect(process.exitCode).toBe(0)

        logSpy.mockRestore()
      } finally {
        process.exitCode = origExitCode
        if (origAgBin !== undefined) {
          process.env.AG_BIN = origAgBin
        } else {
          delete process.env.AG_BIN
        }
        if (origDbPath !== undefined) {
          process.env.RECALL_DB_PATH = origDbPath
        } else {
          delete process.env.RECALL_DB_PATH
        }
      }
    })
  })

  describe("Chief Review 2150: Corrections 4 & 5 - Failure Contract, Committed IDs, and UTF-8 Chunk Splitting", () => {
    test.each([
      { kind: "exit", code: 7, signal: "none", terminate: "process.exit(7)" },
      { kind: "signal", code: null, signal: "SIGTERM", terminate: 'process.kill(process.pid, "SIGTERM")' },
    ])(
      "interrupted export reports committed session IDs and child diagnostics ($kind)",
      async ({ code, signal, terminate }) => {
        const mockInterruptedAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "sess-1",
    sessionKey: "codex:sess-1",
    canonicalPath: "/path/sess-1.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "/path/sess-1.jsonl", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:sess-1" }]
  }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "sess-2-interrupted",
    sessionKey: "codex:sess-2-interrupted",
    canonicalPath: "/path/sess-2.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "/path/sess-2.jsonl", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:sess-2-interrupted" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 2, sessions: 2, canonical: 2, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  // Session 1: succeeds
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "sess-1",
    sessionKey: "codex:sess-1",
    path: "/path/sess-1.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical"
  }))
  console.log(JSON.stringify({ kind: "row", sessionKey: "codex:sess-1", line: 1, role: "user", text: "msg 1" }))
  console.log(JSON.stringify({ kind: "end", sessionKey: "codex:sess-1", status: "complete" }))
  // Session 2: abruptly cut mid-transaction
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "sess-2-interrupted",
    sessionKey: "codex:sess-2-interrupted",
    path: "/path/sess-2.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical"
  }))
  console.log(JSON.stringify({ kind: "row", sessionKey: "codex:sess-2-interrupted", line: 1, role: "user", text: "msg 2" }))
  // Child process exits abruptly without closing end record
  process.stderr.write("fixture exporter stopped before end\\n")
  ${terminate}
}
`)

        await expect(indexCodexTranscripts(db, { agBin: mockInterruptedAg })).rejects.toThrow(
          new RegExp(
            `sess-2-interrupted.*committed 1 sessions \\[codex:sess-1\\].*exit code ${code}.*signal ${signal}.*fixture exporter stopped before end`,
          ),
        )
        expect(
          db
            .query("SELECT id FROM sessions WHERE id IN ('codex:sess-1', 'codex:sess-2-interrupted') ORDER BY id")
            .all(),
        ).toEqual([{ id: "codex:sess-1" }])
      },
    )

    test("nonzero producer failure includes failed path, wire reason, and timestamp", async () => {
      const mockListError = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({ kind: "unreadable", path: "/var/unreadable-path.jsonl", reason: "permission-denied-eacces" }))
  console.error("Fatal error listing transcripts")
  process.exit(1)
}
`)

      await expect(indexCodexTranscripts(db, { agBin: mockListError })).rejects.toThrow(
        /unreadable:permission-denied-eacces.*\/var\/unreadable-path\.jsonl/,
      )
    })

    test("handles multi-byte UTF-8 split across chunk boundaries without Unicode corruption", async () => {
      const mockSplitAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "utf8-split-sess",
    sessionKey: "codex:utf8-split-sess",
    canonicalPath: "/path/utf8-split.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "/path/utf8-split.jsonl", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:utf8-split-sess" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  process.stdout.write(JSON.stringify({ kind: "schema", version: 1 }) + "\\n")
  process.stdout.write(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "utf8-split-sess",
    sessionKey: "codex:utf8-split-sess",
    path: "/path/utf8-split.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical"
  }) + "\\n")
  
  const fullLine = JSON.stringify({
    kind: "row",
    sessionKey: "codex:utf8-split-sess",
    line: 1,
    role: "user",
    text: "Prefix " + "\\u{1F31F}" + " and " + "\\u2028" + " Suffix"
  }) + "\\n"

  const buf = Buffer.from(fullLine, "utf8")
  const splitPoint = buf.indexOf(Buffer.from("\\u{1F31F}", "utf8")) + 2
  process.stdout.write(buf.subarray(0, splitPoint))
  setTimeout(() => {
    process.stdout.write(buf.subarray(splitPoint))
    process.stdout.write(JSON.stringify({ kind: "end", sessionKey: "codex:utf8-split-sess", status: "complete" }) + "\\n")
    process.stdout.write(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }) + "\\n")
  }, 20)
}
`)

      const res = await indexCodexTranscripts(db, { agBin: mockSplitAg })
      expect(res.sessions).toBe(1)
      expect(res.rows).toBe(1)

      const searchRes = ftsSearchWithSnippet(db, "Prefix")
      expect(searchRes.results).toHaveLength(1)
      const text = searchRes.results[0]?.content
      expect(text).toContain("\u{1F31F}")
      expect(text).not.toContain("\uFFFD")
    })

    test("list failures are captured into result failures with wire reasons", async () => {
      const mockListFail = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({ kind: "unreadable", path: "/path/unreadable.jsonl", reason: "permission-denied" }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 0, canonical: 0, ambiguous: 0, stale: 0, invalid: 0 }))
}
`)
      const res = await indexCodexTranscripts(db, { agBin: mockListFail })
      expect(res.failures).toHaveLength(1)
      expect(res.failures[0]?.kind).toBe("unreadable")
      expect(res.failures[0]?.reason).toBe("permission-denied")
      expect(res.reasonCounts["permission-denied"]).toBe(1)
    })

    test("handles NDJSON records containing unicode line separators (U+2028) without premature line splitting", async () => {
      const mockAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "session-with-line-sep",
    sessionKey: "codex:session-with-line-sep",
    canonicalPath: "/path/session-with-line-sep.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "/path/session-with-line-sep.jsonl", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:session-with-line-sep" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "session-with-line-sep",
    sessionKey: "codex:session-with-line-sep",
    path: "/path/session-with-line-sep.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical"
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:session-with-line-sep",
    line: 1,
    role: "user",
    text: "first part\\u2028second part"
  }))
  console.log(JSON.stringify({ kind: "end", sessionKey: "codex:session-with-line-sep", status: "complete" }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
}
`)
      const res = await indexCodexTranscripts(db, { agBin: mockAg })
      expect(res.sessions).toBe(1)
      expect(res.rows).toBe(1)
      const sess = getSession(db, "codex:session-with-line-sep")
      expect(sess?.message_count).toBe(1)
    })
  })

  describe("Chief Review 2246: Correction 2 - Absolute, Tilde, and Relative .recall-ignore Matching", () => {
    test("isRecallIgnored matches absolute, tilde, and projects-relative patterns from .recall-ignore", () => {
      const claudeHome = process.env.CLAUDE_DIR!
      const projectsDir = join(claudeHome, "projects")
      const ignoreFile = join(claudeHome, ".recall-ignore")

      const absPatternFile = "/opt/forensic/quarantine.jsonl"
      const tildePatternFile = join(homedir(), "special-quarantine.jsonl")
      const relSessionFile = join(projectsDir, "my-project", "quarantine-me.jsonl")
      const normalSessionFile = join(projectsDir, "my-project", "normal-session.jsonl")

      writeFileSync(
        ignoreFile,
        [
          "# Comment line",
          "",
          "/opt/forensic/quarantine.jsonl",
          "~/special-quarantine.jsonl",
          "my-project/quarantine-me.jsonl",
        ].join("\n") + "\n",
        "utf8",
      )

      // Absolute path match
      expect(isRecallIgnored(absPatternFile)).toBe(true)
      // Tilde expanded path match
      expect(isRecallIgnored(tildePatternFile)).toBe(true)
      // Relative path match against current projects dir
      expect(isRecallIgnored(relSessionFile)).toBe(true)
      // Normal session is not ignored
      expect(isRecallIgnored(normalSessionFile)).toBe(false)
    })
  })

  describe("Request c1effe68: Exit Code Semantics & Ledgered Skips (Exit 5 vs Exit 1)", () => {
    test("export exiting 1 with doneRecord and ledgered skips resolves and commits valid sessions", async () => {
      const mockSkipsAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "valid-sess-1",
    sessionKey: "codex:valid-sess-1",
    canonicalPath: "/path/valid.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "/path/valid.jsonl", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:valid-sess-1" }]
  }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "broken-sess-2",
    sessionKey: "codex:broken-sess-2",
    canonicalPath: "/path/broken.jsonl",
    sizeBytes: 50,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "/path/broken.jsonl", sizeBytes: 50, mtimeMs: 1000, decision: "canonical", key: "codex:broken-sess-2" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 2, sessions: 2, canonical: 2, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "valid-sess-1",
    sessionKey: "codex:valid-sess-1",
    path: "/path/valid.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical"
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:valid-sess-1",
    line: 1,
    role: "user",
    text: "hello from valid session"
  }))
  console.log(JSON.stringify({ kind: "end", sessionKey: "codex:valid-sess-1", status: "complete", nativeId: "valid-sess-1" }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "broken-sess-2",
    sessionKey: "codex:broken-sess-2",
    path: "/path/broken.jsonl",
    sizeBytes: 50,
    mtimeMs: 1000,
    status: "canonical"
  }))
  console.log(JSON.stringify({
    kind: "unreadable",
    path: "/path/broken.jsonl",
    nativeId: "broken-sess-2",
    reason: "bad-header"
  }))
  console.log(JSON.stringify({ kind: "end", sessionKey: "codex:broken-sess-2", status: "bad-header", nativeId: "broken-sess-2" }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 2, sessions: 2, canonical: 1, ambiguous: 0, stale: 0, invalid: 0, unreadable: 1, errors: 0 }))
  // Real ag transcript export exits with 1 when unreadable/bad-header/errors > 0
  process.exit(1)
}
`)

      const res = await indexCodexTranscripts(db, { agBin: mockSkipsAg })
      expect(res.sessions).toBe(1)
      expect(res.rows).toBe(1)
      expect(res.failures).toHaveLength(2)
      expect(res.failures[0]?.reason).toBe("bad-header")
      const validSess = getSession(db, "codex:valid-sess-1")
      expect(validSess?.message_count).toBe(1)
    })

    test("export exiting 1 without doneRecord rejects loud with exit code in error", async () => {
      const mockCrashAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "sess-crash",
    sessionKey: "codex:sess-crash",
    canonicalPath: "/path/crash.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "/path/crash.jsonl", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:sess-crash" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.error("FATAL: segmentation fault or unexpected exit")
  process.exit(1)
}
`)

      await expect(indexCodexTranscripts(db, { agBin: mockCrashAg })).rejects.toThrow(
        /ag transcript export exited with code 1.*FATAL: segmentation fault/,
      )
    })

    test("export exiting with usage error (code 2) rejects loud even if doneRecord was emitted", async () => {
      const mockUsageErrorAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "sess-usage",
    sessionKey: "codex:sess-usage",
    canonicalPath: "/path/usage.jsonl",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "/path/usage.jsonl", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:sess-usage" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
  console.error("usage error: bad flags")
  process.exit(2)
}
`)

      await expect(indexCodexTranscripts(db, { agBin: mockUsageErrorAg })).rejects.toThrow(
        /ag transcript export exited with code 2.*usage error/,
      )
    })

    test("cmdIndex exits 0 when the batch commits with ledgered skips", async () => {
      const origExitCode = process.exitCode
      const origAgBin = process.env.AG_BIN
      try {
        process.exitCode = undefined
        const isolatedDbPath = join(tempDir, "isolated-test.db")
        const isolatedDb = privateIndex(isolatedDbPath)
        initSchema(isolatedDb)
        isolatedDb.close()
        process.env.RECALL_DB_PATH = isolatedDbPath

        const skipFile = join(tempDir, "skip.jsonl")
        writeFileSync(skipFile, "")

        const mockSkipsAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "skip-test-sess",
    sessionKey: "codex:skip-test-sess",
    canonicalPath: "${skipFile}",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "${skipFile}", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:skip-test-sess" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "skip-test-sess",
    sessionKey: "codex:skip-test-sess",
    path: "${skipFile}",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical"
  }))
  console.log(JSON.stringify({
    kind: "unreadable",
    path: "${skipFile}",
    nativeId: "skip-test-sess",
    reason: "permission-denied"
  }))
  console.log(JSON.stringify({ kind: "end", sessionKey: "codex:skip-test-sess", status: "unreadable", nativeId: "skip-test-sess" }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 0, ambiguous: 0, stale: 0, invalid: 0, unreadable: 1, errors: 0 }))
  process.exit(1)
}
`)
        process.env.AG_BIN = mockSkipsAg

        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
        await cmdIndex({ path: skipFile })
        expect(process.exitCode).toBe(0)
        logSpy.mockRestore()
      } finally {
        process.exitCode = origExitCode
        if (origAgBin !== undefined) {
          process.env.AG_BIN = origAgBin
        } else {
          delete process.env.AG_BIN
        }
        delete process.env.RECALL_DB_PATH
      }
    })

    test("cmdIndex does not set process.exitCode = 5 when failures are only named skips (e.g. shrunk)", async () => {
      const origExitCode = process.exitCode
      const origAgBin = process.env.AG_BIN
      try {
        process.exitCode = undefined
        const isolatedDbPath = join(tempDir, "isolated-skipped-test.db")
        const isolatedDb = privateIndex(isolatedDbPath)
        initSchema(isolatedDb)
        isolatedDb.close()
        process.env.RECALL_DB_PATH = isolatedDbPath

        const skipFile = join(tempDir, "shrunk.jsonl")
        writeFileSync(skipFile, "")

        const mockSkipsAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "shrunk-test-sess",
    sessionKey: "codex:shrunk-test-sess",
    canonicalPath: "${skipFile}",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "${skipFile}", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:shrunk-test-sess" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "shrunk-test-sess",
    sessionKey: "codex:shrunk-test-sess",
    path: "${skipFile}",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical"
  }))
  console.log(JSON.stringify({
    kind: "skipped",
    path: "${skipFile}",
    nativeId: "shrunk-test-sess",
    reason: "shrunk: prior count 1341 > new count 0"
  }))
  console.log(JSON.stringify({ kind: "end", sessionKey: "codex:shrunk-test-sess", status: "complete", nativeId: "shrunk-test-sess" }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 0, ambiguous: 0, stale: 0, invalid: 0, unreadable: 0, errors: 0 }))
}
`)
        process.env.AG_BIN = mockSkipsAg

        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
        await cmdIndex({ path: skipFile })
        expect(process.exitCode).toBe(0)
        logSpy.mockRestore()
      } finally {
        process.exitCode = origExitCode
        if (origAgBin !== undefined) {
          process.env.AG_BIN = origAgBin
        } else {
          delete process.env.AG_BIN
        }
        delete process.env.RECALL_DB_PATH
      }
    })

    test("cmdIndex does not set process.exitCode = 5 when batch is clean without skips", async () => {
      const origExitCode = process.exitCode
      const origAgBin = process.env.AG_BIN
      try {
        process.exitCode = undefined
        const isolatedDbPath = join(tempDir, "isolated-clean-test.db")
        const isolatedDb = privateIndex(isolatedDbPath)
        initSchema(isolatedDb)
        isolatedDb.close()
        process.env.RECALL_DB_PATH = isolatedDbPath

        const cleanFile = join(tempDir, "clean.jsonl")
        writeFileSync(cleanFile, "")

        const mockCleanAg = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "clean-sess",
    sessionKey: "codex:clean-sess",
    canonicalPath: "${cleanFile}",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical",
    copies: [{ path: "${cleanFile}", sizeBytes: 100, mtimeMs: 1000, decision: "canonical", key: "codex:clean-sess" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "clean-sess",
    sessionKey: "codex:clean-sess",
    path: "${cleanFile}",
    sizeBytes: 100,
    mtimeMs: 1000,
    status: "canonical"
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:clean-sess",
    line: 1,
    role: "user",
    text: "clean message"
  }))
  console.log(JSON.stringify({ kind: "end", sessionKey: "codex:clean-sess", status: "complete", nativeId: "clean-sess" }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0, unreadable: 0, errors: 0 }))
  process.exit(0)
}
`)
        process.env.AG_BIN = mockCleanAg

        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
        await cmdIndex({ path: cleanFile })
        expect(process.exitCode).toBe(0)
        logSpy.mockRestore()
      } finally {
        process.exitCode = origExitCode
        if (origAgBin !== undefined) {
          process.env.AG_BIN = origAgBin
        } else {
          delete process.env.AG_BIN
        }
        delete process.env.RECALL_DB_PATH
      }
    })

    test("incremental index exits 0 on every committed batch, first-encounter or new bad files alike", async () => {
      const origExitCode = process.exitCode
      const origAgBin = process.env.AG_BIN
      try {
        closeDb()
        process.exitCode = undefined
        const isolatedDbPath = join(tempDir, "isolated-bad-skip-test.db")
        const isolatedDb = privateIndex(isolatedDbPath)
        initSchema(isolatedDb)
        isolatedDb.close()
        process.env.RECALL_DB_PATH = isolatedDbPath

        const bad1File = join(tempDir, "bad1.jsonl")
        writeFileSync(bad1File, "")
        const bad2File = join(tempDir, "bad2.jsonl")
        const now = Date.now()

        const scriptPath = join(tempDir, "mock-incremental-bad-ag.ts")
        writeFileSync(
          scriptPath,
          `#!/usr/bin/env bun
import * as fs from "node:fs"
const args = process.argv.slice(2)

if (args.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "bad-sess-1",
    sessionKey: "codex:bad-sess-1",
    canonicalPath: "${bad1File}",
    sizeBytes: 100,
    mtimeMs: ${now - 10000},
    status: "canonical",
    copies: [{ path: "${bad1File}", sizeBytes: 100, mtimeMs: ${now - 10000}, decision: "canonical", key: "codex:bad-sess-1" }]
  }))
  if (fs.existsSync("${bad2File}")) {
    console.log(JSON.stringify({
      kind: "session",
      provider: "codex",
      nativeId: "bad-sess-2",
      sessionKey: "codex:bad-sess-2",
      canonicalPath: "${bad2File}",
      sizeBytes: 200,
      mtimeMs: ${now - 5000},
      status: "canonical",
      copies: [{ path: "${bad2File}", sizeBytes: 200, mtimeMs: ${now - 5000}, decision: "canonical", key: "codex:bad-sess-2" }]
    }))
  }
  console.log(JSON.stringify({ kind: "done", homes: 1, files: fs.existsSync("${bad2File}") ? 2 : 1, sessions: fs.existsSync("${bad2File}") ? 2 : 1, canonical: fs.existsSync("${bad2File}") ? 2 : 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (args.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  const hasBad1 = args.includes("${bad1File}") || !args.includes("--path")
  const hasBad2 = args.includes("${bad2File}")

  if (hasBad1) {
    console.log(JSON.stringify({
      kind: "session",
      provider: "codex",
      nativeId: "bad-sess-1",
      sessionKey: "codex:bad-sess-1",
      path: "${bad1File}",
      sizeBytes: 100,
      mtimeMs: ${now - 10000},
      status: "canonical"
    }))
    console.log(JSON.stringify({
      kind: "unreadable",
      path: "${bad1File}",
      nativeId: "bad-sess-1",
      reason: "bad-header"
    }))
    console.log(JSON.stringify({ kind: "end", sessionKey: "codex:bad-sess-1", status: "bad-header", nativeId: "bad-sess-1" }))
  }

  if (hasBad2) {
    console.log(JSON.stringify({
      kind: "session",
      provider: "codex",
      nativeId: "bad-sess-2",
      sessionKey: "codex:bad-sess-2",
      path: "${bad2File}",
      sizeBytes: 200,
      mtimeMs: ${now - 5000},
      status: "canonical"
    }))
    console.log(JSON.stringify({
      kind: "unreadable",
      path: "${bad2File}",
      nativeId: "bad-sess-2",
      reason: "corrupt-file"
    }))
    console.log(JSON.stringify({ kind: "end", sessionKey: "codex:bad-sess-2", status: "bad-header", nativeId: "bad-sess-2" }))
  }

  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 0, ambiguous: 0, stale: 0, invalid: 0, unreadable: (hasBad1 ? 1 : 0) + (hasBad2 ? 1 : 0), errors: 0 }))
  process.exit(1)
}
`,
        )
        chmodSync(scriptPath, 0o755)
        process.env.AG_BIN = scriptPath

        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})

        // Run 1: bad1 encountered for the first time -> committed, so exits 0
        await cmdIndex({ incremental: true })
        expect(process.exitCode).toBe(0)

        // Run 2: incremental pass with no file changes -> bad1 skipped -> exits 0
        process.exitCode = undefined
        await cmdIndex({ incremental: true })
        expect(process.exitCode).toBe(0)

        // Run 3: new bad file introduced -> bad2 encountered -> committed, so exits 0
        writeFileSync(bad2File, "")
        process.exitCode = undefined
        await cmdIndex({ incremental: true })
        expect(process.exitCode).toBe(0)

        logSpy.mockRestore()
      } finally {
        closeDb()
        process.exitCode = origExitCode
        if (origAgBin !== undefined) {
          process.env.AG_BIN = origAgBin
        } else {
          delete process.env.AG_BIN
        }
        delete process.env.RECALL_DB_PATH
      }
    })
  })

  describe("a conversation Ag shortened since the last reading", () => {
    const nativeId = "01b7c2d4-5e6f-7a8b-9c0d-1e2f3a4b5c6d"
    const live = `rollout-2026-12-22T12-00-00-${nativeId}.jsonl`
    const began = Date.now() - 3_600_000
    const line = (second: number, type: string, payload: object) => ({
      timestamp: new Date(began + second * 1_000).toISOString(),
      type,
      payload,
    })
    const head = line(0, "session_meta", { id: nativeId, cwd: "/fixture", timestamp: new Date(began).toISOString() })
    const turn = line(0, "turn_context", { cwd: "/fixture" })
    const cut = (second: number) => line(second, "compacted", { message: "", replacement_history: [] })
    const said = (second: number, message = `said ${second}`) =>
      line(second, "event_msg", { type: "user_message", message })
    const output = (second: number) =>
      line(second, "response_item", { type: "message", role: "tool_result", content: `output ${second}` })
    const longAgo = Date.now() - WHOLE_FOR_MS - 3_600_000

    function conversation() {
      const home = join(tempDir, "shortened")
      const dir = join(home, ".codex/sessions/2026/12/22")
      mkdirSync(dir, { recursive: true })
      const agBin = makeFixtureProducer(home)
      let written = began
      return {
        agBin,
        from: (time: number) => (written = time),
        write: (name: string, ...lines: object[]) => {
          writeFileSync(join(dir, name), lines.map((one) => JSON.stringify(one)).join("\n") + "\n")
          written += 60_000
          utimesSync(join(dir, name), new Date(written), new Date(written))
          return join(dir, name)
        },
        filesRead: async (how: { incremental: true } | { full: true } = { incremental: true }) =>
          (await rebuildIndex(db, { ...how, agBin })).codexSessions,
        stored: () =>
          (
            db
              .prepare("SELECT content FROM messages WHERE session_id = ? ORDER BY timestamp, id")
              .all(`codex:${nativeId}`) as { content: string }[]
          ).map(({ content }) => content),
        rows: () =>
          db.prepare("SELECT id, content FROM messages WHERE session_id = ? ORDER BY id").all(`codex:${nativeId}`) as {
            id: number
            content: string
          }[],
        livePath: join(dir, live),
      }
    }

    test("one that only grew keeps its rows, and one more is written", async () => {
      const { write, filesRead, rows } = conversation()
      write(live, head, turn, said(1), said(1), output(2))
      await filesRead()
      const before = rows()
      const other = insertMessage(db, null, "another", "user", "so no row number is used twice", null, null, began)
      write(live, head, turn, said(1), said(1), output(2), said(3))
      expect(await filesRead()).toBe(1)
      expect(rows()).toEqual([...before, { id: other + 1, content: "said 3" }])
      expect(getSession(db, `codex:${nativeId}`)).toMatchObject({ message_count: 4, tail_fingerprint: null })
    })

    test("a turn taken back leaves the index, and what follows it is stored once, in the file's order", async () => {
      const { write, filesRead, rows } = conversation()
      write(live, head, turn, said(1), said(2, "taken back"), output(3), said(4))
      await filesRead()
      const [first] = rows()
      write(live, head, turn, said(1), said(2, "said instead"), output(3), said(4), said(5))
      await filesRead()
      expect(rows().map(({ content }) => content)).toEqual(["said 1", "said instead", "output 3", "said 4", "said 5"])
      expect(rows()[0]).toEqual(first)
      expect(getSession(db, `codex:${nativeId}`)?.message_count).toBe(5)
    })

    test("a file that is shorter and differs in the middle is refused, and every row is still there", async () => {
      const { write, filesRead, rows } = conversation()
      write(live, head, turn, said(1), said(2), output(3), said(4))
      await filesRead()
      const before = rows()
      write(live, head, turn, said(1), said(2, "said instead"), said(4))
      await filesRead()
      expect(getSession(db, `codex:${nativeId}`)?.status).toBe("shrunk")
      expect(rows()).toEqual(before)
    })

    test("a line that disappears with nothing in its place moves the lines behind it", async () => {
      const { write, filesRead } = conversation()
      const lines = () =>
        db.prepare("SELECT content, line FROM messages WHERE session_id = ? ORDER BY id").all(`codex:${nativeId}`)
      write(live, head, turn, said(1), output(2), said(3))
      await filesRead()
      const [first] = lines()
      write(live, head, turn, said(1), said(3), said(4))
      await filesRead()
      const { line: at } = first as { line: number }
      expect(lines()).toEqual([first, { content: "said 3", line: at + 1 }, { content: "said 4", line: at + 2 }])
    })

    test("a key stored before its masking rule is hidden when the conversation goes on, whole or shortened", async () => {
      const { write, filesRead, rows } = conversation()
      const key = ["sk-ant", "api03", "x9Kq".repeat(12)].join("-")
      const withKey = said(1, `the key is ${key} for now`)
      const oldRule = () =>
        db.run("UPDATE messages SET content = ?, file_paths = ? WHERE id = ?", [
          `the key is ${key} for now`,
          JSON.stringify([`/fixture/${key}`]),
          rows()[0]!.id,
        ])
      write(live, head, turn, withKey, said(2))
      await filesRead()
      const { id } = rows()[0]!
      for (const [file, count] of [
        [[head, turn, withKey, said(2), said(3)], 3],
        [[head, cut(2), said(3), said(4)], 4],
      ] as const) {
        oldRule()
        write(live, ...file)
        await filesRead()
        expect(rows()).toHaveLength(count)
        expect(rows()[0]).toEqual({ id, content: expect.stringContaining("«REDACTED:") })
        expect(JSON.stringify(db.query("SELECT * FROM messages").all())).not.toContain(key)
      }
    })

    test("the lines around a hit are its conversation's own, however many others were stored in between", async () => {
      const { write, filesRead, rows } = conversation()
      write(live, head, turn, said(1), said(2))
      await filesRead()
      for (let n = 0; n < 20; n++) insertMessage(db, null, "another", "user", `other ${n}`, null, null, began)
      write(live, head, turn, said(1), said(2), said(3), said(4))
      await filesRead()
      const around = (at: number) =>
        getSessionContext(db, `codex:${nativeId}`, rows()[at]!.id, 1).map(({ content }) => content)
      expect(around(1)).toEqual(["said 1", "said 2", "said 3"])
      expect(around(2)).toEqual(["said 2", "said 3", "said 4"])
    })

    test("what was said in between is read from the whole copies laid aside, once and in order", async () => {
      const { agBin, write, filesRead, stored, livePath } = conversation()
      write(live, head, turn, said(1), said(2))
      expect(await filesRead()).toBe(1)
      write(`archive-${live}`, head, turn, said(1), said(2), said(3), said(4))
      write(`archive-2-${live}`, head, cut(4), said(4), said(5), said(6))
      write(live, head, cut(6), said(6), said(7))
      const stopped = new AbortController()
      const { signal } = stopped
      const onProgress = () => stopped.abort()
      await expect(indexCodexTranscripts(db, { incremental: true, agBin, signal, onProgress })).rejects.toThrow()
      expect(await filesRead(), "a search that was stopped after the first of the three").toBe(2)
      expect(stored()).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `said ${n}`))
      expect(getSession(db, `codex:${nativeId}`)).toMatchObject({
        jsonl_path: livePath,
        message_count: 7,
        tail_fingerprint: "compacted:2",
      })
      write(live, head, cut(6), said(6), said(7), said(8))
      expect(await filesRead(), "the copies laid aside are read once").toBe(1)
      expect(stored()).toHaveLength(8)
    })

    test.each([{ incremental: true }, { full: true }] as const)(
      "one the index has never seen is read whole: %o",
      async (how) => {
        const { write, filesRead, stored } = conversation()
        write(`archive-${live}`, head, turn, said(1), said(2), said(3))
        write(live, head, cut(2), said(3), said(4))
        expect(await filesRead(how)).toBe(2)
        expect(stored()).toEqual([1, 2, 3, 4].map((n) => `said ${n}`))
      },
    )

    test.each([{ incremental: true }, { full: true }] as const)(
      "42 days after its last word only what was said stays, and all its files are read again when it goes on: %o",
      async (next) => {
        const { agBin, from, write, filesRead, stored } = conversation()
        from(longAgo)
        write(`archive-${live}`, head, turn, said(1), output(2))
        write(`archive-2-${live}`, head, cut(2), output(2), said(3), output(4))
        const inTheLiveFile = [head, turn, output(4), said(5), output(6), said(7)]
        write(live, ...inTheLiveFile)

        expect(await filesRead(), "an old one waits for a full run").toBe(0)
        expect((await indexCodexTranscripts(db, { full: true, agBin })).sessions).toBe(3)
        expect(stored()).toEqual(["said 1", "said 3", "said 5", "said 7"])
        expect(getSession(db, `codex:${nativeId}`)?.status).toBe(SAID_ONLY)
        for (const how of [{ incremental: true }, { full: true }]) {
          const { sessions, skipped } = await indexCodexTranscripts(db, { ...how, agBin })
          expect({ ...how, sessions, skipped }, "unchanged, so none of its files is read").toEqual({
            ...how,
            sessions: 0,
            skipped: 1,
          })
        }

        from(began)
        write(live, ...inTheLiveFile, said(8))
        expect(await filesRead(next), "its first file has fewer rows than the live one had, and the same head").toBe(3)
        const all = ["said 1", "output 2", "said 3", "output 4", "said 5", "output 6", "said 7", "said 8"]
        expect(stored()).toEqual(all)
        expect(getSession(db, `codex:${nativeId}`)?.status).toBe("complete")
      },
    )

    test.each([
      ["with a whole copy laid aside", { incremental: true }],
      ["with a whole copy laid aside", { full: true }],
      ["never shortened", { incremental: true }],
      ["never shortened", { full: true }],
    ] as const)(
      "14 days after its last word the output goes; it comes back once when it goes on, and goes again: %s, %o",
      async (which, how) => {
        const { from, write, filesRead, stored } = conversation()
        const quietSince = Date.now() - OUTPUT_FOR_MS - 3_600_000
        const files = which === "never shortened" ? 1 : 2
        from(quietSince)
        const laidAside = files === 1 ? [] : [write(`archive-${live}`, head, turn, said(1), output(2))]
        const lines =
          files === 1 ? [head, turn, said(1), output(2), said(3), output(4)] : [head, cut(2), said(3), output(4)]
        write(live, ...lines)
        expect(await filesRead(how)).toBe(files)
        expect(stored()).toEqual(["said 1", "said 3"])
        const key = `codex:${nativeId}`
        expect(getSession(db, key)).toMatchObject({ status: WITHOUT_OUTPUT, message_count: 4 })
        expect(await filesRead(how), "unchanged, so none of its files is read").toBe(0)

        from(began)
        write(live, ...lines, said(5), output(6))
        expect(await filesRead(how), "all its files are read again").toBe(files)
        expect(stored()).toEqual(["said 1", "output 2", "said 3", "output 4", "said 5", "output 6"])
        expect(getSession(db, key)?.status).toBe("complete")

        db.run("UPDATE sessions SET updated_at = ?", [quietSince])
        expect(thinOldSessions(db, new Map([[key, laidAside]]))).toMatchObject({ quiet: 1, output: 3, whole: [] })
        expect(stored()).toEqual(["said 1", "said 3", "said 5"])
      },
    )

    test("one that goes on stays whole, however old its first copy laid aside is", async () => {
      const { from, write, filesRead, stored } = conversation()
      from(longAgo)
      write(`archive-${live}`, head, turn, said(1), output(2))
      from(began)
      write(live, head, cut(2), said(3), output(4))

      expect(await filesRead()).toBe(2)

      expect(stored()).toEqual(["said 1", "output 2", "said 3", "output 4"])
    })

    test("one that was shortened is thinned only while the list names a whole copy that is there", async () => {
      const { write, filesRead, stored } = conversation()
      const whole = write(`archive-${live}`, head, turn, said(1), output(2))
      write(live, head, cut(2), said(3), output(4))
      await filesRead()
      db.run("UPDATE sessions SET updated_at = ?", [longAgo])
      const aside = `${whole}.aside`
      renameSync(whole, aside)

      await filesRead()
      expect(stored()).toEqual(["said 1", "output 2", "said 3", "output 4"])

      renameSync(aside, whole)
      await filesRead()
      expect(stored()).toEqual(["said 1", "said 3"])
    })

    test("a file with fewer rows than were read before is still refused after the thinning", async () => {
      const { from, write, filesRead, stored } = conversation()
      from(longAgo)
      write(live, head, turn, said(1), output(2), said(3))
      await filesRead({ full: true })
      from(began)
      write(live, head, turn, said(1), said(4))

      await filesRead()

      expect(stored()).toEqual(["said 1", "said 3"])
      const { status, failure_reason } = getSession(db, `codex:${nativeId}`)!
      expect({ status, failure_reason }).toEqual({
        status: SAID_ONLY,
        failure_reason: "shrunk: prior count 3 > new count 2",
      })
    })

    test("a copy laid aside that holds nothing new isn't read again", async () => {
      const { write, filesRead, stored } = conversation()
      write(live, head, turn, said(1), said(2))
      await filesRead()
      write(`archive-${live}`, head, turn, said(1), said(2))
      write(live, head, cut(2), said(2), said(3))
      expect(await filesRead()).toBe(1)
      expect(stored()).toEqual([1, 2, 3].map((n) => `said ${n}`))
    })

    test("a message with a key in it isn't stored a second time", async () => {
      const { write, filesRead, stored } = conversation()
      const withKey = said(2, `the key is ${["sk-ant", "api03", "x9Kq".repeat(12)].join("-")} for now`)
      write(live, head, turn, said(1), withKey)
      await filesRead()
      write(live, head, cut(2), withKey, said(3))
      await filesRead()
      expect(stored()).toEqual(["said 1", expect.stringContaining("«REDACTED:"), "said 3"])
    })
  })

  describe("Bead 30356: Compacted codex sessions, projector regression guard, and codex session resolution", () => {
    test("Acceptance 1: compacted session whose head fingerprint changed and row count fell keeps existing rows, indexes new tail, and records union message_count", async () => {
      const codexHome = join(tempDir, "codex-compact-union-home")
      const sessionDir = join(codexHome, ".codex/sessions/2026/10/19")
      mkdirSync(sessionDir, { recursive: true })
      const rolloutPath = join(sessionDir, "rollout-2026-10-19T12-00-00-01a10a6e-41fe-7112-a4dc-1c92c38f1841.jsonl")

      // Pre-compaction: 4 rows
      const v1Lines = [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: "01a10a6e-41fe-7112-a4dc-1c92c38f1841",
            cwd: "/hh/dev-wt12",
            timestamp: "2026-10-16T22:00:00.000Z",
          },
        }),
        JSON.stringify({
          timestamp: "2026-10-16T22:01:00.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Pre-compaction message 1" },
        }),
        JSON.stringify({
          timestamp: "2026-10-16T22:02:00.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Pre-compaction message 2" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-10-16T22:03:00.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Pre-compaction message 3" },
        }),
        JSON.stringify({
          timestamp: "2026-10-16T22:04:00.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Shared message 4 before and after compaction" }],
          },
        }),
      ]
      writeFileSync(rolloutPath, v1Lines.join("\n") + "\n", "utf8")

      const fixtureAg = makeFixtureProducer(codexHome)
      await rebuildIndex(db, { full: true, agBin: fixtureAg })

      const initialSess = getSession(db, "codex:01a10a6e-41fe-7112-a4dc-1c92c38f1841")
      expect(initialSess?.status).toBe("complete")
      expect(initialSess?.message_count).toBe(4)
      expect(initialSess?.head_fingerprint).toBeTruthy()

      // Post-compaction: line 1 is identical session_meta, line 2 is {"type":"compacted",...},
      // followed by 1 overlapping row (message 4) and 1 new tail row (message 5) -> 2 exported rows (< 4).
      const v2Lines = [
        v1Lines[0] ?? "",
        JSON.stringify({
          timestamp: "2026-10-17T23:59:00.000Z",
          type: "compacted",
          payload: { message: "", replacement_history: [] },
        }),
        v1Lines[4] ?? "",
        JSON.stringify({
          timestamp: "2026-10-19T21:15:00.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Post-compaction tail message 5" },
        }),
      ]
      writeFileSync(rolloutPath, v2Lines.join("\n") + "\n", "utf8")
      const later = new Date(Date.now() + 5000)
      utimesSync(rolloutPath, later, later)

      await rebuildIndex(db, { incremental: true, agBin: fixtureAg })

      const compactedSess = getSession(db, "codex:01a10a6e-41fe-7112-a4dc-1c92c38f1841")
      expect(compactedSess?.status).toBe("complete")
      expect(compactedSess?.message_count).toBe(5)

      const storedMessages = db
        .prepare("SELECT content FROM messages WHERE session_id = ? ORDER BY timestamp ASC, id ASC")
        .all("codex:01a10a6e-41fe-7112-a4dc-1c92c38f1841") as Array<{ content: string }>
      expect(storedMessages.map((m) => m.content)).toEqual([
        "Pre-compaction message 1",
        "Pre-compaction message 2",
        "Pre-compaction message 3",
        "Shared message 4 before and after compaction",
        "Post-compaction tail message 5",
      ])
    })

    test("Acceptance 1b: legacy shrunk session with null head_fingerprint and compacted file recovers on incremental run", async () => {
      const codexHome = join(tempDir, "codex-legacy-shrunk-home")
      const sessionDir = join(codexHome, ".codex/sessions/2026/10/19")
      mkdirSync(sessionDir, { recursive: true })
      const rolloutPath = join(sessionDir, "rollout-2026-10-19T12-00-00-01a10a6e-legacy.jsonl")

      const compactedLines = [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "01a10a6e-legacy", cwd: "/hh", timestamp: "2026-10-16T22:00:00.000Z" },
        }),
        JSON.stringify({
          timestamp: "2026-10-17T23:59:00.000Z",
          type: "compacted",
          payload: { message: "", replacement_history: [] },
        }),
        JSON.stringify({
          timestamp: "2026-10-19T21:20:00.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Fresh tail row after compaction" },
        }),
      ]
      writeFileSync(rolloutPath, compactedLines.join("\n") + "\n", "utf8")
      const st = statSync(rolloutPath)

      // Seed legacy shrunk state with head_fingerprint = null and matching size_bytes/mtime_ms
      upsertSession(
        db,
        "codex:01a10a6e-legacy",
        "/hh",
        rolloutPath,
        Date.parse("2026-10-16T22:00:00.000Z"),
        Math.floor(st.mtimeMs),
        2,
        null,
        {
          status: "shrunk",
          sizeBytes: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
          lastEventAtMs: Date.parse("2026-10-19T21:20:00.000Z"),
          failureReason: "shrunk: prior count 2 > new count 1",
          shrinkOldCount: 2,
          shrinkNewCount: 1,
          headFingerprint: null,
        },
      )
      insertMessage(db, null, "codex:01a10a6e-legacy", "user", "Old row A", null, null, 1000)
      insertMessage(db, null, "codex:01a10a6e-legacy", "assistant", "Old row B", null, null, 2000)

      const fixtureAg = makeFixtureProducer(codexHome)
      await rebuildIndex(db, { incremental: true, agBin: fixtureAg })

      const recovered = getSession(db, "codex:01a10a6e-legacy")
      expect(recovered?.status).toBe("complete")
      expect(recovered?.message_count).toBe(3)
      expect(recovered?.head_fingerprint).toBeTruthy()
    })

    test("Acceptance 2: projector regression on an unchanged file is still refused as shrunk", async () => {
      const codexHome = join(tempDir, "codex-projector-regression-home")
      const sessionDir = join(codexHome, ".codex/sessions/2026/10/19")
      mkdirSync(sessionDir, { recursive: true })
      const rolloutPath = join(sessionDir, "rollout-2026-10-19T12-00-00-01a10a6e-proj-reg.jsonl")

      const lines = [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "01a10a6e-proj-reg", cwd: "/hh", timestamp: "2026-10-19T12:00:00.000Z" },
        }),
        JSON.stringify({
          timestamp: "2026-10-19T12:01:00.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Row 1" },
        }),
        JSON.stringify({
          timestamp: "2026-10-19T12:02:00.000Z",
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "text", text: "Row 2" }] },
        }),
        JSON.stringify({
          timestamp: "2026-10-19T12:03:00.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Row 3" },
        }),
      ]
      writeFileSync(rolloutPath, lines.join("\n") + "\n", "utf8")

      const goodProjector = makeFixtureProducer(codexHome)
      await rebuildIndex(db, { full: true, agBin: goodProjector })

      const initial = getSession(db, "codex:01a10a6e-proj-reg")
      expect(initial?.status).toBe("complete")
      expect(initial?.message_count).toBe(3)

      // File bytes on disk are UNCHANGED; a regressed projector drops rows 2 and 3.
      const st = statSync(rolloutPath)
      const regressedProjector = makeMockAg(`
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "01a10a6e-proj-reg",
    sessionKey: "codex:01a10a6e-proj-reg",
    canonicalPath: ${JSON.stringify(rolloutPath)},
    sizeBytes: ${st.size},
    mtimeMs: ${Math.floor(st.mtimeMs) + 1000},
    status: "canonical",
    copies: [{ path: ${JSON.stringify(rolloutPath)}, sizeBytes: ${st.size}, mtimeMs: ${Math.floor(st.mtimeMs) + 1000}, decision: "canonical", key: "codex:01a10a6e-proj-reg" }]
  }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 }))
} else if (process.argv.includes("export")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({
    kind: "session",
    provider: "codex",
    nativeId: "01a10a6e-proj-reg",
    sessionKey: "codex:01a10a6e-proj-reg",
    path: ${JSON.stringify(rolloutPath)},
    cwd: "/hh",
    createdAt: "2026-10-19T12:00:00.000Z",
    sizeBytes: ${st.size},
    mtimeMs: ${Math.floor(st.mtimeMs) + 1000},
    status: "canonical"
  }))
  console.log(JSON.stringify({
    kind: "row",
    sessionKey: "codex:01a10a6e-proj-reg",
    role: "user",
    text: "Row 1",
    timestamp: "2026-10-19T12:01:00.000Z",
    line: 2
  }))
  console.log(JSON.stringify({ kind: "end", sessionKey: "codex:01a10a6e-proj-reg", nativeId: "01a10a6e-proj-reg", status: "complete" }))
  console.log(JSON.stringify({ kind: "done", homes: 1, files: 1, sessions: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0, unreadable: 0, errors: 0 }))
}
`)

      await rebuildIndex(db, { full: true, agBin: regressedProjector })

      const afterReg = getSession(db, "codex:01a10a6e-proj-reg")
      expect(afterReg?.status).toBe("shrunk")
      expect(afterReg?.message_count).toBe(3)
      expect(afterReg?.shrink_old_count).toBe(3)
      expect(afterReg?.shrink_new_count).toBe(1)
    })

    test("Acceptance 3: recall sessions <codex-uuid> resolves through codex/adapter roots", async () => {
      const { cmdSessions } = await import("../../src/lib/sessions.ts")
      const fakeHome = join(tempDir, "fake-sessions-home")
      const adapterSessionDir = join(
        fakeHome,
        ".config",
        "ag",
        "profiles",
        "codex",
        "acct1",
        "sessions",
        "2026",
        "10",
        "19",
      )
      mkdirSync(adapterSessionDir, { recursive: true })
      const rolloutPath = join(
        adapterSessionDir,
        "rollout-2026-10-19T12-00-00-01a10a6e-41fe-7112-a4dc-1c92c38f1841.jsonl",
      )
      writeFileSync(
        rolloutPath,
        [
          JSON.stringify({
            type: "session_meta",
            timestamp: "2026-10-19T12:00:00.000Z",
            payload: {
              id: "01a10a6e-41fe-7112-a4dc-1c92c38f1841",
              cwd: "/hh/dev-wt12",
              timestamp: "2026-10-19T12:00:00.000Z",
            },
          }),
          JSON.stringify({
            timestamp: "2026-10-19T12:01:00.000Z",
            type: "event_msg",
            payload: { type: "user_message", message: "Hello\u2028codex session" },
          }),
          JSON.stringify({
            timestamp: "2026-10-19T12:02:00.000Z",
            type: "response_item",
            payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ack from codex" }] },
          }),
        ].join("\n") + "\n",
        "utf8",
      )

      const prevHome = process.env.HOME
      const prevDbPath = process.env.RECALL_DB_PATH
      const logLines: string[] = []
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
        logLines.push(args.join(" "))
      })
      try {
        process.env.HOME = fakeHome
        const isolatedDbPath = join(tempDir, "sessions-cmd.db")
        const isolatedDb = privateIndex(isolatedDbPath)
        initSchema(isolatedDb)
        isolatedDb.close()
        process.env.RECALL_DB_PATH = isolatedDbPath
        closeDb()

        await cmdSessions("01a10a6e-41fe-7112-a4dc-1c92c38f1841")
        const out = logLines.join("\n")
        expect(out).toContain("01a10a6e-41fe-7112-a4dc-1c92c38f1841")
        expect(out).toContain("/hh/dev-wt12")
        expect(out).toContain("Messages:      2")
      } finally {
        logSpy.mockRestore()
        closeDb()
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevDbPath === undefined) delete process.env.RECALL_DB_PATH
        else process.env.RECALL_DB_PATH = prevDbPath
      }
    })

    test("Acceptance 4: recall --session <bare-uuid> resolves unique codex:<uuid> or refuses naming the required form", async () => {
      vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
      onTestFinished(() => {
        vi.unstubAllEnvs()
      })
      const { cmdSearch } = await import("../../src/lib/search.ts")
      const { setIndexMeta } = await import("../../src/history/db.ts")
      const prevDbPath = process.env.RECALL_DB_PATH
      const prevExitCode = process.exitCode
      const isolatedDbPath = join(tempDir, "search-bare-session.db")

      const logLines: string[] = []
      const errLines: string[] = []
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => logLines.push(args.join(" ")))
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => errLines.push(args.join(" ")))

      try {
        closeDb()
        process.env.RECALL_DB_PATH = isolatedDbPath
        const sdb = privateIndex(isolatedDbPath)
        initSchema(sdb)
        setIndexMeta(sdb, "last_rebuild", new Date().toISOString())
        const now = Date.now()
        upsertSession(
          sdb,
          "codex:01a10a6e-41fe-7112-a4dc-1c92c38f1841",
          "/hh",
          "/tmp/rollout-01a10a6e.jsonl",
          now - 10_000,
          now,
          1,
          "Chief codex session",
          { status: "complete", cwd: "/hh" },
        )
        insertMessage(
          sdb,
          null,
          "codex:01a10a6e-41fe-7112-a4dc-1c92c38f1841",
          "assistant",
          "uniquecompactedtailtoken from codex session",
          null,
          null,
          now,
        )
        sdb.close()

        // 1. Unique bare UUID resolves to codex:<uuid> and returns the row
        process.exitCode = 0
        await cmdSearch("uniquecompactedtailtoken", {
          raw: true,
          json: true,
          session: "01a10a6e-41fe-7112-a4dc-1c92c38f1841",
        })
        expect(process.exitCode).toBe(0)
        const payload = JSON.parse(logLines.join("\n")) as { total: number; results: Array<{ sourceId: string }> }
        expect(payload.total).toBe(1)
        expect(payload.results[0]?.sourceId).toBe("codex:01a10a6e-41fe-7112-a4dc-1c92c38f1841")

        // 2. Colliding provider sessions with same bare UUID refuse naming the required <provider>:<uuid> form
        const sdb2 = new Database(isolatedDbPath)
        upsertSession(
          sdb2,
          "grok:01a10a6e-41fe-7112-a4dc-1c92c38f1841",
          "/hh",
          "/tmp/grok-01a10a6e.jsonl",
          now - 10_000,
          now,
          1,
          "Colliding grok session",
          { status: "complete", cwd: "/hh" },
        )
        insertMessage(
          sdb2,
          null,
          "grok:01a10a6e-41fe-7112-a4dc-1c92c38f1841",
          "assistant",
          "uniquecompactedtailtoken from grok session",
          null,
          null,
          now,
        )
        sdb2.close()

        logLines.length = 0
        errLines.length = 0
        process.exitCode = 0
        await cmdSearch("uniquecompactedtailtoken", {
          raw: true,
          json: true,
          session: "01a10a6e-41fe-7112-a4dc-1c92c38f1841",
        })
        expect(process.exitCode).toBe(1)
        expect(errLines.join("\n")).toContain("codex:01a10a6e-41fe-7112-a4dc-1c92c38f1841")
        expect(errLines.join("\n")).not.toContain("has no indexed messages")
      } finally {
        logSpy.mockRestore()
        errSpy.mockRestore()
        closeDb()
        process.exitCode = prevExitCode
        if (prevDbPath === undefined) delete process.env.RECALL_DB_PATH
        else process.env.RECALL_DB_PATH = prevDbPath
      }
    })
  })

  // @failure a retained-session read snapshot cannot upgrade after another connection commits
  // @level l3 @consumer indexCodexTranscripts
  test("retained Codex tool import survives a concurrent WAL metadata writer", async () => {
    db.close()
    const databasePath = join(tempDir, "concurrent-index.db")
    db = new Database(databasePath)
    initSchema(db)
    db.run("PRAGMA journal_mode=WAL")
    db.run("PRAGMA busy_timeout=5000")
    const transcriptPath = join(tempDir, "retained-rollout.jsonl")
    const continuePath = join(tempDir, "continue-export")
    writeFileSync(transcriptPath, '{"type":"session_meta"}\n{"type":"compacted"}\n')
    upsertSession(db, "codex:wal-import", "/project", transcriptPath, 1000, 1000, 1, null, {
      status: "complete",
      tailFingerprint: "compacted:1",
    })
    insertMessage(db, "retained", "codex:wal-import", "user", "retained original", null, null, 1000)
    const producer = makeMockAg(`
import { existsSync } from "node:fs"
if (process.argv.includes("list")) {
  console.log(JSON.stringify({ kind: "schema", version: 1 }))
  console.log(JSON.stringify({ kind: "done", discovered: 0, canonical: 0, ambiguous: 0, stale: 0, invalid: 0 }))
  process.exit(0)
}
console.log(JSON.stringify({kind:"schema",version:2}))
console.log(JSON.stringify({kind:"session",provider:"codex",nativeId:"wal-import",sessionKey:"codex:wal-import",path:${JSON.stringify(transcriptPath)},keys:["codex:wal-import"]}))
const deadline = Date.now() + 10000
while (!existsSync(${JSON.stringify(continuePath)})) {
  if (Date.now() > deadline) throw new Error("parent did not release export")
  await Bun.sleep(5)
}
console.log(JSON.stringify({kind:"tool",sessionKey:"codex:wal-import",line:3,phase:"call",toolName:"exec_command",text:'{"cmd":"pwd"}',timestamp:2000,duplicateOf:null}))
console.log(JSON.stringify({kind:"end",nativeId:"wal-import",keys:["codex:wal-import"],rows:0,tools:1,skipped:0,status:"complete"}))
console.log(JSON.stringify({kind:"done",sessions:1,rows:0,tools:1,errors:0}))
`)
    const indexing = indexCodexTranscripts(db, { path: transcriptPath, agBin: producer })
    const peer = new Database(databasePath)
    peer.run("PRAGMA busy_timeout=0")
    const writeMetadata = () => peer.run("INSERT OR REPLACE INTO index_meta(key,value) VALUES('peer','committed')")
    let peerMustWait = false
    try {
      await vi.waitFor(() => expect(db.inTransaction).toBe(true), { timeout: 10000, interval: 5 })
      try {
        writeMetadata()
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "SQLITE_BUSY") throw error
        peerMustWait = true
      }
      writeFileSync(continuePath, "")
      await expect(indexing).resolves.toMatchObject({ sessions: 1, tools: 1 })
      if (peerMustWait) writeMetadata()
      expect(db.query("SELECT content FROM messages ORDER BY id").all()).toEqual([
        { content: "retained original" },
        { content: '{"cmd":"pwd"}' },
      ])
      expect(peer.query("SELECT value FROM index_meta WHERE key='peer'").get()).toEqual({ value: "committed" })
    } finally {
      writeFileSync(continuePath, "")
      await indexing.catch(() => {})
      peer.close()
    }
  }, 15000)
})
