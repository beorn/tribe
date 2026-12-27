/**
 * How much a search may cost: the one place its caps are stated.
 *
 * Measured 2026-09-23 on the live 13 GB index, opened read-only at load 30 to 45: the exact path's COUNT over every
 * match costs up to 10x its ranked search cold (yrd*: 36 s against 3.4 s). An FTS-native candidate pass (top N by bm25,
 * then join, window and collapse) was slower than ranking the window first on 84 of 150 real questions, so the capped
 * mode ranks the window first (@cto re-ruling 516d4c10).
 */

/** Hold at most this many eligible matching IDs before per-document scoring; overflow is reported (29482). */
export const HOOK_CANDIDATE_LIMIT = 1000

/**
 * Exact mode's equivalent bound: eligible ids are held by an unranked, index-driven pass before bm25 scores them,
 * and an overflow is reported as an approximation (@ag/recall/29622, @cto 2026-11-30).
 *
 * Measured 2026-11-30 on the live 23 GB index (8.1M messages), read-only statements, CPU seconds so host load does
 * not distort them: ranking every match of a broad six-term query cost 7.06 s CPU over 707,435 matches, while
 * counting them cost 0.07 s and re-reading held ids cost 0.11 s. Per-document scoring is therefore about 10 µs, so
 * 20,000 held ids stay under half a second of scoring and leave the 3 s stateless query budget intact.
 */
export const MESSAGE_RANK_CANDIDATE_LIMIT = 20_000
