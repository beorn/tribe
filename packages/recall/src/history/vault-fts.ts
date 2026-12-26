/**
 * Vault FTS adapter — searches the km2 dataset index (`index.db`) strictly through `@ds/core`'s exported
 * `ItemIndex` read-only API (`openIndex({ path, follow: false })`), with zero raw SQL and no vault socket
 * (@cto 571fcc86).
 *
 * Adapter is opt-in and explicit: the vault index is bound on the call line (`--vault-db <path>`, via
 * {@link bindVaultDb}) and nowhere else; no environment variable binds it (25149 row 35). Recall never
 * discovers a vault from the cwd (25149, @cto ruling Q1). With nothing bound, search and injection say so.
 */

import { openIndex, type Filter, type ItemId, type ItemIndex } from "@ds/core"
import { readFileSync, statSync } from "node:fs"
import { basename, dirname, join, posix } from "node:path"
import { hideKeys } from "../lib/keys.ts"
import { resolveVaultDbFlag } from "../lib/vault-db.ts"
import { isStopword } from "./recall-shared.ts"

export { isStopword }

let cachedIndex: ItemIndex | null = null
let cachedPath: string | null = null
let cachedIdentity: { readonly dev: number; readonly ino: number } | null = null
let boundVaultDb: string | null = null

/**
 * Bind the vault index from the call line (`--vault-db`), its only binding.
 * The path passes the one {@link resolveVaultDbFlag} rule: an empty path or a missing file refuses.
 */
export function bindVaultDb(path: string): void {
  const bound = resolveVaultDbFlag(path)
  if (bound === boundVaultDb) return
  void resetVaultIndexCache()
  boundVaultDb = bound
}

/**
 * The vault index at `path`, opened read-only (`follow: false`) and kept while the same file (`path`, `dev`, `ino`)
 * remains in place. When `km2-vault` atomically replaces `index.db` via rename-over-swap after a rebuild, the
 * changed `(dev, ino)` transparently drops the stale unlinked handle and opens the new file.
 * `recall()` and the vault anchor name their vault on each call (`RecallOptions.vaultDb`, @cto 456e6e77).
 */
export async function openVaultIndex(path: string): Promise<ItemIndex> {
  let st: { readonly dev: number; readonly ino: number }
  try {
    st = statSync(path)
  } catch (error) {
    await resetVaultIndexCache()
    const code = (error as NodeJS.ErrnoException).code
    const reason = code === "ENOENT" ? "does not exist" : `could not be stat'd (${errorMessage(error)})`
    throw vaultDbError(path, reason, error)
  }
  if (cachedIndex && cachedPath === path && cachedIdentity?.dev === st.dev && cachedIdentity?.ino === st.ino) {
    return cachedIndex
  }
  await resetVaultIndexCache()
  try {
    const index = await openIndex({ path, follow: false })
    cachedIndex = index
    cachedPath = path
    cachedIdentity = { dev: st.dev, ino: st.ino }
    return index
  } catch (error) {
    throw vaultDbError(path, `could not be opened read-only (${errorMessage(error)})`, error)
  }
}

/**
 * Resolve the vault root directory from a bound vault index path:
 * - km2 sub-vault: `<repo>/.git/km2/sub-<name>/index.db` -> `<repo>/<name>`
 * - km2 repo-root: `<root>/.git/km2/index.db` -> `<root>`
 * - standalone: `<root>/.km2/index.db` -> `<root>`
 */
export function vaultRootOf(vaultDbPath: string): string {
  const dir = dirname(vaultDbPath)
  const dirName = basename(dir)
  if (dirName === ".km" || dirName === ".km2") return dirname(dir)
  const parent = dirname(dir)
  if (dirName === "km2" && basename(parent) === ".git") return dirname(parent)
  if (dirName.startsWith("sub-") && basename(parent) === "km2" && basename(dirname(parent)) === ".git") {
    return join(dirname(dirname(parent)), dirName.slice("sub-".length))
  }
  throw new Error(
    `--vault-db ${vaultDbPath} is not a recognized vault index path (<repo>/.git/km2[/sub-<name>]/index.db or <root>/.km2/index.db), so the vault's file paths have no root to resolve against`,
  )
}

/** The bound vault index, for the pre-compact hook outside recall(). */
export async function getVaultIndex(): Promise<ItemIndex | null> {
  return boundVaultDb === null ? null : openVaultIndex(boundVaultDb)
}

/** The path `--vault-db` bound, or null: what an entry point resolves into RecallOptions.vaultDb at its boundary. */
export function getVaultDbPath(): string | null {
  return boundVaultDb
}

/** Close and drop the one kept vault handle: on a rebind, and before {@link openVaultIndex} opens another path. */
async function resetVaultIndexCache(): Promise<void> {
  const prev = cachedIndex
  cachedIndex = null
  cachedPath = null
  cachedIdentity = null
  if (prev) {
    try {
      await prev.close()
    } catch {
      // silent-fallback-allow: closing an already-invalid test handle is a no-op.
    }
  }
}

export interface VaultMatch {
  id: string
  fsPath: string | null
  name: string | null
  title: string | null
  snippet: string
  rank: number
  /** What the file says about itself: its status, the days it was filed and last changed, its successor. */
  state?: string
  filed?: string
  changed?: string
  replacedBy?: string
}

/** How searchVault built its query: the receipt the CLI's --json and the hook's log row carry (@ag/recall/29487). */
export interface VaultQuery {
  /**
   * `any`: the rows hold at least one of the terms, ranked by bm25, so more and rarer terms come first (#45128).
   * `as-written`: the query was FTS syntax (a quoted phrase or a `-term`) and ran as the caller wrote it. `none`: the
   * query has no term once the vault's stopwords go, so nothing was searched: not "found nothing".
   */
  form: "any" | "as-written" | "none"
  /** The query's words less the vault's stopwords, in order, each searched as an exact token: no prefix, no stem. */
  terms: string[]
  /** Terms no vault item holds. */
  unmatched: string[]
  /**
   * Items the form that ran matched, before the window and before items join by source: a count far above the window
   * says a generic term swamps it (silvery matched 11,891 vault nodes, @cto 03d64a82).
   */
  matched: number
}

export interface VaultSearch extends VaultQuery {
  matches: VaultMatch[]
}

export interface PromptWord {
  token: string
  /** A capital that opens a sentence is no proper noun. */
  opensSentence: boolean
}

/**
 * The vault's tokenizer: a prompt's words, split at anything but letters, digits and `_@/.-`, edge dots, slashes and
 * dashes trimmed, so an @ref, a path or a kebab-case name stays one word. The anchor (vault-glossary.ts) and the
 * vault query read their words here.
 */
export function promptWords(prompt: string): PromptWord[] {
  const words: PromptWord[] = []
  for (const sentence of prompt.split(/[.!?]+(?:\s+|$)|\n+/u)) {
    const tokens = sentence
      .split(/[^A-Za-z0-9_@/.-]+/u)
      .map((t) => t.replace(/^[./-]+|[./-]+$/gu, ""))
      .filter((t) => t.length > 0)
    tokens.forEach((token, i) => words.push({ token, opensSentence: i === 0 }))
  }
  return words
}

/**
 * Whether a prompt token is a content word: four characters or more, not a stopword, not a bare number. The vault
 * anchor (vault-glossary.ts deriveVaultAnchor) builds its query from these when the prompt names no identifier.
 */
export function isContentWord(token: string): boolean {
  return token.length >= 4 && !isStopword(token) && !/^\d+$/.test(token)
}

/**
 * The vault query's terms: the query's words less the vault's stopwords, each once, in order. Short words stay (an
 * identifier such as `Jev`, `yrd` or a bead number is short), so the anchor's own words survive whole; the content-word
 * length cut is the anchor's, not this one's (@cto 7c3f702c).
 */
export function vaultTerms(query: string): string[] {
  const seen = new Set<string>()
  const terms: string[] = []
  for (const { token } of promptWords(query)) {
    const key = token.toLowerCase()
    if (isStopword(token) || seen.has(key)) continue
    seen.add(key)
    terms.push(token)
  }
  return terms
}

/** A quoted phrase or a `-term` at a word's start: the caller wrote FTS syntax, parsed into a `@ds/core` Filter. */
const FTS_SYNTAX = /"|(?:^|\s)-\S/u

/** Parse FTS syntax (quoted phrases, `-term`/`NOT`, `OR`/`AND`, `prefix*`) into a `@ds/core` `Filter`. */
function parseAsWrittenFilter(query: string): Filter | null {
  const positive: Filter[] = []
  const negative: Filter[] = []
  let orBranches: Filter[] | null = null
  let pendingOr = false
  let pendingNot = false

  const pushTerm = (term: Filter, negated: boolean): void => {
    if (negated) {
      negative.push({ not: term })
      pendingOr = false
    } else if (pendingOr && positive.length > 0) {
      if (orBranches === null) orBranches = [positive.pop()!]
      orBranches.push(term)
      pendingOr = false
    } else {
      if (orBranches !== null) {
        positive.push({ or: orBranches })
        orBranches = null
      }
      positive.push(term)
    }
  }

  for (const m of query.matchAll(/(-?)"([^"]*)"|(-?)(\S+)/gu)) {
    if (m[2] !== undefined) {
      const phrase = m[2].trim()
      const negated = m[1] === "-" || pendingNot
      pendingNot = false
      if (!phrase) pendingOr = false
      else pushTerm({ text: phrase }, negated)
      continue
    }
    const negPrefix = m[3] === "-"
    const raw = m[4]!
    if (!negPrefix && (raw === "OR" || raw === "AND" || raw === "NOT")) {
      if (raw === "OR") pendingOr = true
      else if (raw === "AND") pendingOr = false
      else pendingNot = true
      continue
    }
    const negated = negPrefix || pendingNot
    pendingNot = false
    const prefix = raw.endsWith("*") && raw.length >= 3
    const body = (prefix ? raw.slice(0, -1) : raw).replace(/^[./-]+|[./-]+$/gu, "")
    if (!body || (!negated && !prefix && isStopword(body))) pendingOr = false
    else pushTerm(prefix ? { text: body, prefix: true } : { text: body }, negated)
  }
  if (orBranches !== null) positive.push({ or: orBranches })
  if (positive.length === 0) return null
  const all = [...positive, ...negative]
  return all.length === 1 ? all[0]! : { and: all }
}

/**
 * FTS search over the vault through `@ds/core`'s `ItemIndex`. Returns matches biased toward titled,
 * file-backed content (beads, docs), ranked by BM25 (negative numbers, smaller is better) and deduplicated
 * by document path.
 *
 * `vaultDb` is the vault this search reads, named by the caller; null searches nothing, and the caller says so.
 */
export async function searchVault(query: string, limit: number, vaultDb: string | null): Promise<VaultSearch> {
  const asWritten = FTS_SYNTAX.test(query)
  const terms = asWritten ? [] : vaultTerms(query)
  const form = asWritten ? "as-written" : terms.length === 0 ? "none" : "any"
  const none: VaultSearch = { form, terms, unmatched: [], matched: 0, matches: [] }
  if (limit <= 0 || vaultDb === null) return none
  const idx = await openVaultIndex(vaultDb)

  try {
    if (asWritten) {
      const filter = parseAsWrittenFilter(query)
      return filter ? { ...none, ...matchVault(idx, filter, limit, vaultDb) } : none
    }
    if (terms.length === 0) return none
    const unmatched = terms.filter((text) => idx.count({ text }).count === 0)
    return { ...none, unmatched, ...matchVault(idx, { or: terms.map((text) => ({ text })) }, limit, vaultDb) }
  } catch (error) {
    throw vaultDbError(vaultDb, `FTS query failed (${errorMessage(error)})`)
  }
}

/** Document path of an item id (`a/b.md#heading` -> `a/b.md`). */
const docOf = (id: string): string => {
  const hash = id.indexOf("#")
  return hash < 0 ? id : id.slice(0, hash)
}

/** File stem of a document path (`a/b/123-foo.md` -> `123-foo`). */
const stemOf = (doc: string): string => posix.basename(doc).replace(/\.[^.]*$/u, "")

/**
 * One FTS filter's matches, attributed to their document path, best rank per document, best first, with the
 * count of items the filter matched before its window.
 */
function matchVault(
  idx: ItemIndex,
  filter: Filter,
  limit: number,
  vaultDb: string,
): { matches: VaultMatch[]; matched: number } {
  const page = idx.read(filter, {
    limit: limit * 4,
    snippet: { column: "text", tokens: 24, mark: ["«", "»"], ellipsis: "…" },
  })
  if (page.ids.length === 0) return { matches: [], matched: 0 }

  const ids = new Set(page.ids.flatMap((id) => [id, docOf(id) as ItemId]))
  const rowsById = new Map(idx.rows([...ids]).map((r) => [r.id, r]))
  const bestBySource = new Map<string, VaultMatch>()
  for (const id of page.ids) {
    const row = rowsById.get(id)
    const fsPath = docOf(id)
    const docStep = row?.paths[0]?.find((s) => s.id === fsPath)
    const title = (docStep?.label || row?.title || null) as string | null
    const name = stemOf(fsPath) || null
    const rawRank = page.ranks?.[id] ?? 0
    const titleBoost = title ? 1.4 : 1.0
    const pathBoost = fsPath ? 1.2 : 1.0
    const about = rowsById.get(fsPath as ItemId)?.fields
    const match: VaultMatch = {
      id,
      fsPath,
      name,
      title,
      snippet: page.snippets?.[id] || title || fsPath || "",
      rank: rawRank * titleBoost * pathBoost,
      state: about?.status?.[0],
      filed: localDay(about?.created?.[0]),
      changed: localDay(about?.updated?.[0]),
      replacedBy: about?.["superseded-by"]?.[0],
    }
    const current = bestBySource.get(fsPath)
    if (!current || match.rank < current.rank) bestBySource.set(fsPath, match)
  }
  const matches = [...bestBySource.values()]
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map((match) => (holdsKey(match, vaultDb) ? { ...match, snippet: KEY_IN_DOCUMENT } : match))
  const matched = idx.count(filter).count
  return { matches, matched }
}

const KEY_IN_DOCUMENT = "(no excerpt: something in this document looks like a key)"

/** Asked of the whole document: the index cuts its excerpt and puts marks in it, and a cut key can't be recognised. */
function holdsKey({ fsPath, snippet }: VaultMatch, vaultDb: string): boolean {
  const excerpt = snippet.replace(/[«»]/gu, "")
  let text = excerpt
  try {
    text += readFileSync(join(vaultRootOf(vaultDb), fsPath ?? ""), "utf8")
  } catch {
    // silent-fallback-allow: a document deleted after the index was built is judged by its excerpt alone.
  }
  return hideKeys(text) !== text
}

function localDay(stored = ""): string | undefined {
  const day = /^\d{4}-\d\d-\d\d/u.exec(stored)?.[0]
  const at = new Date(stored)
  return day === undefined || day === stored || Number.isNaN(at.getTime()) ? day : at.toLocaleDateString("sv-SE")
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A bound vault Recall cannot use: the hook reports it as a skipped leg instead of failing the turn (45149). */
export class VaultDbError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "VaultDbError"
  }
}

function vaultDbError(path: string, reason: string, cause?: unknown): VaultDbError {
  return new VaultDbError(
    `Vault index ${path} (bound by --vault-db) ${reason}. ` +
      `Verify the vault index path, or drop the binding to disable vault search.`,
    cause === undefined ? undefined : { cause },
  )
}
