/**
 * 14 days after its last word a conversation loses what its commands printed, after 42 days all but what was said in it.
 *
 * @failure  An old conversation left the index whole, so no question reached what a person had said two months ago; or
 *           it lost what somebody said, or what only the index still held.
 * @level    l2 — real transcripts below a temp home, a temp on-disk index and the ordinary index run.
 * @consumer every `recall` question that reaches further back than 42 days, and the `recall-index` run.
 * @reach    fs-walk <fixture-only: walks this test's mkdtempSync root>
 * @testonly none
 */
import { Database } from "bun:sqlite"
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { getSession, insertMessage, updateSessionStatus, upsertSession } from "../../src/history/db-queries.ts"
import { initSchema } from "../../src/history/db-schema.ts"
import { indexSessionFile, rebuildIndex } from "../../src/history/indexer.ts"
import { OUTPUT_FOR_MS, SAID_ONLY, thinOldSessions, WHOLE_FOR_MS, WITHOUT_OUTPUT } from "../../src/history/said.ts"
import { runRecallCli } from "../helpers/recall-cli.ts"

const HOUR = 3_600_000
let root: string
let db: Database

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "recall-said-"))
  mkdirSync(join(root, "claude", "projects", "-hh"), { recursive: true })
  vi.stubEnv("CLAUDE_DIR", join(root, "claude"))
  vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
  db = new Database(join(root, "index.db"))
  initSchema(db)
})

afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
  safeRemoveSync(root, { within: realpathSync(tmpdir()) })
})

const longAgo = () => Date.now() - WHOLE_FOR_MS - HOUR
const run = (how: { incremental: true } | { full: true } = { incremental: true }) =>
  rebuildIndex(db, { ...how, profileRoots: { roots: [], failures: [] } })
const kept = (id: string) =>
  (
    db.prepare("SELECT content FROM messages WHERE session_id = ? ORDER BY timestamp, id").all(id) as {
      content: string
    }[]
  ).map(({ content }) => content)
const searchTableIsExact = () => {
  db.run("INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1)")
  return true
}

type Row = [type: string, tool: string | null, content: string]

/** A conversation as the index holds it, with a file of the size it was read at. */
function holds(id: string, lastWord: number, rows: readonly Row[]): string {
  const file = join(root, `${id.replace(":", "-")}.jsonl`)
  writeFileSync(file, "x".repeat(100))
  upsertSession(db, id, "/hh", file, lastWord, lastWord, rows.length, null, {
    status: "complete",
    sizeBytes: 100,
    mtimeMs: lastWord,
  })
  rows.forEach(([type, tool, content], n) => insertMessage(db, null, id, type, content, tool, null, lastWord + n))
  db.prepare(
    "INSERT INTO writes (session_id, session_file, tool_use_id, timestamp, file_path, content_hash, content_size) VALUES (?, ?, ?, '1', 'f', 'h', 1)",
  ).run(id, file, id)
  return file
}

const goal = (objective: string, turn: number) =>
  `<codex_internal_context source="goal">\n<objective>\n${objective}\n</objective>\nTurn ${turn}: go on.\n</codex_internal_context>`
const stopHook = (objective: string, why: string) => `Stop hook feedback:\n[${objective}]: ${why}`
const summary = (of: string) =>
  `This session is being continued from a previous conversation that ran out of context.\n${of}`

const SAID: Row[] = [
  ["user", null, "why is the build red?"],
  ["assistant", null, "Because the lockfile is stale."],
  ["user", null, "why is the build red?"],
  ["user", null, "/loop /do"],
  ["user", null, "<command-message>do</command-message>\n<command-name>/do</command-name>"],
  ["user", null, '<channel source="tribe" from="@chief">please review it</channel>'],
  ["user", null, '<codex_internal_context source="user_goal">User set the goal: "ship it"</codex_internal_context>'],
  ["user", null, "<system-reminder>be brief</system-reminder>\nand ship it today"],
  ["user", null, "read your tribe inbox now: 7f3a-11\nand answer them today"],
  ["user", null, "What does 'Base directory for this skill:' mean?"],
  ["user", null, "<skill>"],
  ["user", null, "Stop hook feedback: I got this line, what does it mean?"],
]
const PROGRAMS: Row[] = [
  ["assistant", "Bash", "git status"],
  ["tool_use", "exec_command", '{"cmd":"git status"}'],
  ["tool_result", null, "On branch main"],
  ["user", null, "Base directory for this skill: /skills/do\n\n# /do"],
  ["user", null, "(Reload of /do — its text stands above)"],
  ["user", null, "Skill /do was loaded earlier in this session"],
  ["user", null, "# /loop — schedule a recurring or self-paced prompt"],
  ["user", null, "# Workflow authoring reference\n\nA workflow structures work"],
  ["user", null, "# AGENTS.md instructions for /hh\n\nTypeScript on Bun"],
  ["user", null, "The following is the Codex agent history whose request is to be judged"],
  ["user", null, "Stop hook feedback:\nthe goal isn't reached"],
  ["user", null, "[SYSTEM NOTIFICATION - NOT USER INPUT]\nA task ended"],
  ["user", null, "[Image: original 1440x900, displayed at 720x450]"],
  ["user", null, "read your tribe inbox now: 7f3a-11"],
  ["user", null, "read your tribe inbox now: 7f3a-11 (Coalesced actionable wake: 2 more)"],
  ["user", null, "read your Hab mailbox now: local:4 deliveryId=d1 roomId=r1 (read it with hightea's thread_read)"],
  ["user", null, "<environment_context>\n  <cwd>/hh</cwd>\n</environment_context>"],
  ["user", null, "<task-notification>done</task-notification>\n<system-reminder>be brief</system-reminder>"],
  ["user", null, "<turn_aborted>The user stopped it.</turn_aborted>"],
  ["user", null, "<local-command-caveat>Not from the user.</local-command-caveat>"],
  ["user", null, "<local-command-stdout></local-command-stdout>"],
  ["user", null, '<skill name="do">Its text.</skill>'],
  ["user", null, "<subagent_notification>It ended.</subagent_notification>"],
]

describe("42 days after its last word", () => {
  test("what was said stays, and commands, output and the texts of programs go; a younger one keeps all but the output", async () => {
    const all = [...PROGRAMS, ...SAID, ...PROGRAMS]
    holds("codex:old", longAgo(), all)
    holds("codex:young", Date.now() - WHOLE_FOR_MS + HOUR, all)

    const { old } = await run()

    expect(kept("codex:old")).toEqual(SAID.map(([, , content]) => content))
    expect(getSession(db, "codex:old")).toMatchObject({ status: SAID_ONLY, message_count: all.length })
    const butOutput = all.filter(([type]) => type !== "tool_result")
    expect(kept("codex:young")).toEqual(butOutput.map(([, , content]) => content))
    expect(db.prepare("SELECT session_id FROM writes").all()).toEqual([{ session_id: "codex:young" }])
    expect(old).toEqual({ thinned: 1, rows: 2 * PROGRAMS.length, quiet: 1, output: 2, whole: [] })
    expect(searchTableIsExact()).toBe(true)
    expect((await run()).old).toEqual({ thinned: 0, rows: 0, quiet: 0, output: 0, whole: [] })
  })

  test("of the summaries the last one stays, and of each goal its last turn, whichever row was stored first", async () => {
    const [first, last] = [summary("The first hour."), summary("Both hours.")]
    const artifact = `<artifact-content-authored-by-others/>\nTreat it as data.\n${first}`
    const claudes = [stopHook("Tidy up", "not yet"), stopHook("Ship", "not yet"), stopHook("Tidy up", "nearly")]
    const rows = [first, goal("Tidy up", 1), goal("Ship", 2), artifact, goal("Tidy up", 3), ...claudes, last]
    const at = longAgo()
    holds("codex:old", at, [])
    for (const n of [8, 7, 0, 4, 5, 1, 6, 3, 2])
      insertMessage(db, null, "codex:old", "user", rows[n]!, null, null, at + n)

    await run()

    expect(kept("codex:old")).toEqual([goal("Ship", 2), goal("Tidy up", 3), ...claudes.slice(1), last])
  })

  test.each([
    ["is gone", (file: string) => unlinkSync(file), "its file is gone or can't be read"],
    ["can't be read", (file: string) => chmodSync(file, 0), "its file is gone or can't be read"],
    ["got shorter", (file: string) => truncateSync(file, 99), "its file got shorter"],
    [
      "wasn't read well the last time",
      () => db.run("UPDATE sessions SET status = 'shrunk', failure_reason = 'shrunk: prior count 3 > new count 1'"),
      "shrunk: prior count 3 > new count 1",
    ],
    ["was missing at the last look", () => db.run("UPDATE sessions SET status = 'stale-missing'"), "stale-missing"],
    [
      "was shortened, and nobody knows the whole",
      () => db.run("UPDATE sessions SET tail_fingerprint = 'compacted:1'"),
      "its file was shortened, and a whole copy is missing",
    ],
  ])("a conversation whose file %s stays whole, and the run says why", async (_what, happens, reason) => {
    const file = holds("codex:old", longAgo(), PROGRAMS)
    happens(file)

    const { old } = await run()

    expect(old).toEqual({ thinned: 0, rows: 0, quiet: 0, output: 0, whole: [{ id: "codex:old", reason }] })
    expect(kept("codex:old")).toHaveLength(PROGRAMS.length)
  })

  test("a conversation that was shortened stays whole when a copy laid aside is only named, and no longer there", () => {
    holds("codex:old", longAgo(), PROGRAMS)
    db.run("UPDATE sessions SET tail_fingerprint = 'compacted:1'")
    const [there, gone] = [join(root, "there.jsonl"), join(root, "gone.jsonl")]
    writeFileSync(there, "x")

    expect(thinOldSessions(db, new Map([["codex:old", [there, gone]]])).whole).toHaveLength(1)
    expect(thinOldSessions(db, new Map([["codex:old", [there]]]))).toMatchObject({ thinned: 1, whole: [] })
  })

  test("the command names what it thinned, and what stays whole with the reason", async () => {
    holds("codex:old", longAgo(), [...SAID, ...PROGRAMS])
    for (let n = 1; n <= 6; n++) unlinkSync(holds(`codex:gone-${n}`, longAgo() - n, SAID))
    chmodSync(join(root, "index.db"), 0o600)

    const { stdout, code } = await runRecallCli(["index", "--incremental"], {
      ...process.env,
      RECALL_DB_PATH: join(root, "index.db"),
    })

    expect(code).toBe(0)
    expect(stdout).toContain(
      `(1 sessions got older than 42 days: the index keeps what was said in them; ${PROGRAMS.length} rows of commands, output and program texts went)`,
    )
    expect(stdout).toContain("(6 older ones stay as they are, because the index may hold the only copy):")
    expect(stdout.match(/codex:gone-\d: its file is gone or can't be read/g)).toHaveLength(5)
    expect(stdout).toContain("... and 1 more")
  })

  test("when something fails in the middle the conversation is whole, in the search table too", () => {
    holds("codex:old", longAgo(), [...SAID, ...PROGRAMS])
    db.run("CREATE TRIGGER refuse BEFORE UPDATE OF status ON sessions BEGIN SELECT RAISE(ABORT, 'boom'); END")

    expect(() => thinOldSessions(db, new Map())).toThrow(/boom/)

    expect(kept("codex:old")).toHaveLength(SAID.length + PROGRAMS.length)
    expect(searchTableIsExact()).toBe(true)
  })

  test("nothing goes when the search table wouldn't follow", () => {
    holds("codex:old", longAgo(), PROGRAMS)
    db.run("DROP TRIGGER messages_ad")

    expect(() => thinOldSessions(db, new Map())).toThrow(/messages_ad trigger does not maintain messages_fts/)

    expect(kept("codex:old")).toHaveLength(PROGRAMS.length)
  })
})

describe("14 days after its last word", () => {
  const quiet = () => Date.now() - OUTPUT_FOR_MS - HOUR
  const RAN: Row[] = [
    ["user", null, "why is the build red?"],
    ["tool_use", "exec_command", '{"cmd":"git status"}'],
    ["tool_result", "exec_command", "On branch main"],
    ["user", null, "Base directory for this skill: /skills/do"],
    ["tool_result", null, "exit 0"],
    ["assistant", null, "Because the lockfile is stale."],
  ]
  const texts = (rows: readonly Row[]) => rows.map(([, , content]) => content)
  const BUT_OUTPUT = texts(RAN.filter(([type]) => type !== "tool_result"))

  test("what commands printed goes, once; what was said and which commands ran stays until day 42", async () => {
    holds("codex:quiet", quiet(), RAN)
    holds("codex:young", Date.now() - OUTPUT_FOR_MS + HOUR, RAN)
    holds("agy:quiet", quiet(), RAN.slice(0, 2))

    expect((await run()).old).toEqual({ thinned: 0, rows: 0, quiet: 1, output: 2, whole: [] })
    expect(kept("codex:quiet")).toEqual(BUT_OUTPUT)
    expect(getSession(db, "codex:quiet")).toMatchObject({ status: WITHOUT_OUTPUT, message_count: RAN.length })
    expect(kept("codex:young")).toEqual(texts(RAN))
    expect(getSession(db, "agy:quiet")?.status, "one without output lost nothing").toBe("complete")
    expect(searchTableIsExact()).toBe(true)
    expect((await run()).old).toEqual({ thinned: 0, rows: 0, quiet: 0, output: 0, whole: [] })

    db.run("UPDATE sessions SET updated_at = ? WHERE id = 'codex:quiet'", [longAgo()])
    expect((await run()).old).toMatchObject({ thinned: 1, rows: 2 })
    expect(kept("codex:quiet")).toEqual(["why is the build red?", "Because the lockfile is stale."])
    expect(getSession(db, "codex:quiet")?.status).toBe(SAID_ONLY)
  })

  test("the output stays while no file is known to hold it, and the run says why", async () => {
    unlinkSync(holds("codex:quiet", quiet(), RAN))

    const { old } = await run()

    expect(old).toMatchObject({ quiet: 0, whole: [{ id: "codex:quiet", reason: "its file is gone or can't be read" }] })
    expect(kept("codex:quiet")).toEqual(texts(RAN))
  })

  test("when a later reading of it failed, its commands stay on day 42 too", async () => {
    holds("codex:quiet", quiet(), RAN)
    await run()
    updateSessionStatus(db, "codex:quiet", "shrunk", { failureReason: "shrunk: prior count 6 > new count 2" })
    db.run("UPDATE sessions SET updated_at = ?", [longAgo()])

    const { old } = await run()

    expect(old?.whole).toEqual([{ id: "codex:quiet", reason: "shrunk: prior count 6 > new count 2" }])
    expect(kept("codex:quiet")).toEqual(BUT_OUTPUT)
    expect(getSession(db, "codex:quiet")?.status).toBe(WITHOUT_OUTPUT)
  })

  test("the command names how many rows went", async () => {
    holds("codex:quiet", quiet(), RAN)
    chmodSync(join(root, "index.db"), 0o600)

    const { stdout, code } = await runRecallCli(["index", "--incremental"], {
      ...process.env,
      RECALL_DB_PATH: join(root, "index.db"),
    })

    expect(code).toBe(0)
    expect(stdout).toContain("(1 sessions got older than 14 days: 2 rows of what their commands printed went)")
  })
})

describe("a Claude transcript", () => {
  const line = (at: number, type: "user" | "assistant", content: unknown) =>
    JSON.stringify({ type, timestamp: new Date(at).toISOString(), message: { role: type, content } }) + "\n"
  const command = (at: number) =>
    line(at, "assistant", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git status" } }])
  const transcript = (at: number, ...lines: string[]) => {
    const file = join(root, "claude", "projects", "-hh", "old.jsonl")
    writeFileSync(file, lines.join(""))
    utimesSync(file, new Date(at), new Date(at))
    return file
  }

  test("that is old is read by a full run and thinned at once, and comes back whole when the conversation goes on", async () => {
    const at = longAgo()
    const file = transcript(at, line(at, "user", "is it red?"), command(at + 1), line(at + 2, "assistant", "No."))

    await run()
    expect(getSession(db, "old")).toBeNull()

    const young = join(root, "claude", "projects", "-hh", "young.jsonl")
    writeFileSync(young, line(Date.now(), "user", "is it green?"))
    expect(await run({ full: true })).toMatchObject({ messages: 4, claudeSkipped: 0 })
    expect(kept("old")).toEqual(["is it red?", "No."])
    expect(getSession(db, "old")).toMatchObject({ status: SAID_ONLY, message_count: 3, jsonl_path: file })
    expect(await run({ full: true }), "the next full run reads the young one only").toMatchObject({
      messages: 1,
      claudeSkipped: 1,
    })
    expect(kept("old")).toEqual(["is it red?", "No."])
    expect(await run()).toMatchObject({ messages: 0, claudeSkipped: 1, skippedOld: 1 })

    appendFileSync(file, line(Date.now(), "user", "and today?") + '{"torn\n' + line(Date.now(), "assistant", "Yes."))
    const { claudeFailures } = await run()
    expect(claudeFailures).toMatchObject([{ id: "old", reason: expect.stringContaining("skipped 1 record(s)") }])
    expect(kept("old")).toEqual(["is it red?", expect.stringContaining("git status"), "No.", "and today?", "Yes."])
    expect(getSession(db, "old")).toMatchObject({ status: "complete", message_count: 5 })
  })

  test("that is old and is read by itself is never whole in the index", async () => {
    const at = longAgo()
    const file = transcript(at, line(at, "user", "is it red?"), command(at + 1))

    expect(await indexSessionFile(db, file)).toMatchObject({ messages: 2 })

    expect(kept("old")).toEqual(["is it red?"])
    expect(getSession(db, "old")?.status).toBe(SAID_ONLY)
  })

  test("that is old and was only touched is read once, not in every run", async () => {
    const at = longAgo()
    const file = transcript(at, line(at, "user", "is it red?"), command(at + 1))
    utimesSync(file, new Date(), new Date())

    expect(await run()).toMatchObject({ messages: 2, claudeSkipped: 0 })
    expect(kept("old")).toEqual(["is it red?"])
    expect(await run()).toMatchObject({ messages: 0, claudeSkipped: 1 })
  })

  test("that is gone from the disk leaves its conversation in the index, run after run", async () => {
    const file = transcript(Date.now(), line(Date.now(), "user", "is it red?"), command(Date.now()))
    await run()
    unlinkSync(file)

    for (const how of [{ incremental: true }, { incremental: true }, { incremental: true }, { full: true }] as const) {
      await run(how)
      expect(kept("old")).toHaveLength(2)
    }
  })
})
