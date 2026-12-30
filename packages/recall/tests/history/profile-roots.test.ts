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
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

process.env.RECALL_DB_PATH = ":memory:"

const { refreshIndexForQuery, reportQueryRefresh } = await import("../../src/history/query-refresh.ts")
const { claudeProjectDirs, readDeclaredSeats, checkDeclaredSeats } = await import("../../src/history/profile-roots.ts")
const { initSchema, setIndexMeta } = await import("../../src/history/db.ts")
const { rebuildIndex } = await import("../../src/history/indexer.ts")
const { WHOLE_FOR_MS } = await import("../../src/history/said.ts")
const { leftOutLines, leftOutOf, recordLeftOut } = await import("../../src/history/left-out.ts")
const { indexRootsReport } = await import("../../src/lib/index-roots-report.ts")

const TOKEN = "hosted_seat_phrase_4b19"
const NEWER_CODEX =
  "left out: what newer Codex agents ran, changed and sent (calls of type custom_tool_call); of them only what they said is searched"
const CLAUDE_TOOLS = "left out: what tools answered Claude agents, printed errors too; only --grep searches that"
const QUIET_CODEX = "left out: what commands of Codex agents printed, in conversations older than 14 days"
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

const born = (n: number) => `0199b3f2-6d11-7c52-9f3a-5b8e2f1c4d7${n}`

const holds = (id: string, began = Date.now()) => {
  const file = join(root, `held-${id.replace(":", "-")}.jsonl`)
  writeFileSync(file, "")
  db.run("INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at) VALUES (?, '-hh', ?, ?, ?)", [
    id,
    file,
    began,
    Date.now(),
  ])
}

const found = () =>
  (db.prepare("SELECT COUNT(*) AS c FROM messages WHERE content LIKE ?").get(`%${TOKEN}%`) as { c: number }).c

beforeEach(() => {
  vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
  root = mkdtempSync(join(realpathSync(tmpdir()), "recall-profile-roots-"))
  claudeDir = join(root, "claude")
  profileHome = join(root, "profiles", "claude", "seat@example.org")
  mkdirSync(join(claudeDir, "projects"), { recursive: true })
  mkdirSync(join(profileHome, "projects"), { recursive: true })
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
  test("a search reads what was added to a running transcript before it reads a whole one", async () => {
    const refresh = () => refreshIndexForQuery(db, { capMs: 10_000, profileRoots: rootsOf() })
    const running = transcript(join(claudeDir, "projects"), "-hh", "running", "word ".repeat(2_000))
    await refresh()
    appendFileSync(running, JSON.stringify({ type: "user", message: { role: "user", content: "added" } }) + "\n")
    const older = new Date(Date.now() - 60_000)
    utimesSync(transcript(join(claudeDir, "projects"), "-hh", "whole", "word ".repeat(1_000)), older, older)
    await refresh()
    const order = db.prepare("SELECT session_id AS id FROM messages ORDER BY messages.id").all() as { id: string }[]
    expect(order.map(({ id }) => id)).toEqual(["running", "running", "whole"])
  })

  test("a search doesn't read a transcript again whose date moved without a new byte, and reads what comes after", async () => {
    const refresh = () => refreshIndexForQuery(db, { capMs: 10_000, profileRoots: rootsOf() })
    const rows = () => db.prepare("SELECT id, content FROM messages ORDER BY id").all()
    const waiting = transcript(join(claudeDir, "projects"), "-hh", "waiting", "said before the wait")
    await refresh()
    const before = rows()
    const later = new Date(Date.now() + 3_600_000)
    utimesSync(waiting, later, later)

    const receipt = await refresh()
    expect(receipt).toMatchObject({ indexed: 0, notSearched: 0 })
    expect(receipt.roots).toMatchObject([{ readable: true, newer: 0 }])
    expect(rows()).toEqual(before)

    appendFileSync(
      waiting,
      JSON.stringify({ type: "user", message: { role: "user", content: "said after it" } }) + "\n",
    )
    expect(await refresh()).toMatchObject({ indexed: 1, notSearched: 0 })
    expect(rows()).toEqual([...before, { id: expect.any(Number), content: "said after it" }])
  })

  test("a search leaves out a transcript older than the index window, unless that session is asked for", async () => {
    const old = transcript(join(claudeDir, "projects"), "-hh", "old-session", "from before the window")
    const past = new Date(Date.now() - WHOLE_FOR_MS - 60_000)
    utimesSync(old, past, past)
    transcript(join(claudeDir, "projects"), "-hh", "new-session", "from today")
    const refresh = (session?: string) => refreshIndexForQuery(db, { capMs: 10_000, profileRoots: rootsOf(), session })
    expect(await refresh()).toMatchObject({ indexed: 1, notSearched: 0 })
    expect(await refresh("old-session")).toMatchObject({ indexed: 1, notSearched: 0 })
    expect(found()).toBe(2)
  })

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
    const dirs = claudeProjectDirs("/r/own/projects", {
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
    expect(dirs).toEqual(["/r/own/projects", join("/r/claude/a", "projects")])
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

    expect(claudeProjectDirs(shared, rootsOf(one, two))).toEqual([realpathSync.native(shared)])

    const receipt = await refreshIndexForQuery(db, { capMs: 5_000, profileRoots: rootsOf(one, two) })
    expect((receipt.roots ?? []).map((entry) => entry.root)).toEqual([realpathSync.native(shared)])
    expect(receipt.indexed).toBe(1)
    expect(found()).toBe(1)
  })

  test("an agent that was taken out is searched where its home is kept, under its own project", async () => {
    const kept = join(claudeDir, "retired-agents", "dev-9-2026-12-26T19-58-00.000Z", "projects")
    transcript(kept, "-hh-hub", "taken-out", "said before it was taken out")
    mkdirSync(join(claudeDir, "retired-agents", "dev-8-without-a-conversation"))
    const held = () => db.prepare("SELECT id, project_path FROM sessions").all()

    const { roots } = await refreshIndexForQuery(db, { capMs: 5_000, profileRoots: rootsOf() })

    expect(roots?.map(({ root: read, readable }) => [read, readable])).toEqual([
      [join(claudeDir, "projects"), true],
      [kept, true],
    ])
    expect(held()).toEqual([{ id: "taken-out", project_path: "/hh/hub" }])
    db.run("DELETE FROM sessions")
    const { leftOut } = await rebuildIndex(db, { incremental: true, profileRoots: rootsOf() })
    expect(held()).toEqual([{ id: "taken-out", project_path: "/hh/hub" }])
    expect(leftOut).toMatchObject({ conversations: 0, older: [] })
  })

  test("conversations in a folder no list names are counted by the run and named in every answer", async () => {
    const codex = join(root, "profiles", "codex")
    const account = join(codex, "seat@example.org")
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
    rollout("hosts/dev-4/chats", born(4), { changed: new Date(Date.now() - WHOLE_FOR_MS - 60_000) })
    rollout("plugins", born(5))
    rollout("sessions", born(6))
    const longAgo = Date.now() - 500 * 86_400_000
    holds(`codex:${born(6)}`, longAgo)
    holds(`codex:${born(10)}`)
    const shut = ["shut.11", "shut.12"].map((name) => join(account, name))
    for (const dir of shut) mkdirSync(dir, { mode: 0 })
    symlinkSync(join(account, "hosts"), join(account, "linked"))
    transcript(join(root, "elsewhere"), "chats", born(7), "behind a link")
    symlinkSync(join(root, "elsewhere"), join(account, "moved"))
    const beside = join(account, "hosts", "dev-9", "chats", "2026", "11", "25", "circle")
    symlinkSync(beside, beside)
    symlinkSync(join(account, "circle"), join(account, "circle"))
    rollout("hosts/dev-4/chats", born(8))
    writeFileSync(join(claudeDir, ".recall-ignore"), `**/*${born(8)}.jsonl\n`)
    holds(`agy:${born(9)}`)
    const profileRoots = {
      roots: [
        ...rootsOf(profileHome).roots,
        {
          provider: "codex",
          root: codex,
          exists: true,
          profiles: [],
        },
      ],
      failures: [{ provider: "grok" as const, reason: "ag exited 1" }],
    }

    const run = await rebuildIndex(db, { incremental: true, profileRoots })
    for (const dir of shut) chmodSync(dir, 0o700)

    expect(run.leftOut).toEqual({
      conversations: 3,
      folders: [
        { folder: "codex/*/hosts/dev-9/chats", conversations: 2 },
        { folder: "codex/*/hosts/dev-4/chats", conversations: 1 },
      ],
      older: [{ folder: "codex/*/hosts/dev-4/chats", conversations: 1 }],
      onPurpose: 1,
      uncounted: ["agy"],
      unreadable: expect.arrayContaining([
        { folder: "grok", reason: "ag exited 1" },
        { folder: "codex/*/moved", reason: "it leads to a folder nobody looks in" },
        { folder: "codex/*/shut.*", reason: "EACCES" },
        { folder: "codex/*/circle", reason: "ELOOP" },
        { folder: "codex/*/hosts/dev-9/chats", reason: "ELOOP" },
      ]),
      goesBackTo: { claude: "2026-11-25T07:37:00.000Z", codex: expect.any(String), agy: expect.any(String) },
    })
    expect(run.leftOut?.unreadable).toHaveLength(5)
    const lines = [
      "left out: 3 conversations that aren't in this index: codex/*/hosts/dev-9/chats 2, codex/*/hosts/dev-4/chats 1",
      "left out: grok, not read (ag exited 1)",
      "left out: codex/*/moved, not read (it leads to a folder nobody looks in)",
      "left out: codex/*/shut.*, not read (EACCES)",
      "left out on purpose, by .recall-ignore: 1",
      "not counted: agy, ag names no folder for it",
    ]
    const olderLine =
      "left out: 1 conversations older than 42 days that aren't in this index yet: codex/*/hosts/dev-4/chats 1"
    expect(indexRootsReport(run).map((line) => line.trim())).toEqual(expect.arrayContaining([...lines, olderLine]))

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
      for (const line of [...lines, NEWER_CODEX, QUIET_CODEX]) expect(text).toContain(line)
      expect(text).not.toContain("42 days")
      expect(text).not.toContain("goes back to")
    }
    const day = (at: string | number) => new Date(at).toLocaleDateString("sv-SE")
    const claude = `claude ${day("2026-11-25T07:37:00.000Z")}`
    const reaches = async (since: string) => {
      const text = await answer(TOKEN, "--since", since)
      expect(text).toContain(olderLine)
      return /this index goes back to: ([\w, -]*)/.exec(text)?.[1]
    }
    expect(await reaches("400d")).toMatch(new RegExp(`^agy \\S+, ${claude}$`))
    expect((await reaches("all"))?.split(", ")).toEqual(expect.arrayContaining([claude, `codex ${day(longAgo)}`]))
    const { provenanceDetail } = JSON.parse(await answer(TOKEN, "--json")) as { provenanceDetail: unknown }
    const { older: _older, goesBackTo: _onlyWhenAskedFor, ...recent } = run.leftOut!
    expect(provenanceDetail).toMatchObject({
      leftOut: {
        ...recent,
        partsNotRead: [CLAUDE_TOOLS, NEWER_CODEX, QUIET_CODEX].map((line) => line.replace("left out: ", "")),
      },
    })

    const beforeTheyWereBorn = Date.now() - 60_000
    expect(
      recordLeftOut(db, [{ provider: "codex", root: codex, holdsAccounts: true }], {
        since: undefined,
        begun: beforeTheyWereBorn,
        failures: [],
        tooOld: [],
        ignored: () => false,
      }).conversations,
    ).toBe(0)
  })

  test("a run tells what it leaves out on purpose and what it can't count, an answer stays quiet about both", async () => {
    const quarantined = transcript(join(claudeDir, "projects"), "-hh", born(0), "kept out")
    writeFileSync(join(claudeDir, ".recall-ignore"), `${quarantined}\n`)
    holds(`agy:${born(1)}`)

    const run = await rebuildIndex(db, { incremental: true, profileRoots: rootsOf(profileHome) })

    expect(indexRootsReport(run).map((line) => line.trim())).toEqual(
      expect.arrayContaining([
        "left out on purpose, by .recall-ignore: 1",
        "not counted: agy, ag names no folder for it",
      ]),
    )
    expect(leftOutOf(db)).toEqual({})
  })

  test("a conversation with one copy kept out on purpose and one not is missing, whichever copy is read first", async () => {
    for (const n of [1, 2, 3, 4]) {
      transcript(claudeDir, `kept-out-${n}`, born(n), "a copy kept out")
      transcript(claudeDir, `chats-${n}`, born(5 - n), "a copy nobody keeps out")
    }
    writeFileSync(join(claudeDir, ".recall-ignore"), "**/kept-out-*/**\n")

    const { leftOut } = await rebuildIndex(db, { incremental: true, profileRoots: { roots: [], failures: [] } })

    expect(leftOut).toMatchObject({ conversations: 4, onPurpose: 0 })
  })

  test("an index with Codex conversations says that what the newer ones ran isn't in it, also when nothing else is missing", () => {
    expect(leftOutOf(db)).toEqual({})
    holds(`codex:${born(1)}`)
    expect(leftOutLines(leftOutOf(db).leftOut!)).toEqual([NEWER_CODEX])
  })

  test("an index an earlier recall counted in is read without what that one didn't know", () => {
    const folders = [{ folder: "codex/*/chats", conversations: 2 }]
    setIndexMeta(db, "left_out", JSON.stringify({ conversations: 2, folders, unreadable: [] }))

    expect(leftOutLines(leftOutOf(db).leftOut!)).toEqual([
      "left out: 2 conversations that aren't in this index: codex/*/chats 2",
    ])
  })

  test("without an answer from ag every program is named as not read, and the stock home is still counted", async () => {
    holds(`agy:${born(1)}`)
    const reason = "ag transcript roots did not answer in 5000 ms"
    const profileRoots = { roots: [], failures: [{ provider: "*", reason }] }
    const nothingFound = {
      conversations: 0,
      folders: [],
      onPurpose: 0,
      uncounted: [],
      unreadable: [{ folder: "all programs", reason }],
    }

    await rebuildIndex(db, { incremental: true, profileRoots })
    expect(leftOutOf(db)).toEqual({ leftOut: nothingFound })

    transcript(join(claudeDir, "retired-agents"), "dev-9", born(0), "moved away")
    await rebuildIndex(db, { incremental: true, profileRoots })
    expect(leftOutOf(db)).toEqual({
      leftOut: {
        ...nothingFound,
        conversations: 1,
        folders: [{ folder: "claude/retired-agents/dev-9", conversations: 1 }],
      },
    })
    expect(leftOutLines(leftOutOf(db).leftOut!)[0]).toBe(`left out: all programs, not read (${reason})`)
  })

  test("a run Muse started for a reminder isn't counted as a conversation left out, its helper is", () => {
    const muse = join(root, "muse")
    const begins = (at: string, prompt: string) => {
      mkdirSync(at, { recursive: true })
      writeFileSync(join(at, "session.jsonl"), JSON.stringify({ payload: { event: { prompt } } }) + "\n")
    }
    const main = join(muse, "sessions", "2026", "12", "11", born(1))
    begins(main, "You are a reminder observer for the main agent: what does this sentence do?")
    begins(join(main, "subagent", born(2)), "You are a reminder observer for the main agent. Watch it.")
    begins(join(main, "subagent", born(3)), "Read the three files and name their owners")
    const { conversations } = recordLeftOut(db, [{ provider: "muse", root: muse, holdsAccounts: false }], {
      since: 0,
      begun: Date.now() + 60_000,
      failures: [],
      tooOld: [],
      ignored: () => false,
    })
    expect(conversations).toBe(2)
  })

  test("an old conversation that was only touched is counted among the old ones when the list says how old it is", async () => {
    vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "")
    const [listed, unlisted] = [born(0), born(1)] as const
    const account = join(root, "profiles", "codex", "seat@example.org")
    const touched = transcript(account, "sessions", listed, "touched today")
    transcript(account, "chats", unlisted, "in no list")
    const key = `codex:${listed}`
    const long = {
      path: touched,
      sizeBytes: 1,
      mtimeMs: Date.now(),
      lastEventAtMs: Date.now() - WHOLE_FOR_MS - 60_000,
    }
    const list = [
      { kind: "schema", version: 1 },
      {
        kind: "session",
        provider: "codex",
        nativeId: listed,
        canonicalPath: touched,
        status: "canonical",
        key,
        copies: [{ ...long, account: null, decision: "canonical", key }],
      },
      { kind: "done", discovered: 1, canonical: 1, ambiguous: 0, stale: 0, invalid: 0 },
    ]
    const agBin = join(root, "ag")
    writeFileSync(agBin, `#!/bin/sh\ncat <<'END'\n${list.map((row) => JSON.stringify(row)).join("\n")}\nEND\n`, {
      mode: 0o755,
    })

    const run = await rebuildIndex(db, {
      incremental: true,
      agBin,
      profileRoots: {
        roots: [{ provider: "codex", root: join(root, "profiles", "codex"), exists: true, profiles: [] }],
        failures: [],
      },
    })

    expect(run.leftOut).toMatchObject({
      folders: [{ folder: "codex/*/chats", conversations: 1 }],
      older: [{ folder: "codex/*/sessions", conversations: 1 }],
    })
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
