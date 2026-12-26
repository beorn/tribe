/**
 * recall-shared.ts - Shared logging, constants, and types used across recall modules
 */

import { createLogger } from "loggily"
import type { ContentType } from "./types.ts"
import type { IndexFreshness } from "../lib/staleness.ts"
import type { VaultQuery } from "./vault-fts.ts"
import type { VaultLoadStepRecorder, VaultQueryModel, VaultSemanticReceipt } from "./vault-semantic.ts"
import type { LlmBackend, LlmCostCall, LlmCostFields } from "../lib/llm-backend.ts"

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
/**
 * Total synthesis deadline. Raised from 20 000 (#41466, @chief 2026-12-07): the 28fff83e recall was measured at
 * 22 042 ms for a 9-result synthesis on 2026-12-06, so a call that succeeds deterministically failed at 20 s.
 */
export const DEFAULT_SYNTHESIS_TIMEOUT_MS = 40_000
/**
 * One planner attempt's deadline: deepseek-chat's measured p95, rounded up (@ag/llm/29473: 20 calls on the first 10
 * recall-eval corpus queries, 2026-10-15, host load 11-18: p50 8.5 s, p95 13.5 s, max 13.8 s). The planner stops at
 * PLANNER_ATTEMPT_CAP attempts.
 */
export const DEFAULT_PLAN_TIMEOUT_MS = 14_000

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
  /** Left out by `.recall-ignore`. */
  onPurpose: number
  /** Programs the index holds conversations of, and nobody names a folder to count in. */
  uncounted: string[]
  unreadable: { folder: string; reason: string }[]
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
  /** Permit metered LLM routes for this invocation; omitted defaults to unpaid routes. */
  allowMetered?: boolean
  /** Existing host backend, also forwarded by the agent's fallback path. */
  deps?: {
    llm?: LlmBackend
    /** The vault semantic leg's query model; production loads node-llama-cpp on RECALL_EMBED_MODEL (rev23). */
    vaultQueryModel?: (modelPath: string, contextTokens: number, record?: VaultLoadStepRecorder) => VaultQueryModel
    /** The query embedding's cap; absent, VAULT_SEMANTIC_TIMEOUT_MS. */
    vaultQueryTimeoutMs?: number
    /** The pre-lexical wait's bound in ms (default VAULT_PRE_LEXICAL_BOUND_MS); a test shortens it. */
    vaultPreLexicalBoundMs?: number
    /** The clock the vault leg's spans read (CTO 3a638efb D1); absent, performance.now. */
    clock?: () => number
  }
  limit?: number // Max results to include (default 10)
  raw?: boolean // Return raw results without LLM synthesis
  since?: string // Time filter (1h, 1d, 1w, etc.)
  /**
   * 37777 (@cto a78c4127): false skips the foreground incremental index a query otherwise runs over its own roots.
   * The CLI's --no-refresh sets it, so a caller that wants a pure read of the current index has one switch.
   */
  refresh?: boolean
  until?: string // Inclusive indexed upper bound, parsed by parseTimeToMs
  json?: boolean // Return structured JSON
  timeout?: number // Total timeout in ms (default DEFAULT_SYNTHESIS_TIMEOUT_MS)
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
   * "exact" (the default, and the CLI's) ranks every match and counts totals. "hook" ranks the time window's matches,
   * at most HOOK_CANDIDATE_LIMIT of them with a loud cap line, inside the prompt hook's budget and counts nothing
   * (@ag/tribe/25071 row 2); see recall-budget.ts.
   */
  mode?: SearchMode
  /**
   * The search phases this call runs; absent, every one runs. A phase outside the list is neither run nor timed.
   * Corroboration, the live session, the merge and proximity are assembly, run over what the phases collected
   * (@ag/recall/three-dark-search-paths Phase 3, @cto 7f55e4f2).
   */
  phases?: readonly RecallPhase[]
  /**
   * The vault database this call searches: recall()'s only vault binding (@cto 456e6e77). Absent or null, no vault
   * is searched, and the entry point says so. Each entry point resolves `--vault-db` into it at its boundary, so a
   * Worker the binding never reached (the prompt hook's) still searches the vault.
   */
  vaultDb?: string | null
  /**
   * Add the vault semantic leg (@ag/recall/three-dark-search-paths): default false. Normal CLI search turns it on only
   * with a bound vault; raw, regex and the prompt hook never do, and hook mode ignores it.
   */
  vaultSemantic?: boolean
}

/** A search phase one recall call may run (Phase 3). */
export type RecallPhase = "vault" | "messages" | "titles"

/** How a search reaches FTS: every match ranked and counted, or the window's matches ranked under a cap (@ag/tribe/25071 row 2). */
export type SearchMode = "exact" | "hook"

/** A phase recall skipped rather than ran, said out loud (@ag/tribe/25071 row 2). */
export interface RecallSkip {
  /**
   * A candidate cap is an approximation; only a rejected query degrades the run. "base-full": a synonym leg skipped
   * because its base already returned the caller's limit.
   */
  kind?: "candidate-cap" | "query-rejected" | "base-full"
  /** The phase: "messages" when hook mode capped its window. */
  phase: string
  /** The query the phase would have searched. */
  anchor: string
  /** The line the hook prints. */
  message: string
}

/** Return the existing syntax-rejection receipt; real failures keep their original thrown value. */
export function rejectedQuerySkip(phase: string, anchor: string, error: unknown): RecallSkip {
  const cause = error instanceof Error ? error.message : String(error)
  if (!/fts5: (?:syntax error|unterminated string|unknown special query)/i.test(cause)) throw error
  return {
    kind: "query-rejected",
    phase,
    anchor,
    message: `recall ${phase} query ${JSON.stringify(anchor)} skipped: ${cause}`,
  }
}

/** How hook mode's message search went (@ag/tribe/25071 row 2). */
export interface HookSearchSummary {
  /** The cap on ranked window matches: HOOK_CANDIDATE_LIMIT. */
  candidateLimit: number
  /** Window matches ranked, at most candidateLimit. */
  survivors: number
}

export interface RecallResult extends Partial<LlmCostFields> {
  query: string
  provenance: IndexProvenance
  /**
   * The root, window and age behind `provenance` — attached on the CLI's own
   * results so a stale answer names what it judged (@ag/recall/27930).
   */
  provenanceDetail?: IndexProvenanceDetail
  synthesis: string | null // LLM synthesis (null if raw mode, no results, or synthesis failed)
  results: RecallSearchResult[]
  durationMs: number
  calls?: LlmCostCall[]
  timing?: {
    searchMs: number
    /** The lexical search and its synonym variants, without the vault semantic leg's wait, scan and merge. */
    lexicalMs?: number
    llmMs?: number
    /** Each search phase's wall time in ms, so a slow run names the slow phase (@ag/tribe/25071). */
    phases?: Record<string, number>
  }
  /** Hook mode only: how the candidate search went. */
  hookSearch?: HookSearchSummary
  /** How the vault was searched, when it was: the form that ran, its terms, and the terms no node holds (29487). */
  vaultQuery?: VaultQuery
  /** Repositories whose commit messages a bare question could not read, each with why; absent when none was bound. */
  notSearched?: string[]
  /** What the vault semantic leg did, when it was asked for: degraded with its cause, or its generation and coverage. */
  vaultSemantic?: VaultSemanticReceipt
  /** Each phase skipped rather than run, or cut short (the hook's capped window); absent when none was. */
  skipped?: RecallSkip[]
  /**
   * Set when the lexical search succeeded (results is non-empty) but LLM
   * synthesis failed — the tool is BROKEN, not "no prior knowledge found".
   * The formatter must render this as a loud failure, not silently fall
   * through to printing an empty/null synthesis.
   */
  synthesisFailure?: SynthesisDiagnostics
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
}

// ============================================================================
// Synthesis failure diagnostics
// ============================================================================
//
// Defined here (not in synthesize.ts) so both synthesize.ts and its callers
// (history/search.ts's recall(), lib/search.ts's formatter) can import them
// without a synthesize.ts <-> recall-shared.ts import cycle.

/** One model actually queried during synthesis, and what happened to it. */
export interface SynthesisAttempt {
  modelId: string
  provider: string
  status: "ok" | "timeout" | "error"
  error?: string
  elapsedMs: number
  /** The budget THIS attempt's batch was given — its fair share, not the total. */
  timeoutMs: number
}

/** Budget accounting for one race batch (up to 2 models racing together). */
export interface SynthesisBatchAccounting {
  modelIds: string[]
  /** Remaining budget when this batch started. */
  budgetAtStartMs: number
  /** This batch's fair share of that remaining budget. */
  allocatedMs: number
  /** Actual wall-clock time the batch took. */
  elapsedMs: number
  timedOut: boolean
}

/** A candidate model that was considered but never queried, and why. */
export interface ExcludedProvider {
  provider: string
  modelId: string
  reason: string
}

/**
 * Full "what happened" record for a failed synthesis — everything a caller
 * needs to diagnose the failure without a second run. § Fail Loud: what I
 * queried, where I looked, what I excluded.
 */
export interface SynthesisDiagnostics extends Partial<LlmCostFields> {
  /** Original monetary call facts, including failed attempts, when recorded. */
  calls?: LlmCostCall[]
  /**
   * One-line human summary of what went wrong — the SAME text as the
   * thrown error's `.message`. Some failure modes (e.g. no LLM backend
   * configured at all) have nothing structured to report beyond this, so
   * the formatter must always print it, not just the structured fields.
   */
  summary: string
  totalBudgetMs: number
  attempts: SynthesisAttempt[]
  batches: SynthesisBatchAccounting[]
  excludedProviders: ExcludedProvider[]
  /** Providers whose model DID get raced (whether or not it won). */
  consideredProviders: string[]
  /**
   * The raw JS stack trace of the failure, kept for debugging but never the
   * primary signal — the formatter must print the structured fields above
   * first and this last, de-emphasized.
   */
  rawStack?: string
}

/**
 * Thrown when synthesis cannot produce an answer. Carries `.diagnostics` so
 * a caller with lexical results in hand (recall()) can report "the tool is
 * broken, here's exactly what happened" instead of just `.message`.
 */
export class SynthesisFailure extends Error {
  readonly diagnostics: SynthesisDiagnostics
  constructor(message: string, diagnostics: SynthesisDiagnostics) {
    super(message)
    this.name = "SynthesisFailure"
    this.diagnostics = diagnostics
  }
}

/**
 * A `--timeout` value worth suggesting to a caller retrying after a
 * failure — double the original budget, or 5s past the slowest attempt
 * actually seen, whichever is larger. Shared by the one-sentence summary
 * (synthesize.ts) and the "Next steps" detail (lib/search.ts) so the two
 * never quote different numbers for the same failure.
 */
export function suggestRetryTimeoutMs(totalBudgetMs: number, attempts: SynthesisAttempt[]): number {
  const slowestMs = attempts.reduce((max, a) => Math.max(max, a.elapsedMs), 0)
  return Math.max(totalBudgetMs * 2, slowestMs + 5000)
}
