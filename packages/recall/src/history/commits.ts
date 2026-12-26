/**
 * Commit messages, searched live: every repository reads its own log when somebody asks, so nothing is stored, nothing
 * is out of date and a deleted repository is gone at once (#45128). The repositories are named on the call line
 * (`--git-logs`) and nowhere else, like the vault.
 *
 * Only messages that say more than their subject count: the reason for a change stands below it.
 */
import { realpathSync } from "node:fs"
import { basename, dirname, resolve } from "node:path"
import { BoundedProcessCommandError, runBoundedProcessCommand } from "../lib/bounded-process.ts"
import { hideKeys } from "../lib/keys.ts"
import { vaultTerms } from "./vault-fts.ts"

/** One repository: the name its hits carry, its folder and the ref whose history counts; without a folder it isn't read. */
export interface GitLog {
  name: string
  dir?: string
  ref: string
}

export interface Commit {
  repository: string
  id: string
  day: string
  subject: string
  /** The message below the subject, its closing `Key: value` lines included: they hold the issue's number. */
  body: string
}

export interface CommitHit extends Omit<Commit, "body"> {
  /** The sentence below the subject that holds the rarest of the asked words. */
  snippet: string
}

export interface CommitSearch {
  hits: CommitHit[]
  /** How many repositories were read to the end. */
  searched: number
  /** Repositories left out or without an answer, these with why: never the same as "found nothing". */
  notSearched: string[]
}

/** `[name=]dir[#ref]`, separated by commas: `app=.,vendor/one,/srv/two#origin/main`; `name=` alone is named as not read. */
export function parseGitLogs(raw: string): GitLog[] {
  return raw.split(",").map((entry) => {
    const {
      name,
      dir,
      ref = "HEAD",
    } = /^(?:(?<name>[^=/]+)=)?(?<dir>[^#=]+)?(?:#(?<ref>.+))?$/u.exec(entry.trim())?.groups ?? {}
    if (dir !== undefined) return { name: name ?? basename(resolve(dir)), dir: resolve(dir), ref }
    if (name === undefined)
      throw new Error(`--git-logs: "${entry}" names no repository; write [name=]dir[#ref], separated by commas`)
    return { name, ref }
  })
}

let bound: readonly GitLog[] = []

/** Bind the repositories from the call line (`--git-logs`), their only binding. */
export function bindGitLogs(raw: string): void {
  bound = parseGitLogs(raw)
}

export function getGitLogs(): readonly GitLog[] {
  return bound
}

const FIELD = "\x1f"
const RECORD = "\x1e"
const CLOSING_LINE = /^[A-Z][A-Za-z-]*: \S/u

const sentencesOf = (body: string): string[] => {
  const lines = body.trimEnd().split("\n")
  while (lines.length > 0 && (lines.at(-1)!.trim() === "" || CLOSING_LINE.test(lines.at(-1)!))) lines.pop()
  const paragraphs = lines.join("\n").split(/\n\s*\n|\n(?=\s*[-*] )/u)
  return paragraphs
    .flatMap((one) =>
      one
        .replace(/\s+/gu, " ")
        .trim()
        .split(/(?<=[.!?]) /u),
    )
    .filter((one) => one !== "")
}

/** The commits of a log printed by {@link searchCommits}, less those that say nothing below their subject. */
export function parseCommits(repository: string, log: string): Commit[] {
  return log.split(RECORD).flatMap((record) => {
    const [id = "", day = "", subject = "", body = ""] = record.trimStart().split(FIELD)
    return id !== "" && sentencesOf(body).length > 0 ? [{ repository, id, day, subject, body }] : []
  })
}

const ENDING = /(?<=.{3})(?:ing|ed|es|s)$/u

/** The question's words less the endings a question and a message rarely share; a message may hold them inside a word. */
export function askedWords(query: string): string[] {
  const words = vaultTerms(query).map((word) => word.toLowerCase().replace(ENDING, ""))
  return [...new Set(words)].filter((word) => word.length >= 3)
}

/** Commits that hold at least one of the words, those with the rarest first; a long message counts a little less. */
export function rankCommits(words: readonly string[], commits: readonly Commit[], limit: number): CommitHit[] {
  const texts = commits.map((commit) => `${commit.subject}\n${commit.body}`.toLowerCase())
  const scores = new Float64Array(commits.length)
  const weights = words.map((word) => {
    const holding: number[] = []
    texts.forEach((text, at) => text.includes(word) && holding.push(at))
    const weight = holding.length === 0 ? 0 : Math.log(1 + commits.length / holding.length)
    for (const at of holding) scores[at]! += weight
    return { word, weight }
  })
  const found = [...scores.keys()].filter((at) => scores[at]! > 0)
  for (const at of found) scores[at]! /= Math.sqrt(180 + texts[at]!.length)
  const weigh = (sentence: string) =>
    weights.reduce((sum, { word, weight }) => (sentence.toLowerCase().includes(word) ? sum + weight : sum), 0)
  return found
    .sort((a, b) => scores[b]! - scores[a]!)
    .slice(0, limit)
    .map((at) => {
      const { body, ...commit } = commits[at]!
      const sentences = sentencesOf(hideKeys(body))
      return { ...commit, snippet: sentences.reduce((best, next) => (weigh(next) > weigh(best) ? next : best)) }
    })
}

const onlyThisRepository = (dir: string) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CEILING_DIRECTORIES: dirname(realpathSync(dir)),
})

/**
 * Ask every repository at the same time; one that takes longer than `timeoutMs` is stopped and named. A folder that is
 * no repository is named too: left alone, git answers for the parent folder it stands in, or for `GIT_DIR`.
 */
export async function searchCommits(
  query: string,
  logs: readonly GitLog[],
  { limit, timeoutMs }: { limit: number; timeoutMs: number },
): Promise<CommitSearch> {
  const notSearched: string[] = []
  const words = askedWords(query)
  if (words.length === 0) {
    const names = logs.map(({ name }) => name).join(", ")
    return { hits: [], searched: 0, notSearched: names === "" ? [] : [`${names}: no word to look for`] }
  }
  const holding = ["--fixed-strings", "--regexp-ignore-case", ...words.map((word) => `--grep=${word}`)]
  const format = `--format=%H${FIELD}%cs${FIELD}%s${FIELD}%b${RECORD}`
  const bounds = { timeoutMs, killGraceMs: 50, reapGraceMs: 200, drainGraceMs: 200, maxOutputBytes: 2 ** 28 }
  const read = await Promise.all(
    logs.map(async ({ dir, ref, name }) => {
      if (dir === undefined) {
        notSearched.push(name)
        return []
      }
      try {
        const log = await runBoundedProcessCommand(
          ["git", "-C", dir, "log", "--no-merges", ...holding, format, "--end-of-options", ref, "--"],
          bounds,
          { env: onlyThisRepository(dir) },
        )
        if (log.exitCode !== 0) throw new Error(log.stderr.trim().split("\n")[0])
        return parseCommits(name, log.stdout)
      } catch (error) {
        // silent-fallback-allow: the answer names this repository and the reason under what wasn't searched.
        const late = error instanceof BoundedProcessCommandError && error.failure.kind === "timeout"
        notSearched.push(`${name}: ${late ? `no answer in ${timeoutMs / 1000} s` : (error as Error).message}`)
        return []
      }
    }),
  )
  return { hits: rankCommits(words, read.flat(), limit), searched: logs.length - notSearched.length, notSearched }
}
