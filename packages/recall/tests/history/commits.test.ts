/**
 * The commit messages a question searches (45128): read live from each repository the call line names.
 *
 * @failure  Why a line of code was changed stood only in its commit message, and no search looked there. A repository
 *           that didn't answer must never read like one that holds nothing.
 * @level    l2 — git runs for real, on a repository made in a temp folder.
 * @consumer every `recall` question asked with --git-logs.
 * @testonly none
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest"
import { askedWords, parseGitLogs, searchCommits } from "../../src/history/commits.ts"

const MESSAGES = [
  "fix(call): a paused call says it once\n\nIt stays away now. The box repeated what the pill\nalready showed.\n\nRefs: #48390",
  "docs: it in one picture\n\nA picture of the Pill and of the box.",
  "chore: pill pill pill",
  "Bind work to 48390\n\nRefs: 48390",
]

describe("the commit messages of the named repositories", () => {
  let root = ""
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "recall-commits-")))
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.name=a", "-c", "user.email=a@b.invalid", ...args])
    git("init", "-q", "-b", "main")
    for (const message of MESSAGES) git("commit", "-q", "--allow-empty", "-m", message)
    git("checkout", "-q", "--detach", "main~3")
    writeFileSync(join(root, "main"), "a file named like the branch")
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  afterAll(() => {
    safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
  })
  const asked = { limit: 5, timeoutMs: 20_000 }

  test("finds the reason below the subject, shows that sentence whole, and leaves out a commit that gives none", async () => {
    const { hits, searched, notSearched } = await searchCommits(
      "is the pill repeating it?",
      parseGitLogs(`app=${root}#main`),
      asked,
    )

    expect(hits.map(({ repository, subject, snippet }) => [repository, subject, snippet])).toEqual([
      ["app", "fix(call): a paused call says it once", "The box repeated what the pill already showed."],
      ["app", "docs: it in one picture", "A picture of the Pill and of the box."],
    ])
    expect([searched, notSearched]).toEqual([1, []])
  })

  test("an issue's number finds the commit that names it only in its last lines", async () => {
    const { hits } = await searchCommits("#48390", parseGitLogs(`${root}#main`), asked)

    expect(hits.map((hit) => hit.subject)).toEqual(["fix(call): a paused call says it once"])
  })

  test("without a ref it reads what is checked out", async () => {
    const { hits } = await searchCommits("a picture of the pill", parseGitLogs(root), asked)

    expect(hits.map((hit) => hit.subject)).toEqual(["fix(call): a paused call says it once"])
  })

  test("a repository without an answer is named with its reason, and the others still answer", async () => {
    const written = join(root, "written")
    const logs = parseGitLogs(`gone=${join(root, "gone")},bad=${root}#--output=${written},app=${root}#main`)
    const { hits, searched, notSearched } = await searchCommits("pill", logs, asked)

    expect(hits).toHaveLength(2)
    expect(searched).toBe(1)
    expect(notSearched.toSorted()).toEqual([
      expect.stringMatching(/^bad: .*--output=/u),
      expect.stringMatching(/^gone: .*gone/u),
    ])
    expect(existsSync(written)).toBe(false)
  })

  test("neither its parent folder nor GIT_DIR answers for a folder that is no repository", async () => {
    const empty = join(root, "vendor", "ag")
    mkdirSync(empty, { recursive: true })
    vi.stubEnv("GIT_DIR", join(root, ".git"))
    const { hits, searched, notSearched } = await searchCommits("pill", parseGitLogs(`ag=${empty}#main`), asked)

    expect([hits, searched]).toEqual([[], 0])
    expect(notSearched).toEqual([expect.stringMatching(/^ag: .*not a git repository/u)])
  })

  test("a short word keeps its ending, and a question without a word names every repository", async () => {
    expect(askedWords("red ages, used boxes")).toEqual(["red", "age", "used", "box"])
    const { hits, searched, notSearched } = await searchCommits("is it", parseGitLogs(`app=${root}#main,notes=`), asked)

    expect([hits, searched, notSearched]).toEqual([[], 0, ["app, notes: no word to look for"]])
  })

  test("a repository that never answers is stopped and named", async () => {
    execFileSync("mkfifo", [join(root, ".git", "refs", "heads", "stuck")])
    const logs = parseGitLogs(`stuck=${root}#stuck,app=${root}#main`)
    const { hits, searched, notSearched } = await searchCommits("pill", logs, { limit: 5, timeoutMs: 1_000 })

    expect(notSearched).toEqual(["stuck: no answer in 1 s"])
    expect([hits.length, searched]).toEqual([2, 1])
  }, 15_000)

  test("a repository left out on purpose is named and not read", async () => {
    const { hits, searched, notSearched } = await searchCommits(
      "pill",
      parseGitLogs(`our notes=,app=${root}#main`),
      asked,
    )

    expect([hits.length, searched, notSearched]).toEqual([2, 1, ["our notes"]])
  })

  test("an entry that names nothing is refused", () => {
    for (const raw of ["", "app=.,", "#main"]) expect(() => parseGitLogs(raw)).toThrow(/names no repository/u)
  })
})
