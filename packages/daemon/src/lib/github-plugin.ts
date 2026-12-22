/**
 * Tribe plugin: GitHub upstream watchlist — the one GitHub feed the fleet reads.
 *
 * Polls the issues and PRs on the watchlist (`tribe watch add <url>`) and routes
 * each new comment, review, state change and merge to the owning seat (see
 * github-watchlist-poller.ts). Reads are ANONYMOUS: the watched upstream repos are
 * public, so no token, no key and never the operator's `gh` login (#33176). A
 * private repo, a refusal or a low anonymous budget raises the `github`/
 * `watchlist`/`poll-failed` incident to @chief by name.
 *
 * #43637 removed the rest of this plugin: the github:push/pr/issue/workflow
 * broadcasts (nothing read them), the main/release CI-failure incident (component
 * CI reds reach @dev/fixer through tools/component-ci-reader.ts, dev main reds
 * through the post-merge tests), repo-wide watching (it read the events feed) and
 * the rate monitor. Its env settings are ignored, and the start line says so.
 */

import { atomicWriteFileSync } from "@bearly/durable-file"
import { createLogger } from "loggily"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { resolveGitHubWatchlistPath } from "tribe-wire/lib/github-watchlist"
import { resolveGitHubWatchlistCursorPath, openGitHubWatchlistCursorStore } from "./github-watchlist-cursor-store.ts"
import { createWatchlistPoller, type WatchlistFetchResult } from "./github-watchlist-poller.ts"
import { createTimers } from "tribe-wire/timers"
import { startSingleFlightTicker } from "./single-flight-ticker.ts"
import type { TribePluginApi } from "./plugin-api.ts"

const log = createLogger("tribe:github")

/** Anonymous REST budget is 60 calls an hour per host; a poll costs 2 calls per issue, 4 per PR. */
export const GITHUB_WATCHLIST_POLL_INTERVAL_MS = 10 * 60_000

/** Settings of the parts #43637 removed: set, they do nothing, so the start line names them. */
export const GITHUB_REMOVED_SETTINGS = [
  "GITHUB_TOKEN",
  "GITHUB_POLL_INTERVAL",
  "GITHUB_EVENTS",
  "GITHUB_WORKFLOW_NOTIFY",
  "GITHUB_WORKFLOW_INCIDENT_OWNER",
  "GITHUB_WORKFLOW_INCIDENT_WATCHERS",
  "HEALTH_GH_RATELIMIT_WARNING",
] as const

export const GITHUB_PLUGIN_START_NOTICE =
  "github: watchlist only, anonymous reads (#43637). Removed: the github:push/pr/issue/workflow broadcasts, " +
  "the main/release CI-failure incident (component CI reds reach @dev/fixer through component-ci-reader), " +
  "repo-wide watching and the rate monitor."

/** One warn naming every removed setting still declared, or null when none is. */
export function formatRemovedSettingsWarning(env: Readonly<Record<string, string | undefined>>): string | null {
  const set = GITHUB_REMOVED_SETTINGS.filter((name) => (env[name]?.trim() ?? "") !== "")
  if (set.length === 0) return null
  return `github: ignoring ${set.join(", ")}: the parts they configured were removed in #43637; drop them from the wire service declaration`
}

const GITHUB_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "tribe-github-watchlist/0.2.0",
}

// ETag / Last-Modified cache: an unchanged item answers 304 with the cached body.
const etagCache = new Map<string, { etag?: string; lastModified?: string; data: unknown }>()
const ETAG_CACHE_MAX = 400

/**
 * Persist the response cache across daemon restarts (#44339): a cold cache re-fetches every
 * watched item in full, which is how restarts burned the anonymous budget. A 304 costs nothing
 * against the primary limit, so a warm cache keeps polling under it. Fail loud on a corrupt
 * file, the cursor store's precedent: a silent cold start is the bug being fixed.
 */
export function loadGitHubResponseCache(path: string): void {
  if (!existsSync(path)) return
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(
      `GitHub response cache ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`GitHub response cache ${path} must be an object of URL to cached response`)
  }
  etagCache.clear()
  for (const [url, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue
    const entry = value as { etag?: unknown; lastModified?: unknown; data?: unknown }
    etagCache.set(url, {
      ...(typeof entry.etag === "string" ? { etag: entry.etag } : {}),
      ...(typeof entry.lastModified === "string" ? { lastModified: entry.lastModified } : {}),
      data: entry.data,
    })
  }
}

export function persistGitHubResponseCache(path: string): void {
  atomicWriteFileSync(path, `${JSON.stringify(Object.fromEntries(etagCache))}\n`, 0o600)
}

let rateLimitRemaining = 60
let rateLimitTotal = 60

/**
 * Rate-limit metadata attached to a ghFetch error so the POLL LOOP (not the
 * per-request warn) owns the response: pause polling until the budget resets
 * instead of hammering every repo every tick (km ci-github-rate-limits).
 *
 * `primary` = the hourly REST budget (403 + "rate limit" body, or
 * x-ratelimit-remaining: 0). `secondary` = abuse/burst detection (429, or a
 * retry-after header). resetAtMs is null when GitHub sent no usable header —
 * callers apply their own default pause.
 */
export interface RateLimitInfo {
  kind: "primary" | "secondary"
  resetAtMs: number | null
}

/** Extract the RateLimitInfo a ghFetch error carries, if any. */
export function rateLimitInfoOf(err: unknown): RateLimitInfo | null {
  const info = (err as { rateLimit?: RateLimitInfo } | null)?.rateLimit
  return info ?? null
}

export function detectRateLimit(res: Response, body: string): RateLimitInfo | null {
  const retryAfterSec = parseInt(res.headers.get("retry-after") ?? "", 10)
  if (res.status === 429 || Number.isFinite(retryAfterSec)) {
    return {
      kind: "secondary",
      resetAtMs: Number.isFinite(retryAfterSec) ? Date.now() + retryAfterSec * 1000 : null,
    }
  }
  const remaining = parseInt(res.headers.get("x-ratelimit-remaining") ?? "", 10)
  if (res.status === 403 && (/rate limit/i.test(body) || remaining === 0)) {
    const resetSec = parseInt(res.headers.get("x-ratelimit-reset") ?? "", 10)
    return { kind: "primary", resetAtMs: Number.isFinite(resetSec) ? resetSec * 1000 : null }
  }
  return null
}

/**
 * One anonymous GitHub REST read. Sends no Authorization header, whatever the
 * environment holds (#33176, #43637).
 */
export async function ghFetchWithMeta<T>(
  path: string,
  options: { readonly apiBaseUrl?: string; readonly fetchFn?: typeof fetch } = {},
): Promise<WatchlistFetchResult<T>> {
  const base = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "")
  const url = `${base}${path}`
  const reqHeaders: Record<string, string> = { ...GITHUB_REQUEST_HEADERS }
  const cached = etagCache.get(url)
  if (cached?.etag) reqHeaders["If-None-Match"] = cached.etag
  if (cached?.lastModified) reqHeaders["If-Modified-Since"] = cached.lastModified

  const res = await (options.fetchFn ?? fetch)(url, { headers: reqHeaders })

  const remainingRaw = res.headers.get("x-ratelimit-remaining")
  const limitRaw = res.headers.get("x-ratelimit-limit")
  const pollIntervalRaw = res.headers.get("x-poll-interval")
  const parsedRemaining = remainingRaw !== null ? parseInt(remainingRaw, 10) : Number.NaN
  const parsedTotal = limitRaw !== null ? parseInt(limitRaw, 10) : Number.NaN
  const parsedPollInterval = pollIntervalRaw !== null ? parseInt(pollIntervalRaw, 10) : Number.NaN
  if (Number.isFinite(parsedRemaining)) rateLimitRemaining = parsedRemaining
  if (Number.isFinite(parsedTotal)) rateLimitTotal = parsedTotal

  const meta = {
    ...(Number.isFinite(parsedRemaining) ? { rateLimitRemaining: parsedRemaining } : {}),
    ...(Number.isFinite(parsedTotal) ? { rateLimitTotal: parsedTotal } : {}),
    ...(Number.isFinite(parsedPollInterval) && parsedPollInterval > 0 ? { pollIntervalSec: parsedPollInterval } : {}),
  }

  if (res.status === 304 && cached) return { data: cached.data as T, ...meta }

  if (!res.ok) {
    const body = await res.text()
    const err = new Error(`GitHub API ${res.status}: ${body.slice(0, 200)}`)
    const rateLimit = detectRateLimit(res, body)
    if (rateLimit) Object.assign(err, { rateLimit })
    throw err
  }

  const data = (await res.json()) as T
  const etag = res.headers.get("etag") ?? undefined
  const lastModified = res.headers.get("last-modified") ?? undefined
  if (etag || lastModified) {
    etagCache.set(url, { etag, lastModified, data })
    if (etagCache.size > ETAG_CACHE_MAX) {
      const oldest = etagCache.keys().next().value
      if (oldest !== undefined) etagCache.delete(oldest)
    }
  }
  return { data, ...meta }
}

export interface PollError {
  repo: string
  message: string
}

/**
 * Summarize a batch of per-repo poll failures for the warn line.
 *
 * The old summary hardcoded "(network issue)" — asserting a cause the code
 * never determined, while the real per-repo errors went to log.debug (which
 * the daemon discards). A rate-limit burst and a DNS blip were
 * indistinguishable from the tribe side (km 19779).
 *
 * Buckets: "rate-limited" (GitHub rate-limit body), "HTTP <status>" (any other
 * API error response — reads are anonymous since #43637, so a private or missing
 * repo answers 404), "network/fetch" (no response at all). Reports bucket counts
 * plus one sample message and the last-seen rate-limit budget so the cause is
 * auditable from the warn line alone.
 */
export function summarizePollErrors(errors: PollError[], remaining: number, total: number): string {
  const classOf = (msg: string): string => {
    if (/rate limit/i.test(msg)) return "rate-limited"
    const status = msg.match(/GitHub API (\d{3})/)?.[1]
    if (status) return `HTTP ${status}`
    return "network/fetch"
  }
  const counts = new Map<string, number>()
  for (const e of errors) {
    const cls = classOf(e.message)
    counts.set(cls, (counts.get(cls) ?? 0) + 1)
  }
  const buckets = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([cls, n]) => `${cls}×${n}`)
    .join(", ")
  const sample = errors[0]
  if (sample === undefined) throw new Error("summarizePollErrors requires at least one poll error")
  // Collapse whitespace so a raw multi-line API payload in the error body
  // can never spray log-line-shaped content into the warn (the defang layer
  // otherwise redacts each sprayed line into `[n]` noise in member panes).
  const sampleMsg = sample.message.replace(/\s+/g, " ").slice(0, 120)
  return `${buckets}; sample ${sample.repo}: ${sampleMsg}; rate limit ${remaining}/${total}`
}

// ---------------------------------------------------------------------------
// Poll health — pause/backoff gate + warn dedup
// ---------------------------------------------------------------------------

/** Escalating pause steps for an all-repos-down outage (network or API). */
const OUTAGE_BACKOFF_STEPS_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000]
/** Re-warn at most this often while the same failure signature persists. */
const WARN_HEARTBEAT_MS = 10 * 60_000
/** Pause when rate-limited but GitHub sent no usable reset header. */
const RATE_LIMIT_DEFAULT_PAUSE_MS = 15 * 60_000
/** Never pause longer than this, even if the reset header says so. */
const PAUSE_CAP_MS = 90 * 60_000
/** Slack past the advertised reset so we don't resume a second early. */
const RATE_LIMIT_RESUME_SLACK_MS = 30_000

export interface PollReport {
  /** Warn line to emit, or null when deduped/quiet. */
  warn: string | null
  /** Info line (pause/resume/recovery notes), or null. */
  info: string | null
}

export interface PollHealth {
  /**
   * Call at the top of a poll tick. `skip: true` means the gate is paused
   * (rate-limit or outage backoff) — do not poll. On the first tick after a
   * pause expires, `info` carries a resume note (emit once).
   */
  checkGate(): { skip: boolean; info: string | null }
  /**
   * Report a completed poll pass for one leg ("watchlist").
   * Owns rate-limit pausing, outage backoff, warn dedup, and recovery notes.
   */
  report(
    leg: string,
    result: {
      errors: PollError[]
      repoCount: number
      rateLimit: RateLimitInfo | null
      rateLimitRemaining?: number
      rateLimitTotal?: number
    },
  ): PollReport
}

/**
 * Shared poll-health gate for the GitHub plugin's polling legs.
 *
 * Why this exists (km ci-github-rate-limits + tribe-server-health-rollout,
 * 2026-07-02): during a rate-limit burst or a network outage the old code
 * kept polling every repo every tick and emitted an identical
 * "N/N repos failed" warn each time — 23/23-repo warn floods every 60s,
 * with raw API payload samples, sprayed into the daemon log and (post-defang)
 * into member panes. The fix is state, not louder logging:
 *
 * - RATE LIMIT: polling PAUSES until x-ratelimit-reset (+30s slack, capped),
 *   warned ONCE with the reset time; one resume note on expiry. The pause is
 *   shared across legs — one budget, one clock.
 * - OUTAGE (every repo failed): escalating pause 2m → 5m → 15m, warned once
 *   per escalation; recovery note when a poll succeeds again.
 * - WARN DEDUP: an unchanged failure signature (same leg, same class×count
 *   buckets) re-warns at most every 10 min, with a suppressed-count suffix;
 *   a changed signature warns immediately. Recovery (errors → 0 after a
 *   warned state) emits one info line.
 *
 * Pure state machine over injected `now` — no timers, fully unit-testable.
 * retire-when: the watchlist moves from polling to webhook/push topology —
 * delete together with the poller.
 */
export function createPollHealth(now: () => number = Date.now): PollHealth {
  let pausedUntilMs = 0
  let pauseReason: "rate-limit" | "outage" | null = null
  let outageStep = -1 // index into OUTAGE_BACKOFF_STEPS_MS; -1 = healthy
  const legs = new Map<string, { signature: string; lastWarnAtMs: number; suppressed: number }>()

  const fmtMin = (ms: number): string => `${Math.max(1, Math.round(ms / 60_000))}min`

  function pause(reason: "rate-limit" | "outage", untilMs: number): void {
    pausedUntilMs = Math.min(untilMs, now() + PAUSE_CAP_MS)
    pauseReason = reason
  }

  return {
    checkGate() {
      if (pausedUntilMs > now()) return { skip: true, info: null }
      if (pauseReason !== null) {
        // Pause just expired — resume and say so once.
        const reason = pauseReason
        pauseReason = null
        pausedUntilMs = 0
        return { skip: false, info: `github polling resumed after ${reason} pause` }
      }
      return { skip: false, info: null }
    },

    report(
      leg,
      { errors, repoCount, rateLimit, rateLimitRemaining: reportedRemaining, rateLimitTotal: reportedTotal },
    ) {
      const state = legs.get(leg) ?? { signature: "", lastWarnAtMs: 0, suppressed: 0 }
      legs.set(leg, state)

      // --- Recovery: clean poll after a warned state ---
      if (errors.length === 0) {
        let info: string | null = null
        if (state.signature !== "") {
          info = `github ${leg}: recovered — all repos polling clean`
          state.signature = ""
          state.lastWarnAtMs = 0
          state.suppressed = 0
        }
        if (outageStep >= 0) outageStep = -1
        return { warn: null, info }
      }

      const summary = summarizePollErrors(
        errors,
        reportedRemaining ?? rateLimitRemaining,
        reportedTotal ?? rateLimitTotal,
      )

      // --- Rate limit: pause polling until the budget resets, warn once ---
      if (rateLimit) {
        const alreadyPaused = pauseReason === "rate-limit" && pausedUntilMs > now()
        const untilMs = (rateLimit.resetAtMs ?? now() + RATE_LIMIT_DEFAULT_PAUSE_MS) + RATE_LIMIT_RESUME_SLACK_MS
        // Floor at 5min: a stale/past reset header must not degrade into a
        // warn-per-minute loop — the exact failure shape this gate removes.
        pause("rate-limit", Math.max(untilMs, now() + 5 * 60_000))
        if (alreadyPaused) return { warn: null, info: null }
        return {
          warn:
            `github ${leg}: ${rateLimit.kind} rate limit hit — PAUSING all github polling ` +
            `for ${fmtMin(pausedUntilMs - now())} (until budget reset) — ${summary}`,
          info: null,
        }
      }

      // --- Outage: every repo failed → escalating backoff ---
      if (errors.length >= repoCount && repoCount > 0) {
        outageStep = Math.min(outageStep + 1, OUTAGE_BACKOFF_STEPS_MS.length - 1)
        const stepMs = OUTAGE_BACKOFF_STEPS_MS[outageStep]
        if (stepMs === undefined) throw new Error(`outage backoff step ${outageStep} is not configured`)
        pause("outage", now() + stepMs)
        state.signature = `outage:${errors.length}/${repoCount}`
        state.lastWarnAtMs = now()
        return {
          warn:
            `github ${leg}: ${errors.length}/${repoCount} repos failed (ALL) — backing off ` +
            `${fmtMin(stepMs)} — ${summary}`,
          info: null,
        }
      }
      outageStep = -1

      // --- Partial failure: dedup identical signatures ---
      const signature = `${leg}:${summary.split("; sample")[0]}`
      const changed = signature !== state.signature
      const heartbeatDue = now() - state.lastWarnAtMs >= WARN_HEARTBEAT_MS
      if (!changed && !heartbeatDue) {
        state.suppressed++
        return { warn: null, info: null }
      }
      const suffix = state.suppressed > 0 ? ` (${state.suppressed} identical warns suppressed)` : ""
      state.signature = signature
      state.lastWarnAtMs = now()
      state.suppressed = 0
      return {
        warn: `github ${leg}: ${errors.length}/${repoCount} repos failed — ${summary}${suffix}`,
        info: null,
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

export const githubPlugin: TribePluginApi = {
  name: "github",

  available() {
    return true
  },

  start(api) {
    log.info?.(GITHUB_PLUGIN_START_NOTICE)
    const removed = formatRemovedSettingsWarning(process.env)
    if (removed !== null) log.warn?.(removed)

    const watchlistPath = resolveGitHubWatchlistPath()
    const stateDir = dirname(resolveGitHubWatchlistCursorPath())
    const responseCachePath = join(stateDir, "github-response-cache.json")
    loadGitHubResponseCache(responseCachePath)
    const cursorStore = openGitHubWatchlistCursorStore({ stateDir })
    const progressPath =
      process.env.TRIBE_GITHUB_WATCHLIST_PROGRESS === "1" ? join(stateDir, "github-watchlist-progress") : undefined
    const poller = createWatchlistPoller({
      watchlistPath,
      cursorStore,
      api: {
        send: (recipient, content, type, beadId, classification) =>
          api.send(recipient, content, type, beadId, classification),
      },
      pollHealth: createPollHealth(),
      fetchJson: <T>(path: string) => ghFetchWithMeta<T>(path),
      incidentOwner: "@chief",
      log,
    })
    log.info?.(`watchlist: ${watchlistPath}, polled every ${GITHUB_WATCHLIST_POLL_INTERVAL_MS / 60_000}min`)

    const ac = new AbortController()
    const timers = createTimers(ac.signal)
    let budgetResetRetry: ReturnType<typeof timers.setTimeout> | undefined
    const ticker = startSingleFlightTicker({
      name: "github-watchlist-poll",
      intervalMs: GITHUB_WATCHLIST_POLL_INTERVAL_MS,
      run: async () => {
        const tick = await poller.pollOnce()
        persistGitHubResponseCache(responseCachePath)
        // A starved poller that read the reset instant off the free probe retries just past it,
        // instead of waiting for the next 10-minute tick that usually lands after another
        // anonymous caller on the shared IP has taken the fresh window (#45104).
        if (tick.retryAtMs !== undefined) {
          if (budgetResetRetry !== undefined) timers.clearTimeout(budgetResetRetry)
          budgetResetRetry = timers.setTimeout(
            () => {
              budgetResetRetry = undefined
              void ticker.tick()
            },
            Math.max(0, tick.retryAtMs - Date.now()) + 2_000,
          )
        }
        if (progressPath === undefined) return
        try {
          atomicWriteFileSync(progressPath, "", 0o600)
        } catch (cause) {
          throw new Error(`could not write GitHub watchlist progress marker ${progressPath}: ${String(cause)}`, {
            cause,
          })
        }
      },
      timers,
      log: { warn: (message) => log.warn?.(message), error: (message) => log.error?.(message) },
    })
    timers.setTimeout(() => ticker.tick(), 2_000)

    return () => {
      ac.abort()
      cursorStore.save(cursorStore.state)
      persistGitHubResponseCache(responseCachePath)
    }
  },

  instructions() {
    return "- GitHub watchlist: `tribe watch add <issue or PR url> --owner <seat> [--interval 24h]` routes its replies, reviews and merges to that seat"
  },
}
