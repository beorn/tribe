/**
 * recall-shared.ts - Shared logging, constants, and types used across recall modules
 */

import { createLogger } from "loggily"
import type { ContentType } from "./types.ts"
import type { IndexFreshness } from "../lib/staleness.ts"
import type { VaultQuery } from "./vault-fts.ts"

// ============================================================================
// Logging
// ============================================================================

const recallLog = createLogger("recall")

let _logEnabled = process.env.TRIBE_LOG === "1"
export function setRecallLogging(enabled: boolean): void {
  _logEnabled = enabled
}
export function log(msg: string): void {
  if (_logEnabled) recallLog.info?.(msg)
}

// ============================================================================
// Time constants
// ============================================================================

export const ONE_HOUR_MS = 60 * 60 * 1000
export const ONE_DAY_MS = 24 * ONE_HOUR_MS
export const THIRTY_DAYS_MS = 30 * ONE_DAY_MS
// Shared 95-word query stopword vocabulary (vault 89 unique + by, how, why, who, whom, whose; #30268, @cto 910e3958).
// Retains domain/code verbs ("test", "bead", "fix", "make", "run", "use", "new", "user").
// prettier-ignore
export const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
  "a", "about", "after", "again", "all", "also", "an", "and", "any", "are", "as", "at", "be", "before", "being",
  "between", "but", "by", "can", "could", "did", "do", "does", "doing", "done", "during", "for", "from", "going",
  "had", "have", "here", "how", "i", "if", "in", "into", "is", "it", "just", "kind", "like", "more", "much", "name",
  "no", "not", "now", "of", "ok", "on", "only", "or", "other", "over", "perhaps", "really", "should", "so", "some",
  "still", "such", "than", "that", "the", "their", "then", "there", "these", "they", "things", "think", "this",
  "those", "to", "very", "was", "we", "well", "were", "what", "when", "where", "which", "while", "who", "whom",
  "whose", "why", "with", "would", "yes", "you", "your", "yours",
])

export function isStopword(token: string): boolean {
  return QUERY_STOPWORDS.has(token.toLowerCase())
}

/** What a source is called within its project: an issue's id, a note's file name. Its key names the project too. */
export function nameInProject(sourceId: string): string {
  return sourceId.replace(/^[a-z_]+:(?:[a-z-]+:)?[0-9a-f]{64}:/, "")
}

// ============================================================================
// Types
// ============================================================================

/**
 * Whether the FTS index can support an authoritative absence claim.
 *
 * `partial` is the age verdict lowered by a query's own refresh receipt (#40868): the index is inside its schedule
 * window, but the pass that just read its roots named a provider whose transcripts it could not read, or stopped
 * short of the scope it was asked to cover. The answer is useful and still not a proven absence.
 */
export type IndexProvenance = "complete" | "stale" | "missing" | "unknown" | "partial" | "snapshot"

/**
 * What a query's own foreground refresh covered, in the receipt's own words (@cto 2026-12-03, #37374 follow-on).
 * `reportQueryRefresh` prints these facts to stderr; a JSON consumer must be able to read the same receipt, so a
 * partial provider refresh or a capped pass is never mistaken for a complete one.
 */
export interface IndexRefreshScope {
  indexed: number
  notSearched: number
  /** Present exactly when `notSearched > 0`: the pass stopped at its time cap, or another writer was active. */
  stoppedBy?: "busy" | "cap"
  providerPartial: { provider: "codex" | "grok"; reason: string }[]
}

/**
 * Conversations that lie on disk and aren't in the index. The index is built from lists of folders; this looks at the
 * disk instead, so a folder those lists forgot shows up in the run and in every answer (#48708).
 */
export interface LeftOut {
  conversations: number
  folders: { folder: string; conversations: number }[]
  /** Old ones that no run has read yet; only a full run reads those. */
  older?: { folder: string; conversations: number }[]
  /** Left out by `.recall-ignore`. */
  onPurpose: number
  /** Programs the index holds conversations of, and nobody names a folder to count in. */
  uncounted: string[]
  unreadable: { folder: string; reason: string }[]
  /** Parts of conversations the index does hold that nothing hands to it. */
  partsNotRead?: string[]
  /** By program, when its oldest conversation in the index began, as an ISO time; an answer names those that began after `--since`. */
  goesBackTo?: Record<string, string>
}

/** Snapshot provenance describes the selected file, without a live freshness judgment. */
export type IndexProvenanceDetail = { leftOut?: LeftOut } & (
  | (IndexFreshness & { refresh?: IndexRefreshScope | null })
  | {
      provenance: "snapshot"
      path: string
      root: "index_meta.last_rebuild"
      lastRebuild: string | null
      refresh?: IndexRefreshScope | null
    }
)

export interface RecallOptions {
  limit?: number // Max results to include (default 10)
  since?: string // Time filter (1h, 1d, 1w, etc.)
  /**
   * 37777 (@cto a78c4127): false skips the foreground incremental index a query otherwise runs over its own roots.
   * The CLI's --no-refresh sets it, so a caller that wants a pure read of the current index has one switch.
   */
  refresh?: boolean
  until?: string // Inclusive indexed upper bound, parsed by parseTimeToMs
  json?: boolean // Return structured JSON
  snippetTokens?: number // Snippet window size (default 200)
  projectFilter?: string // Project filter
  excludeCurrentSession?: boolean // Skip the live-session leg; indexed CLAUDE_SESSION_ID rows are always dropped
  /** Index state established by the caller; direct library calls default to unknown. */
  provenance?: IndexProvenance
  /**
   * The root, window and age behind `provenance`, when the caller classified the
   * index (the CLI does) — echoed onto RecallResult so a stale answer names what
   * it judged (@ag/recall/27930).
   */
  provenanceDetail?: IndexProvenanceDetail
  /**
   * The vault database this call searches: recall()'s only vault binding (@cto 456e6e77). Absent or null, no vault
   * is searched, and the entry point says so. Each entry point resolves `--vault-db` into it at its boundary.
   */
  vaultDb?: string | null
}

/** How a search reaches FTS: every match ranked and counted, or the window's matches ranked under a cap (@ag/tribe/25071 row 2). */
export type SearchMode = "exact" | "hook"

/** A phase recall skipped rather than ran, said out loud (@ag/tribe/25071 row 2). */
export interface RecallSkip {
  /**
   * A candidate cap is an approximation; only a rejected query degrades the run.
   */
  kind?: "candidate-cap" | "query-rejected"
  /** The phase: "messages" when hook mode capped its window. */
  phase: string
  /** The query the phase would have searched. */
  anchor: string
  /** The line printed for it. */
  message: string
}

/** How hook mode's message search went (@ag/tribe/25071 row 2). */
export interface HookSearchSummary {
  /** The cap on ranked window matches: HOOK_CANDIDATE_LIMIT. */
  candidateLimit: number
  /** Window matches ranked, at most candidateLimit. */
  survivors: number
}

export interface RecallResult {
  query: string
  provenance: IndexProvenance
  /**
   * The root, window and age behind `provenance` — attached on the CLI's own
   * results so a stale answer names what it judged (@ag/recall/27930).
   */
  provenanceDetail?: IndexProvenanceDetail
  results: RecallSearchResult[]
  durationMs: number
  timing?: {
    searchMs: number
    /** Each search phase's wall time in ms, so a slow run names the slow phase (@ag/tribe/25071). */
    phases?: Record<string, number>
  }
  /** How the vault was searched, when it was: the form that ran, its terms, and the terms no node holds (29487). */
  vaultQuery?: VaultQuery
  /** Repositories whose commit messages a bare question could not read, each with why; absent when none was bound. */
  notSearched?: string[]
  /** Each phase skipped rather than run, or cut short (a capped window); absent when none was. */
  skipped?: RecallSkip[]
}

/** One uuid-NULL copy in a content-hash collapse group, in rank order (29981). */
export type CollapsedCopyLocation = {
  session_id: string
  line: number | null
}

export interface RecallSearchResult {
  type: ContentType
  sessionId: string
  parentSessionId?: string | null
  agentId?: string | null
  sessionTitle: string | null
  timestamp: number
  snippet: string
  rank: number
  line?: number | null
  duplicateLine?: number | null
  /** uuid-NULL collapse group size; null when the SQL uuid collapse has no count to reuse. Derived as locations.length. */
  collapsedCopyCount?: number | null
  /** uuid-NULL copies this survivor stands for, survivor first then rank order (29981). */
  collapsedCopyLocations?: CollapsedCopyLocation[] | null
  /** Where the whole conversation lies, if the index holds only what was said in it. */
  wholeAt?: string | null
}

/** The part of a commit id, or of a message id's start, that is the same at every length a tool cuts it to (7 to 40), or null for any other word. */
export function startOfId(word: string): string | null {
  return /^(?=.*\d)(?=.*[a-f])[0-9a-f]{7,40}$/.test(word) ? word.slice(0, 7) : null
}
