/**
 * @bearly/recall — barrel export
 *
 * Session history recall: FTS-indexed search over issues, documents and
 * conversations. Stateless per-call library + CLI.
 *
 * Used standalone via `bun recall` CLI, or as a dependency of /tribe
 * (the memory daemon that adds focus cache, summaries, and dedup on top).
 */

export {
  getCurrentSessionContext,
  getCurrentSessionContextWithDiagnostics,
  renderSessionBrief,
  renderSessionBriefResult,
  extractSessionFocus,
} from "./lib/session-context.ts"
export type { CurrentSessionResolution, NoSessionReason } from "./lib/session-context.ts"
export { discoverActiveSession, cwdMatches, renderDiscoveryDiagnostics } from "./lib/session-discovery.ts"
export type {
  SessionFormat,
  SessionRoot,
  SessionCandidate,
  SessionDiscoveryDiagnostics,
  SessionDiscoveryResult,
  DiscoverOptions,
} from "./lib/session-discovery.ts"
export { recall, boostedRank, expandQueryVariants, setRecallLogging, parseTimeToMs } from "./history/search.ts"
export { reviewMemorySystem } from "./history/scanner.ts"
export { RECALL_INDEX_BUSY_EXIT } from "./lib/sessions.ts"

export type {
  IndexProvenance,
  RecallOptions,
  RecallResult,
  RecallSearchResult,
  RecallSkip,
} from "./history/recall-shared.ts"
export type { ReviewResult, ReviewOptions } from "./history/scanner.ts"
