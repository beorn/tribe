/**
 * recall.ts - Orchestrator: re-exports public API from focused modules
 *
 * Search + synthesize Claude Code session history.
 * Split into:
 *   - search.ts: FTS5 search logic, query building, result scoring
 *   - synthesize.ts: LLM synthesis, model racing
 *   - scanner.ts: Session file scanning, diagnostics
 */

// search.ts — core search function, query building, result scoring
export {
  setRecallLogging,
  parseTimeToMs,
  expandQueryVariants,
  boostedRank,
  recall,
  type RecallOptions,
  type RecallResult,
  type RecallSearchResult,
  type IndexProvenance,
} from "./search.ts"

// recall-shared.ts — synthesis failure diagnostics (surfaced on RecallResult.synthesisFailure)
export {
  SynthesisFailure,
  suggestRetryTimeoutMs,
  type SynthesisAttempt,
  type SynthesisBatchAccounting,
  type ExcludedProvider,
  type SynthesisDiagnostics,
} from "./recall-shared.ts"

// synthesize.ts — LLM synthesis, model racing
export {
  SYNTHESIS_PROMPT,
  raceLlmModels,
  synthesizeResults,
  formatResultsForLlm,
  type LlmRaceModelResult,
  type LlmRaceResult,
  type SynthesisResult,
} from "./synthesize.ts"

// scanner.ts — session file scanning, diagnostics
export { reviewMemorySystem, type ReviewResult } from "./scanner.ts"
