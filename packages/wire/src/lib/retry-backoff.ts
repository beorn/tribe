/**
 * The ONE bounded retry backoff for a wake that failed to reach its seat.
 *
 * Two callers share it, and must not drift apart: the daemon's broadcast
 * coalescer retrying a failed socket write (#38676) and the stdio adapter
 * retrying a failed hosted webhook wake (#41281). It lives here, in the wire
 * package, because the daemon already depends on tribe-wire and the wire
 * cannot depend on the daemon.
 *
 * Bounded on purpose: a transport that is re-attaching comes back in seconds,
 * so the ceiling stays short and no caller grows a long-lived timer. The base
 * is a floor, not a schedule; a base of 0 (batching disabled) uses 400 ms.
 */
export const RETRY_BACKOFF_FLOOR_MS = 400
export const RETRY_BACKOFF_MAX_MS = 5_000

export function boundedRetryDelayMs(attempt: number, opts: { baseMs?: number; maxMs?: number } = {}): number {
  const base = opts.baseMs === undefined || opts.baseMs === 0 ? RETRY_BACKOFF_FLOOR_MS : opts.baseMs
  return Math.min(base * 2 ** Math.min(attempt, 5), opts.maxMs ?? RETRY_BACKOFF_MAX_MS)
}
