/**
 * recall.ts - Orchestrator: re-exports public API from focused modules
 *
 * Search Claude Code session history.
 * Split into:
 *   - search.ts: FTS5 search logic, query building, result scoring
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

// scanner.ts — session file scanning, diagnostics
export { reviewMemorySystem, type ReviewResult } from "./scanner.ts"
