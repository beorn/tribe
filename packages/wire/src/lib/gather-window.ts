/**
 * The ONE wake gather window: a trailing debounce with an optional max-wait.
 *
 * `arm()` (re)schedules `fire` for `quietMs` after the latest arm, but never
 * later than `maxMs` after the first arm of this window; absent `maxMs` means
 * no cap. Two callers, two settings (@cto a54f8c54):
 *   - the daemon's broadcast coalescer, `{ quietMs: batchMs, maxMs: batchMs }`:
 *     the window opens on the first event and closes `batchMs` later, whatever
 *     arrives in between (its 400 ms behaviour, unchanged);
 *   - the stdio adapter's hosted webhook wake (#41281), `{ quietMs: 2000,
 *     maxMs: 5000 }`: rows a second apart share one POST, and a steady stream
 *     still POSTs at least every 5 s.
 *
 * A re-arm that would not move the deadline leaves the timer alone, so a fixed
 * window schedules exactly one timer, as the coalescer always did. The timers
 * are injectable so tests drive them without leaking real ones.
 */
export type GatherWindowOptions = {
  readonly quietMs: number
  /** Cap from the first arm of a window; absent means no cap. */
  readonly maxMs?: number
  readonly fire: () => void
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (timer: unknown) => void
}

export type GatherWindow = {
  /** Open the window, or push its deadline out to `quietMs` from now (never past the cap). */
  arm(): void
  /** Close the window without firing. */
  cancel(): void
  armed(): boolean
}

export function createGatherWindow(opts: GatherWindowOptions): GatherWindow {
  const now = opts.now ?? Date.now
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? ((t: unknown) => clearTimeout(t as Parameters<typeof clearTimeout>[0]))
  let timer: unknown = null
  let firstArmMs = 0
  let deadlineMs = 0

  function cancel(): void {
    if (timer === null) return
    clearTimer(timer)
    timer = null
  }

  return {
    arm() {
      const at = now()
      if (timer === null) firstArmMs = at
      const deadline = Math.min(at + opts.quietMs, firstArmMs + (opts.maxMs ?? Number.POSITIVE_INFINITY))
      if (timer !== null && deadline === deadlineMs) return
      cancel()
      deadlineMs = deadline
      timer = setTimer(
        () => {
          timer = null
          opts.fire()
        },
        Math.max(0, deadline - at),
      )
    },
    cancel,
    armed: () => timer !== null,
  }
}
