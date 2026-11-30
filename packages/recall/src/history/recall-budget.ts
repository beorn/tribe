/**
 * The prompt hook's recall budget: the one place it is stated (@ag/tribe/25071 row 2, @cto ruling 2026-09-23 on
 * packet /hh/var/@dev/11/25071/r2/packet.md).
 *
 * Measured before the ruling, 2026-09-23, on the live 13 GB index opened read-only at load 30 to 45:
 * - under the 5 s stopgap, 24 of 62 prompts that reached recall hit the wall; recall p50 was 1.45 s;
 * - the exact path's COUNT over every match costs up to 10x its ranked search cold (yrd*: 36 s against 3.4 s), and
 *   the session-depth corroboration's GROUP BY over every all-time match took 14.5 s on tribe*;
 * - an FTS-native candidate pass (top N by bm25, then join, window and collapse) took 36 to 775 ms at N=1000 and 52
 *   to 686 ms at N=5000, median about 400 ms either way (candidate-pass-cost.txt), on single anchors. On real prompts
 *   (about 160 characters of common words) that pass was slower than exact's window-first ranking on 84 of 150, so
 *   hook mode ranks the window first (@cto re-ruling 516d4c10; /hh/var/@dev/11/25071-r2/replay.jsonl).
 *
 * The prompt hook aims to finish inside 1 s; the wall is the failure bound, where recall is skipped loudly.
 */

/** The hard wall: past it the hook skips recall loudly instead of waiting (the Worker in recall-deadline.ts). */
export const RECALL_WALL_MS = 1500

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
