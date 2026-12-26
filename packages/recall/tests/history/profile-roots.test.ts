/**
 * A seat launched through ag keeps its claude transcript under a provider profile home, and recall must read it
 * (#38420).
 *
 * @failure  Recall indexed the stock ~/.claude only, so every claude transcript written under
 *           ~/.config/ag/profiles/claude/<account>/projects was invisible to search — a hosted seat's own words
 *           returned nothing, and a thin answer never said which roots it had read.
 * @level    l2 — a temp stock home, a temp ag profile home with a real transcript, and a temp on-disk index; the ag
 *           answer is supplied, so the test spawns nothing.
 * @consumer @ag/recall/38420; every `recall` search and index run.
 * @reach    fs-walk <fixture-only: walks this test's mkdtempSync roots>
 * @testonly none
 */
import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

process.env.RECALL_DB_PATH = ":memory:"

const { refreshIndexForQuery, reportQueryRefresh } = await import("../../src/history/query-refresh.ts")
const { claudeProjectDirs, readDeclaredSeats, checkDeclaredSeats } = await import("../../src/history/profile-roots.ts")
const { initSchema } = await import("../../src/history/db.ts")
const { INDEX_WINDOW_MS, rebuildIndex } = await import("../../src/history/indexer.ts")
const { recordLeftOut } = await import("../../src/history/left-out.ts")
const { indexRootsReport } = await import("../../src/lib/index-roots-report.ts")

const TOKEN = "hosted_seat_phrase_4b19"
let root: string
let claudeDir: string
let profileHome: string
let db: Database
let previousClaudeDir: string | undefined
let stderrSpy: ReturnType<typeof vi.spyOn>

const stderr = () => stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("")

function transcript(dir: string, project: string, sessionId: string, text: string): string {
  const at = join(dir, project)
  mkdirSync(at, { recursive: true })
  const file = join(at, `${sessionId}.jsonl`)
  writeFileSync(
    file,
    JSON.stringify({
      sessionId,
      type: "user",
      timestamp: "2026-11-25T07:37:00.000Z",
      message: { role: "user", content: `${TOKEN} ${text}` },
    }) + "\n",
    "utf8",
  )
  return file
}

const found = () =>
  (db.prepare("SELECT COUNT(*) AS c FROM messages WHERE content LIKE ?").get(`%${TOKEN}%`) as { c: number }).c

beforeEach(() => {
  vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
  root = mkdtempSync(join(realpathSync(tmpdir()), "recall-profile-roots-"))
  claudeDir = join(root, "claude")
  profileHome = join(root, "profiles", "claude", "seat@example.org")
  mkdirSync(join(claudeDir, "projects"), { recursive: true })
  mkdirSync(profileHome, { recursive: true })
  previousClaudeDir = process.env.CLAUDE_DIR
  process.env.CLAUDE_DIR = claudeDir
  db = new Database(join(root, "index.db"))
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

const rootsOf = (...profiles: string[]) => ({
  roots: [
    {
      provider: "claude",
      root: join(root, "profiles", "claude"),
      exists: true,
      profiles: profiles.map((dir) => ({ name: "seat@example.org", dir, authenticated: true })),
    },
  ],
  failures: [],
})

describe("ag profile roots are transcript roots (38420)", () => {
  test("a transcript under a profile home is indexed, so the seat's own phrase is found", async () => {
    transcript(join(profileHome, "projects"), "-hh", "hosted-session", "the retro alarm cleared")
    expect(found()).toBe(0)

    const receipt = await refreshIndexForQuery(db, { capMs: 5_000, profileRoots: rootsOf(profileHome) })

    expect(receipt).toMatchObject({ indexed: 1, notSearched: 0 })
    expect(found()).toBe(1)
    const roots = receipt.roots ?? []
    expect(roots.map((entry) => entry.root)).toEqual([join(claudeDir, "projects"), join(profileHome, "projects")])
    expect(roots.every((entry) => entry.readable)).toBe(true)
  })

  test("the roots are named every run, including one with nothing new", async () => {
    transcript(join(profileHome, "projects"), "-hh", "hosted-session", "body")
    reportQueryRefresh(await refreshIndexForQuery(db, { capMs: 5_000, profileRoots: rootsOf(profileHome) }))
    expect(stderr()).toContain("claude roots:")
    expect(stderr()).toContain(join(profileHome, "projects"))
  })

  test("a profile root that is missing is named with its reason instead of skipped", async () => {
    const missing = join(root, "profiles", "claude", "gone@example.org")
    const receipt = await refreshIndexForQuery(db, { capMs: 5_000, profileRoots: rootsOf(missing) })
    const entry = (receipt.roots ?? []).find((one) => one.root === join(missing, "projects"))
    expect(entry).toMatchObject({ readable: false, reason: "missing" })

    reportQueryRefresh(receipt)
    expect(stderr()).toContain("missing")
  })

  test("a provider root ag could not name is reported, not silently dropped", async () => {
    const receipt = await refreshIndexForQuery(db, {
      capMs: 5_000,
      profileRoots: { roots: rootsOf(profileHome).roots, failures: [{ provider: "claude", reason: "ag exited 1" }] },
    })
    expect(receipt.roots).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "ag exited 1" })]))
  })

  test("claudeProjectDirs maps every claude profile home to its projects dir and nothing else", () => {
    const dirs = claudeProjectDirs({
      roots: [
        {
          provider: "claude",
          root: "/r/claude",
          exists: true,
          profiles: [{ name: "a", dir: "/r/claude/a", authenticated: true }],
        },
        {
          provider: "codex",
          root: "/r/codex",
          exists: true,
          profiles: [{ name: "b", dir: "/r/codex/b", authenticated: true }],
        },
      ],
      failures: [],
    })
    expect(dirs).toEqual([join("/r/claude/a", "projects")])
  })

  test("profile homes that link one projects store are read once and reported as one root", async () => {
    const one = join(root, "profiles", "claude", "one@example.org")
    const two = join(root, "profiles", "claude", "two@example.org")
    const shared = join(claudeDir, "projects")
    transcript(shared, "-hh", "shared-session", "shared")
    mkdirSync(one, { recursive: true })
    mkdirSync(two, { recursive: true })
    symlinkSync(shared, join(one, "projects"))
    symlinkSync(shared, join(two, "projects"))

    expect(claudeProjectDirs(rootsOf(one, two))).toEqual([realpathSync.native(shared)])

    const receipt = await refreshIndexForQuery(db, { capMs: 5_000, profileRoots: rootsOf(one, two) })
    expect((receipt.roots ?? []).map((entry) => entry.root)).toEqual([realpathSync.native(shared)])
    expect(receipt.indexed).toBe(1)
    expect(found()).toBe(1)
  })

  test("conversations in a folder no list names are counted by the run and named in every answer", async () => {
    const codex = join(root, "profiles", "codex")
    const account = join(codex, "seat@example.org")
    const born = (n: number) => `0199b3f2-6d11-7c52-9f3a-5b8e2f1c4d7${n}`
    const rollout = (folder: string, id: string, { day = "25", changed = new Date() } = {}) => {
      const at = join(account, folder, "2026", "11", day)
      mkdirSync(at, { recursive: true })
      const file = join(at, `rollout-2026-11-25T07-37-00-${id}.jsonl`)
      writeFileSync(file, "{}\n")
      utimesSync(file, changed, changed)
    }
    const held = born(0)
    transcript(join(claudeDir, "projects"), "-hh", held, "in the index")
    rollout("hosts/dev-9/chats", held)
    rollout("hosts/dev-9/chats", born(1))
    rollout("hosts/dev-9/chats", born(2))
    rollout("hosts/dev-4/chats", born(3))
    rollout("hosts/dev-9/chats", born(2), { day: "26" })
    rollout("hosts/dev-4/chats", born(4), { changed: new Date(Date.now() - INDEX_WINDOW_MS - 60_000) })
    rollout("plugins", born(5))
    rollout("sessions", born(6))
    db.run("INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at) VALUES (?, '-hh', ?, ?, ?)", [
      `codex:${born(6)}`,
      `codex:${account}`,
      Date.now(),
      Date.now(),
    ])
    const shut = join(account, "shut")
    mkdirSync(shut)
    chmodSync(shut, 0)
    const profileRoots = {
      roots: [
        ...rootsOf(profileHome).roots,
        {
          provider: "codex",
          root: codex,
          exists: true,
          profiles: [{ name: "seat@example.org", dir: account, authenticated: true }],
        },
      ],
      failures: [{ provider: "grok" as const, reason: "ag exited 1" }],
    }

    const run = await rebuildIndex(db, { incremental: true, profileRoots })
    chmodSync(shut, 0o700)

    expect(run.leftOut).toEqual({
      conversations: 3,
      folders: [
        { folder: "codex/*/hosts/dev-9/chats", conversations: 2 },
        { folder: "codex/*/hosts/dev-4/chats", conversations: 1 },
      ],
      unreadable: [
        { folder: "grok", reason: "ag exited 1" },
        { folder: "codex/*/shut", reason: "EACCES" },
      ],
    })
    const lines = [
      "left out: 3 conversations that aren't in this index: codex/*/hosts/dev-9/chats 2, codex/*/hosts/dev-4/chats 1",
      "left out: grok, which can't be read (ag exited 1)",
      "left out: codex/*/shut, which can't be read (EACCES)",
    ]
    expect(indexRootsReport(run).map((line) => line.trim())).toEqual(expect.arrayContaining(lines))

    chmodSync(join(root, "index.db"), 0o600)
    const answer = async (...asked: string[]) => {
      const child = Bun.spawn(
        [
          process.execPath,
          fileURLToPath(new URL("../../src/cli.ts", import.meta.url)),
          ...asked,
          "--raw",
          "--no-refresh",
        ],
        { env: { ...process.env, RECALL_DB_PATH: join(root, "index.db") }, stdout: "pipe", stderr: "ignore" },
      )
      return new Response(child.stdout).text()
    }
    for (const word of [TOKEN, "nothing_holds_this_word"]) {
      const text = await answer(word)
      for (const line of lines) expect(text).toContain(line)
    }
    const { provenanceDetail } = JSON.parse(await answer(TOKEN, "--json")) as { provenanceDetail: unknown }
    expect(provenanceDetail).toMatchObject({ leftOut: run.leftOut })

    const beforeTheyWereBorn = { since: undefined, begun: Date.now() - 60_000 }
    expect(recordLeftOut(db, profileRoots, beforeTheyWereBorn).conversations).toBe(0)
  })

  test("a declared seat with no readable profile is named, with the reason it cannot be read", () => {
    const plan = join(root, "habplan.json")
    writeFileSync(
      plan,
      JSON.stringify({
        habitants: [
          { argv: ["ag", "code", "--name", "@dev/9", "--harness", "claude", "--account", "gone@example.org"] },
          { argv: ["ag", "code", "--name", "@dev/3", "--harness", "claude", "--account", "seat@example.org"] },
          { argv: ["ag", "code", "--name", "@agy/1", "--harness", "agy", "--account", "someone@example.org"] },
          { argv: ["ahpd", "serve"] },
        ],
      }),
      "utf8",
    )

    const declared = readDeclaredSeats({ RECALL_HAB_PLAN: plan })
    expect(declared.source).toBe(plan)
    expect(declared.seats.map((seat) => seat.name)).toEqual(["@dev/9", "@dev/3", "@agy/1"])

    const checked = checkDeclaredSeats(declared.seats, rootsOf(profileHome))
    // @agy/1 keeps no profile home under ag, so it is not called unreadable; the claude seats are both checked.
    expect(checked.checked).toBe(2)
    expect(checked.unreadable).toEqual([
      {
        seat: "@dev/9",
        provider: "claude",
        account: "gone@example.org",
        reason: `no profile named gone@example.org under ${join(root, "profiles", "claude")}`,
      },
    ])
  })

  test("an unreadable habitat plan is a named failure, not an empty seat list", () => {
    const plan = join(root, "broken-habplan.json")
    writeFileSync(plan, "{ not json", "utf8")
    const declared = readDeclaredSeats({ RECALL_HAB_PLAN: plan })
    expect(declared.source).toBe(plan)
    expect(declared.failure).toContain("not readable JSON")
    expect(declared.seats).toEqual([])
  })
})
