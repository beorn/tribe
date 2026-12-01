/**
 * Tribe plugin: GitHub — polls GitHub API for events and broadcasts to all sessions.
 *
 * Extracts the core polling/formatting logic from github-channel.ts (the standalone
 * MCP server) and wraps it as a TribePlugin. One daemon process becomes the GitHub
 * provider; all connected sessions receive notifications via the tribe message bus.
 *
 * Config via env vars (same as github-channel.ts):
 *   GITHUB_TOKEN / `gh auth token`  — authentication
 *   GITHUB_POLL_INTERVAL            — seconds between polls (default: 30)
 *   GITHUB_EVENTS                   — comma-separated event types (default: push,workflow_run,pull_request,issues)
 *   GITHUB_WORKFLOW_NOTIFY          — "all" | "failure" | "success" (default: "failure")
 *   GITHUB_WORKFLOW_INCIDENT_OWNER  — seat that owns main/release-tag CI failure incidents (optional; off when unset)
 *   GITHUB_WORKFLOW_INCIDENT_WATCHERS — comma-separated seats also told when such an incident opens or clears; no ball
 */

import { execSync } from "node:child_process"
import { dirname, resolve } from "node:path"
import { URLSearchParams } from "node:url"
import { createLogger } from "loggily"
import {
  openGitHubCursorStore,
  resolveGitHubCursorPath,
  resolveLegacyGitHubCursorPath,
  TRIBE_PROJECT_ROOT_ENV,
} from "./github-cursor-store.ts"
import { openGitHubWatchlistCursorStore } from "./github-watchlist-cursor-store.ts"
import {
  createWatchlistPoller,
  GITHUB_WATCHLIST_OPERATOR_SEAT,
  type WatchlistFetchResult,
} from "./github-watchlist-poller.ts"
import { resolveGitHubWatchlistPath, type GitHubWatchEntry } from "tribe-wire/lib/github-watchlist"
import { createTimers } from "./timers.ts"
import { formatAlertObservationLine } from "tribe-wire/lib/alert-observation"
import { startSingleFlightTicker } from "./single-flight-ticker.ts"
import type { TribePluginApi, TribeClientApi } from "./plugin-api.ts"

const log = createLogger("tribe:github")

// ---------------------------------------------------------------------------
// GitHub auth
// ---------------------------------------------------------------------------

export function getGitHubToken(): string | null {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  try {
    return execSync("gh auth token", { encoding: "utf-8", stdio: "pipe" }).trim()
  } catch {
    // silent-fallback-allow: absent gh auth token disables the optional GitHub plugin.
    return null
  }
}

/**
 * Human-readable label for WHERE the GitHub monitor token is sourced from, so a
 * credential-rejection warning can name the exact thing to refresh. Mirrors
 * getGitHubToken's precedence (env first, gh CLI second) but is a pure env check
 * — no subprocess — so it is safe to call on the per-failure log path. The label
 * is the config source, NOT the token value (never log the token).
 */
export function gitHubTokenSourceLabel(): string {
  return process.env.GITHUB_TOKEN ? "GITHUB_TOKEN env var" : "`gh auth token` (gh CLI login)"
}

// ---------------------------------------------------------------------------
// Repo detection
// ---------------------------------------------------------------------------

export function detectRepoFromGit(dir?: string): string | null {
  try {
    const url = execSync("git remote get-url origin", {
      cwd: dir ?? process.cwd(),
      encoding: "utf-8",
      stdio: "pipe",
    }).trim()
    const match = url.match(/github\.com[:/](.+?)(?:\.git)?$/)
    return match?.[1] ?? null
  } catch {
    // silent-fallback-allow: non-git cwd or missing origin means no GitHub repo context.
    return null
  }
}

/** Detect GitHub repo from cwd's git remote (for fast startup before API call) */
function detectLocalRepo(): string | null {
  return detectRepoFromGit()
}

/** Fetch all non-archived, non-fork repos owned by the authenticated user */
async function fetchUserRepos(headers: Record<string, string>): Promise<string[]> {
  const repos: string[] = []
  let page = 1
  while (true) {
    const batch = await ghFetch<Array<{ full_name: string; archived: boolean; fork: boolean }>>(
      `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner`,
      headers,
    )
    if (batch.length === 0) break
    for (const r of batch) {
      if (!r.archived && !r.fork) repos.push(r.full_name)
    }
    if (batch.length < 100) break
    page++
  }
  return repos
}

// ---------------------------------------------------------------------------
// GitHub API
// ---------------------------------------------------------------------------

export interface GitHubEvent {
  id: string
  type: string
  actor: { login: string }
  repo: { name: string }
  payload: Record<string, unknown>
  created_at: string
}

export interface WorkflowRun {
  id: number
  name: string
  status: string
  conclusion: string | null
  html_url: string
  head_branch: string
  head_sha: string
  run_number: number
  run_attempt?: number
  created_at: string
  updated_at: string
  /** When this attempt started; a rerun keeps `created_at` and gets a fresh value here. */
  run_started_at?: string
  actor: { login: string }
}

// ETag / Last-Modified cache — 304 responses don't count against GitHub rate limit
const etagCache = new Map<string, { etag?: string; lastModified?: string; data: unknown }>()
const ETAG_CACHE_MAX = 400

let apiCallsMade = 0
let apiCallsSaved = 0
let rateLimitRemaining = 5000
let rateLimitTotal = 5000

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

export async function ghFetchWithMeta<T>(
  path: string,
  headers: Record<string, string>,
): Promise<WatchlistFetchResult<T>> {
  const url = path.startsWith("https://") ? path : `https://api.github.com${path}`
  const reqHeaders: Record<string, string> = { ...headers }
  const cached = etagCache.get(url)
  if (cached?.etag) reqHeaders["If-None-Match"] = cached.etag
  if (cached?.lastModified) reqHeaders["If-Modified-Since"] = cached.lastModified

  const res = await fetch(url, { headers: reqHeaders })

  // Track rate limit & poll interval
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

  if (res.status === 304 && cached) {
    apiCallsSaved++
    return { data: cached.data as T, ...meta }
  }

  apiCallsMade++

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

export async function ghFetch<T>(path: string, headers: Record<string, string>): Promise<T> {
  const result = await ghFetchWithMeta<T>(path, headers)
  return result.data
}

async function fetchRepoEvents(repo: string, headers: Record<string, string>): Promise<GitHubEvent[]> {
  return ghFetch<GitHubEvent[]>(`/repos/${repo}/events?per_page=30`, headers)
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
 * Buckets: "rate-limited" (GitHub rate-limit body), "auth-401"/"auth-403"
 * (credential/permission rejection — the read-only GitHub MONITOR rail's token
 * is bad or lacks scope; this is NOT a git-SSH or integrator failure; km 20593),
 * "HTTP <status>" (any other API error response), "network/fetch" (no response
 * at all). Reports bucket counts plus one sample message and the last-seen
 * rate-limit budget so the cause is auditable from the broadcast alone.
 *
 * When an auth bucket is present, appends an actionable credential-owner note:
 * names the token source (so the owner knows WHICH credential to refresh) and
 * states that only the monitor rail is affected — git SSH and the integrator are
 * UNAFFECTED. This keeps a daemon-side monitor-credential problem from being
 * mis-read by @ci/sitrep as a CI/integration failure (km 20593). tokenSource
 * defaults to gitHubTokenSourceLabel(); pass it explicitly in tests.
 */
export function summarizePollErrors(
  errors: PollError[],
  remaining: number,
  total: number,
  tokenSource?: string,
): string {
  const classOf = (msg: string): string => {
    if (/rate limit/i.test(msg)) return "rate-limited"
    const status = msg.match(/GitHub API (\d{3})/)?.[1]
    // 401 = bad/expired credentials; non-rate-limit 403 = token lacks scope.
    // Both are credential-rail problems distinct from a transient HTTP/network blip.
    if (status === "401") return "auth-401"
    if (status === "403") return "auth-403"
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
  const base = `${buckets}; sample ${sample.repo}: ${sampleMsg}; rate limit ${remaining}/${total}`
  const hasAuth = [...counts.keys()].some((c) => c.startsWith("auth-"))
  if (!hasAuth) return base
  const src = tokenSource ?? gitHubTokenSourceLabel()
  return (
    `${base} — GitHub MONITOR-RAIL credential rejected (token source: ${src}); ` +
    `refresh with \`gh auth login\` or set GITHUB_TOKEN; git SSH + integrator UNAFFECTED`
  )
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
   * Report a completed poll pass for one leg ("events" | "workflows").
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
 * retire-when: the plugin moves from polling to webhook/push topology (the
 * AVOID leg of km ci-github-rate-limits) — delete together with the pollers.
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

async function fetchWorkflowRuns(
  repo: string,
  headers: Record<string, string>,
  status?: string,
): Promise<WorkflowRun[]> {
  const params = new URLSearchParams({ per_page: "20" })
  if (status) params.set("status", status)
  const data = await ghFetch<{ workflow_runs: WorkflowRun[] }>(
    `/repos/${repo}/actions/runs?${params.toString()}`,
    headers,
  )
  return data.workflow_runs
}

// ---------------------------------------------------------------------------
// Event selection and formatting
// ---------------------------------------------------------------------------

/**
 * Which fetched events are new since the cursor, newest first, as GitHub
 * returns them.
 *
 * `resync` means the last-seen id is not on the page: the page is older than
 * the gap, so delivering it would announce stale pushes as news. Measured
 * 2026-09-04: a yrd push from 2026-09-02T22:34Z was broadcast at 21:06Z under
 * a merge garage, three rows per poll, and read as a live main write. The
 * caller moves the cursor to the newest id and logs what it skipped, once.
 */
export function selectNewEvents(
  events: readonly GitHubEvent[],
  lastSeenId: string,
): { kind: "deliver"; events: GitHubEvent[] } | { kind: "resync"; skipped: GitHubEvent[] } {
  if (events.length === 0) return { kind: "deliver", events: [] }
  const fresh: GitHubEvent[] = []
  for (const event of events) {
    if (event.id === lastSeenId) return { kind: "deliver", events: fresh }
    fresh.push(event)
  }
  return { kind: "resync", skipped: fresh }
}

/** Events older than this at delivery are GitHub-materialized-late, not news — dropped, never broadcast, cursor still advances past them (km 24154). */
export const GITHUB_LATE_HORIZON_MS = 60 * 60 * 1000

/**
 * Split delivery-bound events into those fresh enough to broadcast and those
 * GitHub materialized too late to read as news.
 *
 * GitHub's Events API id order does not track created_at order: ids increase
 * monotonically while created_at can arrive non-monotonically, so the
 * id-based cursor above (selectNewEvents) cannot see lateness — every late
 * event still looks "new" and would otherwise be broadcast as a push that
 * just happened. Measured 2026-09-05T04:09Z: `gh api repos/beorn/hh/events
 * ?per_page=6` returned a PushEvent with id 20087977326 (the newest id on
 * the page) whose created_at was 2026-09-03T05:11:29Z — 47 hours old (km
 * 24154).
 *
 * `now` and `horizonMs` are injected so this stays a pure, deterministic
 * partition — no timers, no wall-clock dependency in tests. An event whose
 * age equals `horizonMs` exactly is fresh; one millisecond older is late.
 */
export function partitionLateEvents(
  events: readonly GitHubEvent[],
  now: number,
  horizonMs: number = GITHUB_LATE_HORIZON_MS,
): { fresh: GitHubEvent[]; late: GitHubEvent[] } {
  const fresh: GitHubEvent[] = []
  const late: GitHubEvent[] = []
  for (const event of events) {
    const ageMs = now - new Date(event.created_at).getTime()
    if (ageMs > horizonMs) late.push(event)
    else fresh.push(event)
  }
  return { fresh, late }
}

/**
 * The exact warn line for a repo's late events dropped at delivery — pulled
 * into a pure function so its shape is unit-tested without pollEvents'
 * network I/O. Throws on an empty list rather than printing an undefined
 * range; callers only invoke this when partitionLateEvents reports at least
 * one late event (km 24154).
 *
 * THE RANGE IS TAKEN BY TIME, NEVER BY POSITION. This used to read `late[0]`
 * as newest and the last element as oldest, on the strength of a comment
 * saying the list is newest-first "matching selectNewEvents' order". That is
 * true by ID — which is what selectNewEvents sorts by — and this whole feature
 * exists because GitHub emits ids ascending while `created_at` does NOT. So
 * position was exactly the wrong proxy for chronology on the only input this
 * ever sees, and the printed range inverted whenever the late set was
 * non-monotonic. Live specimen 2026-09-07: `(…T17:40:04Z..…T16:07:56Z)`.
 *
 * Lexicographic comparison IS chronological here: the Events API stamps
 * `created_at` as fixed-width ISO-8601 in UTC (`2026-09-05T16:07:56Z`), so
 * string order and time order coincide without parsing a Date per event.
 */
export function formatLateEventsWarning(repo: string, late: readonly GitHubEvent[]): string {
  const first = late[0]
  if (first === undefined) {
    throw new Error("formatLateEventsWarning requires at least one late event")
  }
  let oldest = first.created_at
  let newest = first.created_at
  for (const event of late) {
    if (event.created_at < oldest) oldest = event.created_at
    if (event.created_at > newest) newest = event.created_at
  }
  return (
    `github events: ${late.length} late events for ${repo} ` +
    `(${oldest}..${newest}) not broadcast; GitHub materialized them late`
  )
}

export type FormattedEvent =
  | { kind: "notice"; line: string; type: string; url: string }
  /** The event's type is not in GITHUB_EVENTS: a legitimate no-op. */
  | { kind: "unsubscribed" }
  /** A subscribed event whose payload lacks a field the notice needs. Logged by the caller, never announced. */
  | { kind: "malformed"; reason: string }

const str = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null)
const int = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) ? value : null)
const obj = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
const firstLine = (value: unknown): string => (str(value)?.split("\n")[0] ?? "").slice(0, 80)

export function formatEvent(event: GitHubEvent, eventTypes: string[]): FormattedEvent {
  const actor = event.actor.login
  const repo = event.repo.name
  const payload = event.payload
  const notice = (line: string, type: string, url: string): FormattedEvent => ({ kind: "notice", line, type, url })
  const malformed = (missing: string): FormattedEvent => ({
    kind: "malformed",
    reason: `${event.type} ${event.id} on ${repo} carries no ${missing}; nothing announced`,
  })

  // GitHub's Events API trims `payload.pull_request` to base, head, id, number
  // and url (measured 2026-09-05 with `gh api repos/<r>/events` across every
  // PullRequestEvent on three repos back to August): no title, no html_url.
  // Interpolating those printed "PR #16: undefined undefined" on every PR
  // notice the plugin ever sent. A notice is built from what the payload
  // guarantees, the PR page URL is derived from the number, and a title rides
  // along only when one arrives (webhook deliveries carry the full object).
  const pr = obj(payload.pull_request)
  const prNumber = int(payload.number) ?? int(pr?.number)
  const prUrl = (number: number): string => `https://github.com/${repo}/pull/${number}`
  const issueUrl = (number: number): string => `https://github.com/${repo}/issues/${number}`
  const prRefs = (): string => {
    const head = str(obj(pr?.head)?.ref)
    const base = str(obj(pr?.base)?.ref)
    return head !== null && base !== null ? ` (${head} → ${base})` : ""
  }
  const titled = (title: unknown): string => {
    const text = str(title)
    return text === null ? "" : `: ${text}`
  }

  switch (event.type) {
    case "PushEvent": {
      if (!eventTypes.includes("push")) return { kind: "unsubscribed" }
      const commits = payload.commits as Array<{ sha: string; message: string }> | undefined
      const count = commits?.length ?? (payload.distinct_size as number) ?? (payload.size as number) ?? 0
      const branch = (payload.ref as string)?.replace("refs/heads/", "") ?? "unknown"
      const lastMsg = commits?.[commits.length - 1]?.message?.split("\n")[0] ?? ""
      const url = `https://github.com/${repo}/compare/${(payload.before as string)?.slice(0, 7)}...${(payload.head as string)?.slice(0, 7)}`
      const countStr = count > 0 ? `${count} commit${count !== 1 ? "s" : ""}` : "changes"
      // The push's own time travels in the line. A row delivered late — after a
      // daemon restart or a cursor resync — must not read as a push that just
      // happened: on 2026-09-04 four day-old pushes were announced as fresh
      // main writes under a merge garage and cost four investigations.
      const tail = lastMsg ? ` — ${lastMsg}` : ""
      return notice(`${repo}: ${actor} pushed ${countStr} to ${branch} at ${event.created_at}${tail}`, "push", url)
    }

    case "PullRequestEvent": {
      if (!eventTypes.includes("pull_request")) return { kind: "unsubscribed" }
      const action = str(payload.action)
      if (action === null) return malformed("action")
      if (prNumber === null) return malformed("pull request number")
      return notice(
        `[pr] ${repo}: ${actor} ${action} PR #${prNumber}${prRefs()}${titled(pr?.title)}`,
        "pr",
        str(pr?.html_url) ?? prUrl(prNumber),
      )
    }

    case "PullRequestReviewEvent": {
      if (!eventTypes.includes("pull_request")) return { kind: "unsubscribed" }
      const review = obj(payload.review)
      const state = str(review?.state)
      if (state === null) return malformed("review state")
      if (prNumber === null) return malformed("pull request number")
      return notice(
        `[review] ${repo}: ${actor} ${state} review on PR #${prNumber}${titled(pr?.title)}`,
        "pr",
        str(review?.html_url) ?? prUrl(prNumber),
      )
    }

    case "PullRequestReviewCommentEvent": {
      if (!eventTypes.includes("pull_request")) return { kind: "unsubscribed" }
      const comment = obj(payload.comment)
      if (comment === null) return malformed("comment")
      if (prNumber === null) return malformed("pull request number")
      return notice(
        `[pr-comment] ${repo}: ${actor} commented on PR #${prNumber}: ${firstLine(comment.body)}`,
        "pr",
        str(comment.html_url) ?? prUrl(prNumber),
      )
    }

    case "IssuesEvent": {
      if (!eventTypes.includes("issues")) return { kind: "unsubscribed" }
      const issue = obj(payload.issue)
      const number = int(issue?.number)
      const action = str(payload.action)
      if (action === null) return malformed("action")
      if (number === null) return malformed("issue number")
      return notice(
        `[issue] ${repo}: ${actor} ${action} #${number}${titled(issue?.title)}`,
        "issue",
        str(issue?.html_url) ?? issueUrl(number),
      )
    }

    case "IssueCommentEvent": {
      if (!eventTypes.includes("issues")) return { kind: "unsubscribed" }
      const issue = obj(payload.issue)
      const comment = obj(payload.comment)
      const number = int(issue?.number)
      if (comment === null) return malformed("comment")
      if (number === null) return malformed("issue number")
      return notice(
        `[issue-comment] ${repo}: ${actor} on #${number}: ${firstLine(comment.body)}`,
        "issue",
        str(comment.html_url) ?? issueUrl(number),
      )
    }

    default:
      return { kind: "unsubscribed" }
  }
}

// ---------------------------------------------------------------------------
// Workflow run incident routing
// ---------------------------------------------------------------------------

/**
 * A completed run is routed only if its attempt started within GitHub's longest workflow run time: 35 days, waits
 * and approvals included (https://docs.github.com/en/actions/reference/limits). Any genuine completion fits; a run
 * GitHub merely touches later (log expiry, 33462) does not once it is older.
 */
export const WORKFLOW_RUN_START_HORIZON_MS = 35 * 24 * 60 * 60 * 1000
export const GITHUB_WORKFLOW_INCIDENT_EMITTER = "github"
export const GITHUB_WORKFLOW_INCIDENT_CONDITION = "failing"
export const GITHUB_WORKFLOW_INCIDENT_OWNER_ENV = "GITHUB_WORKFLOW_INCIDENT_OWNER"
export const GITHUB_WORKFLOW_INCIDENT_WATCHERS_ENV = "GITHUB_WORKFLOW_INCIDENT_WATCHERS"
export const GITHUB_WORKFLOW_FAILING_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
])

/** True when `branch` is `main` or a release tag (`v1.2.3` or `<pkg>-v1.2.3`). Task branches (`task/...`) are false. */
export function isMainOrReleaseTag(branch: string): boolean {
  return branch === "main" || /^(?:[a-z0-9][a-z0-9._-]*-)?v\d+\.\d+\.\d+(?:-[\w.-]+)?$/iu.test(branch)
}

/** True when `conclusion` raises a workflow incident (`failure`, `timed_out`, `startup_failure`). */
export function isFailingWorkflowConclusion(conclusion: string | null): boolean {
  return conclusion !== null && GITHUB_WORKFLOW_FAILING_CONCLUSIONS.has(conclusion)
}

/**
 * Incident subject for one repo + workflow + branch (`<repo>/<workflow>@<branch>`, with `:` replaced by `/` so the
 * 3-part incident key never collides).
 */
export function workflowIncidentSubject(repo: string, workflowName: string, branch: string): string {
  return `${repo}/${workflowName}@${branch}`.replaceAll(":", "/")
}

/** Rerun-aware workflow dedup key (`html_url#run_attempt`, defaulting `run_attempt` to 1). */
export function workflowRunDedupKey(run: Pick<WorkflowRun, "html_url" | "run_attempt">): string {
  return `${run.html_url}#${run.run_attempt ?? 1}`
}

/** Read the configured workflow incident owner seat from environment; `undefined` when unset or blank. */
export function resolveWorkflowIncidentOwner(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const raw = env[GITHUB_WORKFLOW_INCIDENT_OWNER_ENV]?.trim()
  return raw ? raw : undefined
}

/** Read the seats also told when a workflow incident opens or clears; empty when unset or blank. */
export function resolveWorkflowIncidentWatchers(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  return (env[GITHUB_WORKFLOW_INCIDENT_WATCHERS_ENV] ?? "")
    .split(",")
    .map((seat) => seat.trim())
    .filter(Boolean)
}

/** Startup log line summarizing event types, workflow notify filter, and workflow incident owner/off state. */
export function formatGitHubPluginStartLine(
  eventTypes: readonly string[],
  workflowNotify: "all" | "failure" | "success",
  incidentOwner?: string,
  incidentWatchers: readonly string[] = [],
): string {
  const owner = incidentOwner?.trim()
  const ownerClause = owner
    ? `workflow incident owner: ${owner}${incidentWatchers.length > 0 ? `, also told: ${incidentWatchers.join(", ")}` : ""}`
    : `workflow incident routing: off (${GITHUB_WORKFLOW_INCIDENT_OWNER_ENV} unset)`
  return `event types: ${eventTypes.join(", ")}, workflow notify: ${workflowNotify}, ${ownerClause}`
}

export type WorkflowIncidentRouterApi = Pick<TribeClientApi, "broadcast" | "send"> & {
  listOpenIncidents: NonNullable<TribeClientApi["listOpenIncidents"]>
}

export interface WorkflowIncidentRouterOptions {
  incidentOwner?: string
  /** Seats told (push, no ball) when an incident opens or clears; `incidentOwner` stays its one owner. */
  incidentWatchers?: readonly string[]
  workflowNotify?: "all" | "failure" | "success"
}

export interface WorkflowIncidentRouter {
  handleRun(repo: string, run: WorkflowRun, workflowNotify?: "all" | "failure" | "success"): void
  handleRuns(repo: string, runs: readonly WorkflowRun[], nowMs?: number): void
}

/**
 * Route completed workflow runs on owned repos:
 * - When `incidentOwner` is configured and `run.head_branch` is `main` or a release tag:
 *   - Failing conclusions (`failure`, `timed_out`, `startup_failure`) raise incident
 *     `github:<repo>/<workflow>@<branch>:failing` to `incidentOwner`.
 *   - `success` clears that exact `<repo>/<workflow>@<branch>` incident (`active: false`) only when
 *     `api.listOpenIncidents` shows it open; an ordinary green run sends nothing.
 *   - `cancelled`, `skipped`, `neutral`, `action_required`, and `stale` change no incident.
 *   - Each `incidentWatchers` seat gets a push copy, never a ball, when the incident opens and when it clears; a repeat
 *     failure that only upserts the open incident tells it nothing.
 * - Task-branch runs (and all runs when `incidentOwner` is unset) use the existing pull broadcast when `workflowNotify`
 *   matches.
 */
export function createWorkflowIncidentRouter(
  api: WorkflowIncidentRouterApi,
  options: WorkflowIncidentRouterOptions = {},
): WorkflowIncidentRouter {
  const defaultNotify = options.workflowNotify ?? "failure"
  const incidentOwner = options.incidentOwner?.trim() || undefined
  const incidentWatchers = options.incidentWatchers ?? []
  const seenWorkflowRuns = new Set<string>()
  const tellWatchers = (content: string, topic: string, summary: string) => {
    for (const watcher of incidentWatchers) {
      api.send(watcher, content, "github:workflow", undefined, { delivery: "push", topic, summary })
    }
  }

  const router: WorkflowIncidentRouter = {
    handleRun(repo, run, workflowNotify = defaultNotify) {
      const status =
        run.conclusion === "success"
          ? "PASSED"
          : run.conclusion === "failure"
            ? "FAILED"
            : String(run.conclusion).toUpperCase()
      const emoji = run.conclusion === "success" ? "✓" : isFailingWorkflowConclusion(run.conclusion) ? "✗" : "?"
      const line = `[workflow] ${repo}: ${emoji} ${run.name} #${run.run_number} ${status} on ${run.head_branch} (${run.actor.login})`
      const content = `${line} ${run.html_url}`

      if (incidentOwner !== undefined && isMainOrReleaseTag(run.head_branch)) {
        const subject = workflowIncidentSubject(repo, run.name, run.head_branch)
        const isOpen = () =>
          api
            .listOpenIncidents(GITHUB_WORKFLOW_INCIDENT_EMITTER, GITHUB_WORKFLOW_INCIDENT_CONDITION)
            .some((inc) => inc.subject === subject)
        if (isFailingWorkflowConclusion(run.conclusion)) {
          const summary = `${repo} ${run.name} failing on ${run.head_branch}`
          const wasOpen = isOpen()
          if (!wasOpen) {
            process.stdout.write(
              formatAlertObservationLine({
                emitter: GITHUB_WORKFLOW_INCIDENT_EMITTER,
                subject,
                condition: GITHUB_WORKFLOW_INCIDENT_CONDITION,
                state: "firing",
                owner: incidentOwner,
                summary,
              }),
            )
            tellWatchers(content, "github:workflow:failure", summary)
          }
          api.send(
            incidentOwner,
            content,
            "github:workflow",
            undefined,
            {
              delivery: "push",
              topic: "github:workflow:failure",
              summary,
            },
            {
              emitter: GITHUB_WORKFLOW_INCIDENT_EMITTER,
              subject,
              condition: GITHUB_WORKFLOW_INCIDENT_CONDITION,
              active: true,
            },
          )
          return
        }
        if (run.conclusion === "success") {
          if (isOpen()) {
            const summary = `${repo} ${run.name} passed on ${run.head_branch}`
            process.stdout.write(
              formatAlertObservationLine({
                emitter: GITHUB_WORKFLOW_INCIDENT_EMITTER,
                subject,
                condition: GITHUB_WORKFLOW_INCIDENT_CONDITION,
                state: "resolved",
                owner: incidentOwner,
                summary,
              }),
            )
            tellWatchers(content, "github:workflow:success", summary)
            api.send(
              incidentOwner,
              content,
              "github:workflow",
              undefined,
              {
                delivery: "push",
                topic: "github:workflow:success",
                summary,
              },
              {
                emitter: GITHUB_WORKFLOW_INCIDENT_EMITTER,
                subject,
                condition: GITHUB_WORKFLOW_INCIDENT_CONDITION,
                active: false,
              },
            )
          }
          return
        }
        // cancelled, skipped, neutral, action_required, stale: change no incident
        return
      }

      const shouldNotify = workflowNotify === "all" || run.conclusion === workflowNotify
      if (shouldNotify) {
        api.broadcast(content, "github:workflow", undefined, {
          delivery: "pull",
          topic: `github:workflow:${run.conclusion}`,
        })
      }
    },

    handleRuns(repo, runs, nowMs = Date.now()) {
      const cutoff = nowMs - 5 * 60 * 1000
      // GitHub also bumps `updated_at` on old runs it touches (log expiry did on a year-old run, 33462), so a fresh
      // `updated_at` alone is no completion: the attempt must also have started within GitHub's longest run time.
      // Measured from the completion window's own cutoff, so a run that lasted the full limit and completed inside
      // the window still routes (peer review, 33462).
      const startedCutoff = cutoff - WORKFLOW_RUN_START_HORIZON_MS
      const recent = runs.filter(
        (run) =>
          run.conclusion !== null &&
          new Date(run.updated_at).getTime() > cutoff &&
          new Date(run.run_started_at ?? run.created_at).getTime() > startedCutoff,
      )
      for (const run of recent.slice(0, 5).reverse()) {
        const dedupKey = workflowRunDedupKey(run)
        if (seenWorkflowRuns.has(dedupKey)) continue
        seenWorkflowRuns.add(dedupKey)
        if (seenWorkflowRuns.size > 1000) seenWorkflowRuns.clear()
        router.handleRun(repo, run, defaultNotify)
      }
    },
  }

  return router
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

export const githubPlugin: TribePluginApi = {
  name: "github",

  available() {
    const token = getGitHubToken()
    if (!token) {
      log.info?.("no GitHub token available (skipped)")
      return false
    }
    return true
  },

  start(api: TribeClientApi) {
    const token = getGitHubToken()
    if (!token) return

    const githubHeaders = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "bearly-github-plugin/0.1.0",
    }

    const pollIntervalSec = parseInt(process.env.GITHUB_POLL_INTERVAL ?? "60", 10) || 60
    const eventTypes = (process.env.GITHUB_EVENTS ?? "push,workflow_run,pull_request,issues").split(",").filter(Boolean)
    const workflowNotify = (process.env.GITHUB_WORKFLOW_NOTIFY ?? "failure") as "all" | "failure" | "success"
    const incidentOwner = resolveWorkflowIncidentOwner(process.env)
    const incidentWatchers = resolveWorkflowIncidentWatchers(process.env)

    const cursorPath = resolveGitHubCursorPath()
    // Anchored, not searched — see resolveLegacyGitHubCursorPath. A daemon with
    // no declared project root adopts nothing rather than probing its cwd.
    const legacyPath = resolveLegacyGitHubCursorPath()
    if (legacyPath === null) {
      log.info?.(
        `no ${TRIBE_PROJECT_ROOT_ENV} declared — skipping legacy .beads cursor adoption ` +
          `(the daemon never probes its working directory for one)`,
      )
    }
    const cursorStore = openGitHubCursorStore({
      stateDir: dirname(cursorPath),
      legacyPath,
    })
    const cursorState = cursorStore.state

    // Dedup sets — prevent duplicate delivery across reloads
    const seenEventIds = new Set<string>()
    const workflowRouter = createWorkflowIncidentRouter(
      {
        broadcast: (content, type, beadId, classification) => api.broadcast(content, type, beadId, classification),
        listOpenIncidents: (emitter, condition) => {
          if (api.listOpenIncidents === undefined) {
            throw new Error("githubPlugin requires TribeClientApi.listOpenIncidents for workflow incident routing")
          }
          return api.listOpenIncidents(emitter, condition)
        },
        send: (recipient, content, type, beadId, classification, incident) =>
          api.send(recipient, content, type, beadId, classification, incident),
      },
      { incidentOwner, incidentWatchers, workflowNotify },
    )

    // Start with local repo for fast startup, then discover all user repos via API
    const repos = new Set<string>()
    const local = detectLocalRepo()
    if (local) repos.add(local)
    log.info?.(`local repo: ${local ?? "none"}`)

    // Async: fetch all user repos and merge
    void fetchUserRepos(githubHeaders)
      .then((userRepos) => {
        for (const r of userRepos) repos.add(r)
        const all = Array.from(repos).sort()
        log.info?.(`monitoring ${all.length} repos: ${all.join(", ")}`)
        return undefined
      })
      .catch((err) => {
        log.error?.(`failed to fetch user repos: ${err instanceof Error ? err.message : err}`)
      })

    log.info?.(formatGitHubPluginStartLine(eventTypes, workflowNotify, incidentOwner, incidentWatchers))
    log.info?.(`cursor: ${cursorPath}`)

    // Shared pause/backoff gate + warn dedup for all polling legs
    const pollHealth = createPollHealth()
    const watchlistPath = resolveGitHubWatchlistPath()
    const watchlistCursorStore = openGitHubWatchlistCursorStore({
      stateDir: dirname(cursorPath),
    })
    const watchlistPoller = createWatchlistPoller({
      watchlistPath,
      cursorStore: watchlistCursorStore,
      api: {
        send: (recipient, content, type, beadId, classification, incident) =>
          api.send(recipient, content, type, beadId, classification, incident),
        listOpenIncidents: (emitter, condition) => {
          if (api.listOpenIncidents === undefined) {
            throw new Error("githubPlugin requires TribeClientApi.listOpenIncidents for watchlist incident routing")
          }
          return api.listOpenIncidents(emitter, condition)
        },
      },
      pollHealth,
      fetchJson: <T>(path: string) => ghFetchWithMeta<T>(path, githubHeaders),
      incidentOwner: "@chief",
      log,
    })
    log.info?.(`watchlist: ${watchlistPath}`)

    // --- Event polling ---

    async function pollEvents(): Promise<void> {
      const gate = pollHealth.checkGate()
      if (gate.info) log.info?.(gate.info)
      if (gate.skip) return
      const watchedReposByKey = new Map<string, GitHubWatchEntry>()
      try {
        for (const entry of watchlistPoller.readWatchedRepoEntries()) {
          watchedReposByKey.set(entry.repo.toLowerCase(), entry)
        }
      } catch (err) {
        log.warn?.(
          `github events: could not read watched repos from ${watchlistPath}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      const pollRepos = new Set<string>(repos)
      for (const entry of watchedReposByKey.values()) {
        pollRepos.add(entry.repo)
      }
      const errors: PollError[] = []
      let rateLimit: RateLimitInfo | null = null
      for (const r of pollRepos) {
        try {
          const events = await fetchRepoEvents(r, githubHeaders)
          const repoCursor = cursorState.repos[r]
          const lastSeenId = repoCursor?.lastEventId

          // First poll or no cursor: set cursor without delivering
          if (!lastSeenId) {
            const first = events[0]
            if (first !== undefined) {
              cursorState.repos[r] = {
                lastEventId: first.id,
                lastPollAt: new Date().toISOString(),
              }
              cursorStore.save(cursorState)
            }
            continue
          }

          const selection = selectNewEvents(events, lastSeenId)
          if (selection.kind === "resync") {
            // The cursor fell off the page: everything on it is older than the
            // gap. Delivering it would announce stale pushes as news (the old
            // three-per-poll cap only turned that flood into a slow drip of
            // stale rows). Say what is skipped, once, and move the cursor on.
            const newest = selection.skipped[0]
            const oldest = selection.skipped[selection.skipped.length - 1]
            if (newest !== undefined && oldest !== undefined) {
              log.warn?.(
                `github events: ${r}: last-seen event ${lastSeenId} is not among the latest ` +
                  `${selection.skipped.length} (${oldest.created_at} .. ${newest.created_at}); ` +
                  `skipping them rather than announcing them as new, cursor resynced to ${newest.id}`,
              )
            }
          }
          const candidates = selection.kind === "deliver" ? selection.events : []
          const { fresh, late } = partitionLateEvents(candidates, Date.now())
          if (late.length > 0) {
            log.warn?.(formatLateEventsWarning(r, late))
          }
          const deliverable = [...fresh].reverse()
          const watchedRepo = watchedReposByKey.get(r.toLowerCase())
          for (const event of deliverable) {
            if (seenEventIds.has(event.id)) continue
            seenEventIds.add(event.id)
            if (seenEventIds.size > 500) seenEventIds.clear()

            const formatted = formatEvent(event, eventTypes)
            if (formatted.kind === "malformed") {
              log.warn?.(formatted.reason)
              continue
            }
            if (formatted.kind !== "notice") continue

            // Skip push events for the local repo — git plugin already broadcasts commits
            if (formatted.type === "push" && r === local) continue

            const content = `${formatted.line} ${formatted.url}`
            if (watchedRepo !== undefined) {
              api.send(watchedRepo.owner, content, "github:watch", undefined, {
                delivery: "push",
                topic: `github:watch:${formatted.type}`,
                summary: formatted.line,
              })
              if (watchedRepo.operatorFollows && watchedRepo.owner !== GITHUB_WATCHLIST_OPERATOR_SEAT) {
                api.send(GITHUB_WATCHLIST_OPERATOR_SEAT, content, "github:watch", undefined, {
                  delivery: "push",
                  topic: `github:watch:${formatted.type}`,
                  summary: formatted.line,
                })
              }
            }

            if (repos.has(r)) {
              // km-tribe.event-classification: routine repo activity (push, PR
              // open, issue, release) is ambient — informational for the tribe
              // but no agent needs to react.
              api.broadcast(content, `github:${formatted.type}`, undefined, {
                delivery: "pull",
                topic: `github:${formatted.type}`,
              })
            }
          }

          // Update cursor
          const first = events[0]
          if (first !== undefined) {
            cursorState.repos[r] = {
              lastEventId: first.id,
              lastPollAt: new Date().toISOString(),
            }
            cursorStore.save(cursorState)
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          errors.push({ repo: r, message })
          log.debug?.(`error polling ${r}: ${message}`)
          rateLimit = rateLimitInfoOf(err)
          if (rateLimit) break // budget exhausted — stop hammering remaining repos
        }
      }
      const report = pollHealth.report("events", { errors, repoCount: pollRepos.size, rateLimit })
      if (report.warn) log.warn?.(report.warn)
      if (report.info) log.info?.(report.info)
    }

    // --- Workflow run polling ---

    async function pollWorkflows(): Promise<void> {
      const gate = pollHealth.checkGate()
      if (gate.info) log.info?.(gate.info)
      if (gate.skip) return
      const errors: PollError[] = []
      let rateLimit: RateLimitInfo | null = null
      for (const r of repos) {
        if (!eventTypes.includes("workflow_run")) continue
        try {
          const runs = await fetchWorkflowRuns(r, githubHeaders, "completed")
          workflowRouter.handleRuns(r, runs, Date.now())
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          errors.push({ repo: r, message })
          log.debug?.(`error polling workflows for ${r}: ${message}`)
          rateLimit = rateLimitInfoOf(err)
          if (rateLimit) break // budget exhausted — stop hammering remaining repos
        }
      }
      const report = pollHealth.report("workflows", { errors, repoCount: repos.size, rateLimit })
      if (report.warn) log.warn?.(report.warn)
      if (report.info) log.info?.(report.info)
    }

    const ac = new AbortController()
    const timers = createTimers(ac.signal)

    // Rate limit status logging
    timers.setInterval(
      () => {
        log.info?.(
          `rate limit: ${rateLimitRemaining}/${rateLimitTotal} remaining. Calls: ${apiCallsMade} made, ${apiCallsSaved} saved by ETag`,
        )
      },
      5 * 60 * 1000,
    )

    // Single-flight: both pollers make network calls to the GitHub API, which
    // can stall well past their cadence. A bare interval would start a fresh
    // poll on top of every stalled one, accumulating in-flight requests for as
    // long as the API is slow.
    const eventsTicker = startSingleFlightTicker({
      name: "github-events-poll",
      intervalMs: pollIntervalSec * 1000,
      run: pollEvents,
      timers,
      log: { warn: (message) => log.warn?.(message), error: (message) => log.error?.(message) },
    })
    const workflowsTicker = startSingleFlightTicker({
      name: "github-workflows-poll",
      intervalMs: 60_000,
      run: pollWorkflows,
      timers,
      log: { warn: (message) => log.warn?.(message), error: (message) => log.error?.(message) },
    })
    const watchlistTicker = startSingleFlightTicker({
      name: "github-watchlist-poll",
      intervalMs: pollIntervalSec * 1000,
      run: async () => {
        await watchlistPoller.pollOnce()
      },
      timers,
      log: { warn: (message) => log.warn?.(message), error: (message) => log.error?.(message) },
    })

    // Initial poll
    eventsTicker.tick()
    // Initial watchlist & workflow polls after short delays
    timers.setTimeout(() => watchlistTicker.tick(), 2_000)
    timers.setTimeout(() => workflowsTicker.tick(), 5_000)

    // Cleanup
    return () => {
      ac.abort()
      cursorStore.save(cursorState)
      watchlistCursorStore.save(watchlistCursorStore.state)
    }
  },

  instructions() {
    const repo = detectRepoFromGit()
    return `- GitHub integration active: push, PR, CI, and issue notifications are sent automatically for ${repo ?? "detected repo"}`
  },
}
