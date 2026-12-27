/**
 * Keys and tokens stay out of the index, off the screen and away from the models (48752).
 *
 * @failure  A search printed a client secret that still worked. It stood in an old message, the index had taken it in
 *           as it was, and the agent that had searched kept it in its own record.
 * @level    l2 — the real command in its own process, a temp home, temp indexes on disk, a temp git repository. Every
 *           key is made up, and put together only while the test runs.
 * @consumer every `recall` search, index run, export, summary, session brief and prompt hook.
 * @reach    fs-walk <fixture-only: lists only this test's mkdtempSync folder>
 * @testonly none
 */
import { Database } from "bun:sqlite"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { parseGitLogs, searchCommits } from "../src/history/commits.ts"
import {
  closeDb,
  initSchema,
  insertMessage,
  insertWrite,
  updateSessionStatus,
  updateSessionTail,
  updateSessionTitle,
  upsertContent,
  upsertSession,
} from "../src/history/db.ts"
import { extractTranscriptMessages } from "../src/history/scanner.ts"
import { searchLiveSession } from "../src/history/search.ts"
import { openPromises } from "../src/lib/compact-note.ts"
import { scanSessionTranscript } from "../src/lib/extract.ts"
import { createMemorySeenStore, runInjectDelta } from "../src/lib/inject-core.ts"
import { hideKeys } from "../src/lib/keys.ts"
import { loadLlm } from "../src/lib/llm-backend.ts"
import { getCurrentSessionContextWithDiagnostics } from "../src/lib/session-context.ts"
import { makeKmVault } from "./helpers/km-vault.ts"
import { runRecallCli } from "./helpers/recall-cli.ts"

const digest = (name: string, as: "hex" | "base64"): string =>
  createHash("sha512")
    .update(name)
    .digest(as)
    .replace(/[^A-Za-z0-9]/gu, "")
const made = (name: string, start = "GOCSPX-", length = 28): string => start + digest(name, "base64").slice(0, length)
const block = (name: string): string => {
  const edge = (word: string): string => [`-----${word} PRIVATE`, "KEY-----"].join(" ")
  return [edge("BEGIN"), ...["1", "2", "3"].map((n) => made(name + n, "", 64)), edge("END")].join("\n")
}

/** Whether ten signs of the key in a row are left: half a key gives away half of it. */
const shows = (text: string, key: string): boolean => {
  const all = text.toLowerCase()
  const pieces = Array.from({ length: key.length - 9 }, (_, at) => key.slice(at, at + 10).toLowerCase())
  return pieces.some((piece) => all.includes(piece))
}
const words = (length: number): string => "word ".repeat(length / 5)

let root: string
const file = (path: string, text: string): string => {
  const at = join(root, path)
  mkdirSync(dirname(at), { recursive: true })
  writeFileSync(at, text, { mode: 0o600 })
  return at
}
const SESSION = "0199b3f2-6d11-7c52-9f3a-5b8e2f1c4d70"
const lines = (...records: object[]): string =>
  records
    .map((record) => `${JSON.stringify({ sessionId: SESSION, timestamp: new Date().toISOString(), ...record })}\n`)
    .join("")
const user = (text: string) => ({ type: "user", message: { content: [{ type: "text", text }] } })
const tool = (name: string, input: object) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id: "t1", name, input }] },
})
const openIndex = (): Database => {
  const db = new Database(file("index.db", ""))
  initSchema(db)
  return db
}
/** Everything the files of the index hold, freed pages and the write-ahead log included. */
const bytesOfIndex = (): string =>
  readdirSync(root)
    .filter((name) => name.startsWith("index.db"))
    .map((name) => readFileSync(join(root, name), "latin1"))
    .join("\n")

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "recall-keys-"))
  vi.stubEnv("HOME", root)
  vi.stubEnv("CLAUDE_DIR", undefined)
  vi.stubEnv("CLAUDE_SESSION_ID", undefined)
  vi.stubEnv("TRIBE_LLM_DIR", undefined)
  vi.stubEnv("RECALL_AGENT", "0")
  vi.stubEnv("RECALL_DB_PATH", join(root, "index.db"))
  vi.stubEnv("RECALL_PROFILE_ROOTS", "off")
  vi.stubEnv("RECALL_SKIP_PROVIDER_TRANSCRIPTS", "1")
})
afterEach(() => {
  closeDb()
  vi.unstubAllEnvs()
  safeRemoveSync(root, { within: realpathSync(tmpdir()) })
})

describe("what counts as a key", () => {
  const SIGNED = ["eyJ", ".eyJ", "."].map((start) => made(start, start, 60)).join("")
  const KEYS: readonly (readonly [kind: string, key: string, left?: string])[] = [
    ["anthropic", made("a", "sk-ant-", 40)],
    ["openai", made("a", "sk-", 40)],
    ["openai-prefixed", made("a", "sk-proj-", 40)],
    ["xai", made("a", "xai-", 40)],
    ["aws-akia", made("a", "AKIA", 16).toUpperCase()],
    ["github-pat", made("a", "ghp_", 36)],
    ["a fine-grained GitHub token", made("a", "github_pat_", 22) + made("b", "_", 59), "«REDACTED:github-pat»"],
    ["github-app", `ghs_1234567_${SIGNED}`],
    ["a signed GitHub token that is cut off", `ghs_1234567_${SIGNED.slice(0, 50)}`, "«REDACTED:github-app»"],
    ["a signed GitHub token without a number", `ghu_${SIGNED}`, "«REDACTED:github-app»"],
    [
      "a signed token broken over lines",
      `ghs_1234567_${SIGNED}`.replace(/.{80}/g, "$&\n"),
      "«REDACTED:github-app»«REDACTED:broken-key»",
    ],
    [
      "a key, but not the file's name on the next line",
      `${made("a", "ghp_", 36)}\nconfig2.example.json`,
      "«REDACTED:github-pat»\nconfig2.example.json",
    ],
    ["slack", made("a", "xoxb-", 24)],
    ["google-api", made("a", "AIza", 35)],
    ["openrouter", `sk-or-v1-${digest("a", "hex").slice(0, 64)}`],
    ["workos", made("a", "sk_live_", 30)],
    ["google-oauth", made("a")],
    ["private-key", block("a")],
    ["private-key-open", block("a").split("\n").slice(0, -1).join("\n")],
    ["private-key-encoded", Buffer.from(block("a")).toString("base64")],
    ["packed-env", made("a", "DIRENV_DIFF=eJ", 60), "DIRENV_DIFF=«REDACTED:packed-env»"],
    ["jwt", ["eyJ", ".eyJ", "."].map((start) => made(start, start, 40)).join("")],
    ["telegram-bot", made("a", "1234567890:AA", 33)],
    ["authorization", made("a", "Authorization: Bearer ", 43), "Authorization: Bearer «REDACTED:authorization»"],
    [
      "a name with its password",
      `Authorization: Basic ${Buffer.from(made("a", "user:", 12)).toString("base64")}`,
      "Authorization: Basic «REDACTED:authorization»",
    ],
    [
      "cookie",
      `Cookie: a=1; seal=Fe26.2*1*${made("b", "", 80).repeat(4)}; ${made("a", "app_session=", 43)}`,
      "Cookie: a=1; seal=«REDACTED:cookie»; app_session=«REDACTED:cookie»",
    ],
    [
      "a stored cookie",
      `{"cookies":[{"name":"app_session","value":"${made("a", "", 43)}"}]}`,
      '{"cookies":[{"name":"app_session","value":"«REDACTED:cookie»"}]}',
    ],
    [
      "a sign-in without the word cookie",
      `C='${made("a", "app_session=", 43)}' {'name': 'app_session', 'value': '${made("b", "", 43)}'}`,
      "C='app_session=«REDACTED:cookie»' {'name': 'app_session', 'value': '«REDACTED:cookie»'}",
    ],
    [
      "what curl sends along",
      `curl -s -b "a=1; ${made("a", "who=", 43)}" https://a.invalid/`,
      'curl -s -b "a=1; who=«REDACTED:cookie»" https://a.invalid/',
    ],
    ["named-secret", made("a", "SOME_TOKEN=", 24), "SOME_TOKEN=«REDACTED:named-secret»"],
    ["named-key", made("a", "SIGNING_KEY: ", 40), "SIGNING_KEY: «REDACTED:named-key»"],
    ["a name in small letters", made("a", "?page=2&access_token=", 24), "?page=2&access_token=«REDACTED:named-secret»"],
    ["broken-key", `${made("a", "sk-ant-", 40)}\n${made("b", "", 30)}`, "«REDACTED:anthropic»«REDACTED:broken-key»"],
    [
      "a hex number behind a name that says secret",
      `{"API_KEY": "${digest("a", "hex").slice(0, 32)}", clientSecret: '${digest("b", "hex").slice(0, 40)}'}`,
      `{"API_KEY": "«REDACTED:named-secret»", clientSecret: '«REDACTED:named-secret»'}`,
    ],
  ]

  test.each(KEYS)("%s: hidden, and the text around it stays, as JSON too", (kind, key, left) => {
    const said = `before it ${key}\nafter it`
    const hidden = `before it ${left ?? `«REDACTED:${kind}»`}\nafter it`

    expect(hideKeys(said)).toBe(hidden)
    expect(JSON.parse(hideKeys(JSON.stringify({ said })))).toEqual({ said: hidden })
  })

  test.each([
    ["ids", `${digest("a", "hex").slice(0, 40)} (#48752), message f7de9887-231a-4495-b2ea-94a295d56aba, 1798307087808`],
    ["checksums", `sha512-${digest("a", "base64")}== ${digest("a", "hex").slice(0, 64)}`],
    ["a commit id or checksum behind KEY", `CACHE_KEY=${digest("a", "hex").slice(0, 40)}`],
    ["one in capitals", `BLOB_KEY: ${digest("a", "hex").slice(0, 64).toUpperCase()}`],
    ["a ULID or UUID behind KEY", "ROW_KEY=01JFZ8Q2W3E4R5T6Y7V8B9N0MK EVENT_KEY=f7de9887-231a-4495-b2ea-94a295d56aba"],
    [
      "what a name says about a token",
      `TOKEN_SHA256=${digest("a", "hex").slice(0, 64)} API_KEY_ID=${made("a", "", 24)}`,
    ],
    ["paths", "API_KEY=/run/secrets/app-key.json SIGNING_KEY=../keys/id_ed25519.2026.pub TOKEN_FILE=./token-2026.txt"],
    ["values made of words, and dates", "VIEW_SECRET=a-made-up-secret-for-this-test-1 TOKEN=2026-12-26T09:45:37.000Z"],
    [
      "names that begin like a GitHub token",
      ["gh", "s_installation_token_refresh_interval_ms github", "_pat_permissions_for_all_repositories"].join(""),
    ],
    ["names alone", "process.env.SOME_API_KEY $SOME_TOKEN SOME_SECRET=${SOME_SECRET} sk-learn GOCSPX «REDACTED:slack»"],
    ["code", "const token = getUserIdForKeyAtIdx(row, 2); apiKey: options.apiKeyFor2026.value, Bearer ${token}"],
    ["keys that say they are made up", `${made("a", "GOCSPX-EXAMPLE-")} ${made("a", "sk-ant-FAKE-")}`],
    ["a session's id", "--session=ses_3f2bAbCdEf4567GhIjKl cookie: room=room_01JFZ8Q2W3E4R5T6Y7V8B9N0MK"],
    [
      "a link to a conversation",
      `Claude-Session=https://a.invalid/code/${made("a", "session_01", 22)} https://a.invalid/?${made("a", "session=", 43)}`,
    ],
    [
      "what stands near a cookie",
      `Cookie: sha=${digest("a", "hex").slice(0, 40)}; open https://a.invalid/b?${made("a", "next=")}\n${made("a", "STATE=")}`,
    ],
    [
      "a path beside a cookie",
      "COOKIE=$(cat cookie) BROWSER=/nix/store/3f2bab7c9d1e5k8m2n4p6q7r9s1t3v5w-browser/bin/b",
    ],
    ["a picture", `{"type":"image","data":"${made("a", "", 80).repeat(3)}${made("b", "AKIA", 20).toUpperCase()}"}`],
  ])("%s: stays letter for letter", (_what, said) => {
    expect(hideKeys(said)).toBe(said)
    expect(hideKeys(JSON.stringify({ said }))).toBe(JSON.stringify({ said }))
  })
})

test("a key is hidden in JSON that was packed five times", () => {
  let said = `{"SOME_TOKEN":"${made("a", "", 24)}"}`
  for (let times = 0; times < 5; times++) said = JSON.stringify(said)
  expect(shows(hideKeys(said), made("a", "", 24))).toBe(false)
})

const HEADER = block("a").split("\n")[0]!
test("a private key is hidden behind one that ends in its head", () => {
  const broken = `${HEADER}${"\na: b".repeat(30)}\n`
  expect(hideKeys(broken + block("b"))).toBe(`${broken}«REDACTED:private-key»`)
})

test.each([
  ["backslashes", `KEY ${"\\".repeat(500_000)}`],
  ["backslashes behind a private key's first line", HEADER + "\\".repeat(500_000)],
  ["names without a value", "A_KEY=".repeat(80_000)],
])("the search for keys ends soon in a text of %s", (_what, said) => {
  const from = performance.now()
  expect(hideKeys(said)).toBe(said)
  expect(performance.now() - from).toBeLessThan(10_000)
})

test("nothing of a key gets into the index, and the words beside it are found", () => {
  const db = openIndex()
  for (const id of ["a", "b", "c", "d", "e"]) upsertSession(db, id, "/p", `/p/${id}.jsonl`, 1, 1, 1)
  const doors: Record<string, (text: string) => void> = {
    "a conversation's title": (text) => upsertSession(db, "a", "/p", "/p/a.jsonl", 1, 1, 1, text),
    "a title given later": (text) => updateSessionTitle(db, "b", text),
    "why a file couldn't be read": (text) => {
      upsertSession(db, "c", "/p", "/p/c.jsonl", 1, 1, 1, null, { failureReason: text })
    },
    "why it couldn't be read later": (text) => {
      updateSessionStatus(db, "d", "stale-unreadable", { failureReason: text })
    },
    "a line that was skipped": (text) => {
      updateSessionTail(db, "e", 1, "f", 1, 1, 1, 1, null, null, { failureReason: text, failureTime: 1 })
    },
    "a message": (text) => insertMessage(db, "1", "a", "user", text, null, null, 1),
    "the paths of a tool": (text) => insertMessage(db, "2", "a", "assistant", "x", "Read", text, 1),
    "a written file": (text) => {
      insertWrite(db, "a", "a.jsonl", "t", "2026-12-26T00:00:00.000Z", "/p/notes.env", "h", 1, text)
    },
    "a document's title": (text) => upsertContent(db, "doc", "1", "/p", text, "x", 1),
    "a document": (text) => upsertContent(db, "doc", "2", "/p", "x", text, 1),
  }
  for (const [door, write] of Object.entries(doors)) write(`before it ${made(door)} after it`)
  db.run("INSERT INTO index_meta (key, value) VALUES ('control', ?)", [made("control")])

  const found = db.prepare("SELECT content FROM messages_fts WHERE messages_fts MATCH 'content: before'").all()
  db.close()

  expect(found).toEqual([{ content: "before it «REDACTED:google-oauth» after it" }])
  const bytes = bytesOfIndex()
  expect([...Object.keys(doors), "control"].filter((door) => shows(bytes, made(door)))).toEqual(["control"])
})

describe("what the command prints", () => {
  test("no key, neither from an old row nor straight from a file", async () => {
    const keys = [made("old"), block("file")]
    const said = `${words(130)}needle before it ${keys[0]} after it`
    file(
      `.claude/projects/-p/${SESSION}.jsonl`,
      lines(
        user(said),
        tool("Write", { file_path: "/p/notes.env", content: said }),
        user(`${keys[1]}\nneedle before it`),
      ),
    )
    const out = join(root, "out")
    const env = { ...process.env, RECALL_SESSIONS_DIR: out, RECALL_REJECTED_DIR: out }

    const indexed = await runRecallCli(["index", "--incremental"], env)
    expect(indexed.stdout, indexed.stderr).toContain("3 messages from 1 session files")
    expect(keys.map((key) => shows(bytesOfIndex(), key))).toEqual([false, false])

    const db = new Database(join(root, "index.db"))
    db.run("UPDATE messages SET content = ? WHERE tool_name IS NULL", [said])
    db.run("UPDATE writes SET content = ?", [said])
    db.run("UPDATE sessions SET title = ?", [said])
    db.run(
      "INSERT INTO content (content_type, source_id, project_path, title, content, timestamp) VALUES ('doc', 'doc:/p:docs/a.md', '/p', 'a', ?, ?)",
      [said, Date.now()],
    )
    db.close()

    const asked = [
      ["needle"],
      ["needle", "--json"],
      ["needle", "--raw"],
      ["needle", "--raw", "--json"],
      ["need.e", "--grep"],
      ["need.e", "--grep", "--json"],
      ["sessions", SESSION],
      ["files", "--restore", "notes.env"],
      ["export", SESSION],
    ]
    const answers = await Promise.all(asked.map(async (argv) => ({ argv, ...(await runRecallCli(argv, env)) })))
    const exported = readdirSync(out).map((name) => readFileSync(join(out, name), "utf8"))

    expect(
      answers.map(({ argv, stdout, stderr }) => {
        const text = argv[0] === "export" ? exported.join("\n") : stdout
        return [argv.join(" "), text.includes("before it"), keys.some((key) => shows(text + stderr, key))]
      }),
    ).toEqual(asked.map((argv) => [argv.join(" "), true, false]))
  }, 30_000)

  test("an issue that holds a key is named, without an excerpt that may have cut the key in two", async () => {
    const key = made("issue")
    const text = `needle before it ${key} after it`
    file("hub/where.md", `# Where it lives\n${text}\n`)
    mkdirSync(join(root, ".km2"))
    const vault = await makeKmVault(join(root, ".km2"), [
      { id: "1", fsPath: "hub/where.md", title: "Where it lives", content: text },
    ])

    const { stdout, stderr } = await runRecallCli(["--vault-db", vault, "needle"], { ...process.env })

    expect(stdout).toContain("hub/where.md")
    expect(stdout).toContain("(no excerpt: something in this document looks like a key)")
    expect(shows(stdout + stderr, key)).toBe(false)
  })

  test("a commit's sentence is chosen after the key in it is hidden", async () => {
    const git = ["-C", root, "-c", "user.name=a", "-c", "user.email=a@b.invalid"]
    execFileSync("git", [...git, "init", "-q"])
    execFileSync("git", [
      ...git,
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      `fix: it\n\nThe needle broke on\n${block("a")}`,
    ])

    const { hits } = await searchCommits("needle", parseGitLogs(root), { limit: 1, timeoutMs: 20_000 })

    expect(hits.map((hit) => hit.snippet)).toEqual(["The needle broke on «REDACTED:private-key»"])
  })
})

describe("a text that is cut shows no half of a key", () => {
  const claude = (text: string): string => file(".claude/projects/-p/a.jsonl", lines(user(text)))
  const brief = (): string => {
    const { context } = getCurrentSessionContextWithDiagnostics({ cwdOverride: "/p", homeOverride: root })
    return context?.recentMessages ?? ""
  }
  const cuts: Record<string, (key: string) => string | null | undefined> = {
    "the end of a conversation": (key) => extractTranscriptMessages(claude(`${key}${words(11_980)}`)),
    "a daily summary": (key) => {
      const at = file(".claude/projects/-p/a.jsonl", lines(tool("Bash", { command: `${words(100)}${key}` })))
      const db = openIndex()
      upsertSession(db, "a", "/p", at, 1, 1, 1)
      db.close()
      return scanSessionTranscript("a")?.content
    },
    "the brief of a Claude session": (key) => {
      claude(`${words(1075)}${key}${words(100)}`)
      return brief()
    },
    "the brief of a Codex session": (key) => {
      const content = [{ type: "input_text", text: `${words(1075)}${key}${words(100)}` }]
      file(
        `.codex/sessions/${new Date().toISOString().slice(0, 10).replaceAll("-", "/")}/rollout-a.jsonl`,
        lines(
          { type: "session_meta", payload: { id: "a", cwd: "/p" } },
          { type: "response_item", payload: { type: "message", role: "user", content } },
        ),
      )
      return brief()
    },
    "the note before a cut": (key) => {
      const content = `TAKING 7ca3a7e9 · owner @a · ${words(75)}${key}`
      return openPromises([{ id: "1", to: "@b", ts: new Date().toISOString(), content }], Date.now())[0]
    },
    "a match in the running session": (key) => {
      vi.stubEnv("CLAUDE_SESSION_ID", "a")
      const said = { type: "assistant", message: { content: `${key}${words(80)}needle` } }
      file(`.claude/projects/${process.cwd().replaceAll("/", "-")}/a.jsonl`, lines(said))
      return searchLiveSession("needle", 1)[0]?.snippet
    },
  }

  test.each(Object.entries(cuts))("%s", (name, read) => {
    const text = read(made(name)) ?? ""

    expect([text.includes("word word"), shows(text, made(name))]).toEqual([true, false])
  })

  test.each([
    ["the notes", "MEMORY.md", 5_000],
    [
      "an older summary",
      `session-summaries/${createHash("sha256").update(SESSION).digest("hex").slice(0, 32)}.md`,
      40_000,
    ],
  ])("the day's summary, with %s cut inside a long token", async (_what, name, length) => {
    const part = made("part", "", 80)
    file(`.claude/projects/-p/memory/${name}`, `before it eyJ${part}.eyJ${part.repeat(length / 80)}.${part}`)
    const at = file(`.claude/projects/-p/${SESSION}.jsonl`, lines(user(words(6_000))))
    const now = new Date()
    const day = now.toLocaleDateString("sv")
    const db = openIndex()
    upsertSession(db, SESSION, "/p", at, 1, now.getTime(), 1)
    db.close()
    useEcho()

    const { stderr } = await runRecallCli(["summarize", day], { ...process.env, CLAUDE_PROJECT_DIR: "/p" })

    const summary = readFileSync(join(root, `.claude/projects/-p/memory/sessions/${day}.md`), "utf8")
    expect([summary.includes("before it"), shows(summary, part)], stderr).toEqual([true, false])
  })
})

/** Stands in for the model: it answers with what it was asked. */
const useEcho = (): void => {
  file(
    "index.ts",
    `const none = () => undefined
     export const queryModel = async ({ question, systemPrompt }) => ({ response: { content: systemPrompt + question } })
     export const resolveQueryRoute = () => ({ kind: "local" })
     export const getCheapModels = () => [{ provider: "p", modelId: "m" }]
     export const selectModels = ({ candidates }) => ({ selected: candidates, excluded: [] })
     export {
       none as getModel, none as getCheapModel, none as resolveResponseCost, none as aggregateCosts, none as averageCost,
       none as formatCostColumns, none as serializeCost, none as deserializeCost, none as isProviderAvailable,
       none as createProviderObservationStore, none as readProviderAvailability, none as describeDispatchFailure,
     }`,
  )
  vi.stubEnv("TRIBE_LLM_DIR", root)
  vi.stubEnv("RECALL_LLM_DENY_PROVIDERS", "")
}

describe("what is handed on", () => {
  test("a model is asked without the key", async () => {
    useEcho()
    const llm = await loadLlm()

    const answer = await llm?.queryModel({
      model: { provider: "p", modelId: "m" },
      systemPrompt: `system ${made("system")} `,
      question: `question ${made("question")}`,
    } as never)

    expect(answer?.response.content).toBe("system «REDACTED:google-oauth» question «REDACTED:google-oauth»")
  })

  test("the search before a prompt is asked without the key, and hands none to the agent", async () => {
    const asked: string[] = []
    const row = { type: "message", sessionId: "b", sessionTitle: null, timestamp: 0, rank: -20 }
    const recall = async (query: string) => {
      asked.push(query)
      return { results: [{ ...row, snippet: `the words before it ${made("row")} and after it` }] }
    }

    const answer = await runInjectDelta(
      `why does src/lib/keys.ts show ${made("prompt")} tonight?`,
      createMemorySeenStore(),
      { vaultDb: null, deps: { recall: recall as never, deriveVaultAnchor: () => null } },
    )

    expect(asked).toEqual(["why does src/lib/keys.ts show «REDACTED:google-oauth» tonight?"])
    const given = answer.skipped ? "" : answer.additionalContext
    expect([given.includes("the words before it"), shows(given, made("row"))]).toEqual([true, false])
  })

  const call = (file: string, what: string, input = "", env: NodeJS.ProcessEnv = {}): string => {
    const from = JSON.stringify(fileURLToPath(new URL(`../src/lib/${file}`, import.meta.url)))
    const child = spawnSync(process.execPath, ["-e", `const at = await import(${from}); ${what}`], {
      input,
      encoding: "utf8",
      env: { ...process.env, ...env },
    })
    return child.stdout + child.stderr
  }

  test("a trace that stays on the disk holds no key", () => {
    const query = JSON.stringify(`why does it show ${made("trace")}`)

    call("trace.ts", `at.writeTrace({ query: ${query} })`, "", { RECALL_AGENT_TRACE: "1" })

    const folder = join(root, ".claude/recall-traces")
    const written = readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8"))
    expect(written.map((text) => [text.includes("why does"), shows(text, made("trace"))])).toEqual([[true, false]])
  })

  test("the prompt hook writes no key, neither into its log nor to its caller", () => {
    openIndex().close()
    const log = join(root, "hook.jsonl")
    const prompt = `why does src/lib/keys.ts show ${made("hook")}`
    const said = [JSON.stringify({ prompt, session_id: "a", cwd: root }), `no JSON ${made("hook")}`].map((input) =>
      call("hooks.ts", "at.cmdHook()", input, { INJECTION_DEBUG_LOG: log, LOG_LEVEL: "info" }),
    )

    const written = readFileSync(log, "utf8")
    expect([written.includes("why does"), said[1]?.includes("no JSON")]).toEqual([true, true])
    expect([written, ...said].map((text) => shows(text, made("hook")))).toEqual([false, false, false])
  }, 20_000)
})
