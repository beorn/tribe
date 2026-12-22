/**
 * Tribe plugin: Accountly — monitors Claude Max subscription quotas and
 * auto-switches accounts when utilization exceeds thresholds.
 *
 * Warns when accounts need re-login (unavailable).
 *
 * Adaptive polling: checks less frequently when utilization is low,
 * more frequently as it approaches the threshold.
 *
 * Config via env vars:
 *   AG_THRESHOLD_5HOUR   — 5-hour window % trigger (default: 95)
 *   AG_THRESHOLD_7DAY    — 7-day window % trigger (default: 98)
 *   AG_THRESHOLD_MONTHLY — monthly window % trigger (default: 95)
 */

import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { createLogger } from "loggily"
import { HAB_CLI_BIN_ENV } from "tribe-wire/lib/hab-session-env"
import { createTimers } from "tribe-wire/timers"
import type { TribePluginApi, TribeClientApi } from "./plugin-api.ts"

const log = createLogger("tribe:accountly")

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AccountlyThresholds {
  fiveHour: number
  sevenDay: number
  monthly: number
}

export interface AccountlyQuota {
  accountName: string
  provider: string
  available: boolean
  windows: Array<{ name: string; utilization: number; resetsAt?: string }>
  error?: string
}

export interface AccountlyStatus {
  active: string | undefined
  quotas: AccountlyQuota[]
}

/** The provider document `ag status --json` publishes; the plugin reads nothing older (@cto post-merge review). */
export const AG_PROVIDER_SCHEMA = "ag.provider/v3"

/** `ag status` answered a shape this plugin cannot read: named loudly, never a debug row and an empty cycle. */
export class AccountlySchemaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AccountlySchemaError"
  }
}

interface AgProviderAccount {
  identity?: { backend?: unknown; account?: unknown }
  auth?: { status?: unknown; login?: { required?: unknown; reason?: unknown } }
  dispatch?: { status?: unknown }
  quota?: { status?: unknown; rows?: unknown }
  pools?: unknown
}

/** The provider's own window names, in the words the threshold matcher reads. */
const WINDOW_LABELS: Record<string, string> = { five_hour: "5-hour", seven_day: "7-day" }

function windowLabel(name: string): string {
  return WINDOW_LABELS[name] ?? name
}

/**
 * Map one `ag.provider/v3` document onto what this plugin watches (@cto post-merge review 2026-12-11, 504e72bd):
 * the document has no `quotas` field — it has `accounts[]`, each with a `pools[]` of measured windows and the
 * provider's own dispatch state, where `"current"` is the account in use. A schema this plugin does not know is a
 * named error, never a silent skip.
 */
export function accountlyStatusFromAgStatus(document: unknown): AccountlyStatus {
  if (typeof document !== "object" || document === null) {
    throw new AccountlySchemaError(
      `ag status answered ${typeof document}, not a provider document; this plugin reads ${AG_PROVIDER_SCHEMA}`,
    )
  }
  const doc = document as { schema?: unknown; accounts?: unknown }
  if (doc.schema !== AG_PROVIDER_SCHEMA) {
    throw new AccountlySchemaError(
      `ag status answered schema ${JSON.stringify(doc.schema)}; this plugin reads ${AG_PROVIDER_SCHEMA}`,
    )
  }
  if (!Array.isArray(doc.accounts)) {
    throw new AccountlySchemaError(`ag status ${AG_PROVIDER_SCHEMA} has no accounts array`)
  }
  const quotas: AccountlyQuota[] = []
  let active: string | undefined
  let fallback: string | undefined
  for (const raw of doc.accounts) {
    const account = raw as AgProviderAccount
    if (account.identity?.backend !== "claude-oauth" || typeof account.identity.account !== "string") continue
    const accountName = account.identity.account
    const dispatch = typeof account.dispatch?.status === "string" ? account.dispatch.status : undefined
    if (dispatch === "current" && active === undefined) active = accountName
    if (dispatch === "default" && fallback === undefined) fallback = accountName
    const loginRequired = account.auth?.login?.required === true
    const quotaStatus = typeof account.quota?.status === "string" ? account.quota.status : undefined
    // ag reports an expired access token that carries a refresh token as status "expired" with
    // login.reason "renewable": the next run renews it, so it is not an outage and must not page
    // chief as a re-login (post-merge 6bace850, @cto 2026-12-11).
    const renewable = account.auth?.status === "expired" && !loginRequired
    const error = loginRequired
      ? `login required${typeof account.auth?.login?.reason === "string" ? `: ${account.auth.login.reason}` : ""}`
      : quotaStatus === "unreadable"
        ? "quota unreadable"
        : undefined
    quotas.push({
      accountName,
      provider: "claude-oauth",
      available: (account.auth?.status === "present" || renewable) && !loginRequired,
      windows: accountWindows(account),
      ...(error === undefined ? {} : { error }),
    })
  }
  return { active: active ?? fallback, quotas }
}

function accountWindows(account: AgProviderAccount): AccountlyQuota["windows"] {
  const windows: AccountlyQuota["windows"] = []
  if (Array.isArray(account.pools)) {
    for (const pool of account.pools) {
      const rows = (pool as { windows?: unknown }).windows
      if (!Array.isArray(rows)) continue
      for (const raw of rows) {
        const row = raw as { window?: unknown; usedPct?: unknown; resetsAt?: unknown }
        if (typeof row.window !== "string" || typeof row.usedPct !== "number") continue
        windows.push({
          name: windowLabel(row.window),
          utilization: row.usedPct,
          ...(typeof row.resetsAt === "string" ? { resetsAt: row.resetsAt } : {}),
        })
      }
    }
  }
  if (windows.length > 0 || !Array.isArray(account.quota?.rows)) return windows
  // A host that publishes rows but no pools: the same windows, read from the measured percent rows.
  for (const raw of account.quota.rows) {
    const row = raw as { window?: unknown; unit?: unknown; used?: unknown; state?: unknown; reset?: unknown }
    if (row.state !== "measured" || row.unit !== "percent" || typeof row.used !== "number") continue
    if (typeof row.window !== "string") continue
    windows.push({ name: windowLabel(row.window), utilization: row.used })
  }
  return windows
}

// ---------------------------------------------------------------------------
// Pure functions (exported for testing)
// ---------------------------------------------------------------------------

export function getThresholds(): AccountlyThresholds {
  return {
    fiveHour: Number(process.env.AG_THRESHOLD_5HOUR) || 95,
    sevenDay: Number(process.env.AG_THRESHOLD_7DAY) || 98,
    monthly: Number(process.env.AG_THRESHOLD_MONTHLY) || 95,
  }
}

/** Map a window name to its configured threshold */
export function getWindowThreshold(windowName: string, thresholds: AccountlyThresholds): number | undefined {
  const name = windowName.toLowerCase()
  if (name.includes("5-hour") || name.includes("5hour")) return thresholds.fiveHour
  if (name.includes("7-day") || name.includes("7day") || name.includes("weekly")) return thresholds.sevenDay
  if (name.includes("month")) return thresholds.monthly
  return undefined
}

/** Check if active account exceeds any window threshold */
export function shouldSwitch(
  status: AccountlyStatus,
  thresholds: AccountlyThresholds,
): { switch: boolean; reason?: string } {
  if (!status.active) return { switch: false }

  const activeQuota = status.quotas.find((q) => q.accountName === status.active)
  if (!activeQuota) return { switch: false }
  if (activeQuota.error) return { switch: false }

  for (const window of activeQuota.windows) {
    const threshold = getWindowThreshold(window.name, thresholds)
    if (threshold !== undefined && window.utilization >= threshold) {
      return {
        switch: true,
        reason: `${status.active}: ${window.name} at ${Math.round(window.utilization)}% (threshold: ${threshold}%)`,
      }
    }
  }

  return { switch: false }
}

/** Find accounts that are unavailable (need re-login or have errors) */
export function findUnavailable(status: AccountlyStatus): Array<{ name: string; error: string }> {
  return status.quotas
    .filter((q) => q.error || !q.available)
    .map((q) => ({ name: q.accountName, error: q.error ?? "unavailable — may need re-login" }))
}

/**
 * Adaptive poll interval based on how close the active account is to its threshold.
 * Polls less when far away, more when approaching the limit.
 * Minimum 60s to avoid rate-limiting the usage API (3 accounts = 3 calls per poll).
 */
export function computePollInterval(maxUtilization: number): number {
  if (maxUtilization >= 90) return 60_000 // 1 min — close to threshold
  if (maxUtilization >= 70) return 180_000 // 3 min
  if (maxUtilization >= 50) return 300_000 // 5 min
  return 600_000 // 10 min — plenty of headroom
}

/** Get the max utilization across all windows for the active account */
export function getActiveMaxUtilization(status: AccountlyStatus): number {
  if (!status.active) return 0
  const activeQuota = status.quotas.find((q) => q.accountName === status.active)
  if (!activeQuota || activeQuota.error) return 0
  if (activeQuota.windows.length === 0) return 0
  return Math.max(...activeQuota.windows.map((w) => w.utilization))
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export const accountlyPlugin: TribePluginApi = {
  name: "accountly",

  available() {
    // #43728: the old gate was `~/.config/ag/accounts.json`, the retired
    // accountly CLI's config. Nothing writes that file any more, so the plugin
    // was silently off on every Wire start while its real dependency —
    // `ag status --json` via the promoted-release pointer — went unpolled.
    // The poll names a missing CLI loudly each cycle, so the plugin itself is
    // always loadable.
    return true
  },

  start(api: TribeClientApi) {
    const ac = new AbortController()
    const timers = createTimers(ac.signal)
    const thresholds = getThresholds()
    const warnedUnavailable = new Set<string>()
    let lastSwitchTime = 0
    let lastErrorMessage = ""
    let lastErrorLoggedAt = 0
    const SWITCH_COOLDOWN = 300_000 // 5 min
    let backoffUntil = 0 // 429 backoff timestamp
    let consecutive429s = 0
    let lastStatusKey = "" // track state changes to avoid repeat broadcasts

    const check = async () => {
      let nextInterval = 300_000 // default: 5 min

      // Respect 429 backoff
      if (Date.now() < backoffUntil) {
        const remaining = Math.ceil((backoffUntil - Date.now()) / 1000)
        log.info?.(`429 backoff: ${remaining}s remaining`)
        return Math.min(backoffUntil - Date.now() + 5_000, 600_000)
      }

      try {
        // Hab supplies a stable current-release pointer for its CLI. Ag is the sibling executable in that release;
        // resolve it at each poll so a shared-main update cannot move this child ahead of promotion (29513).
        const habCliPointer = process.env[HAB_CLI_BIN_ENV]?.trim()
        if (!habCliPointer || !existsSync(habCliPointer)) {
          const missing = habCliPointer
            ? `${HAB_CLI_BIN_ENV}: ${habCliPointer} does not exist`
            : `${HAB_CLI_BIN_ENV}: unset`
          const message = `${missing}; accountly skipped the Ag status poll because its promoted-release pointer is unavailable`
          log.warn?.(message)
          if (api.claimDedup("accountly:cli-missing")) {
            api.broadcast(message, "health:account:error", undefined, {
              delivery: "pull",
              topic: "health:account:error",
            })
          }
          return nextInterval
        }

        const agBin = Bun.which("ag", { PATH: dirname(habCliPointer) })
        if (!agBin) {
          const message = `Ag CLI: no executable beside ${HAB_CLI_BIN_ENV} ${habCliPointer}; accountly skipped the status poll`
          log.warn?.(message)
          if (api.claimDedup("accountly:cli-missing")) {
            api.broadcast(message, "health:account:error", undefined, {
              delivery: "pull",
              topic: "health:account:error",
            })
          }
          return nextInterval
        }

        // Check quotas via the `ag` account CLI
        log.info?.(
          `Ag CLI: accountly spawn argv ${JSON.stringify([agBin, "status", "--json"])} from ${HAB_CLI_BIN_ENV} ${habCliPointer}`,
        )
        const proc = Bun.spawn([agBin, "status", "--json"], {
          cwd: process.cwd(),
          stdout: "pipe",
          stderr: "pipe",
        })
        const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
        await proc.exited

        if (proc.exitCode !== 0) {
          log.warn?.(`accountly status failed (exit ${proc.exitCode}): ${stderr.trim().slice(0, 200)}`)
          return nextInterval
        }

        let parsed: unknown
        try {
          parsed = JSON.parse(stdout)
        } catch {
          log.warn?.(`accountly status: invalid JSON output`)
          return nextInterval
        }

        // #43728 follow-up (@cto post-merge review 2026-12-11): the plugin used to read a retired `quotas` shape,
        // skip every cycle at debug and report itself "active" while observing nothing. A schema this plugin cannot
        // read is thrown by name and lands in the throttled warn below — never a silent, empty cycle.
        const status = accountlyStatusFromAgStatus(parsed)

        // Broadcast status only on state change (active account, healthy count, or utilization band)
        const oauthAccounts = status.quotas.filter((q) => q.provider === "claude-oauth")
        const healthy = oauthAccounts.filter((q) => !q.error).length
        const maxUtil = getActiveMaxUtilization(status)
        const utilBand = Math.floor(maxUtil / 10) * 10 // group by 10% bands
        const statusKey = `${status.active}:${healthy}/${oauthAccounts.length}:${utilBand}`
        if (statusKey !== lastStatusKey && api.claimDedup(`accountly:status:${statusKey}`)) {
          lastStatusKey = statusKey
          api.broadcast(
            `accountly: ${oauthAccounts.length} accounts (${healthy} healthy), active=${status.active ?? "none"}, util=${Math.round(maxUtil)}%`,
            "health:account:status",
            undefined,
            { delivery: "pull", topic: "health:account:status" },
          )
        }

        // Detect 429 rate-limiting on the usage API
        const all429 = status.quotas.filter((q) => q.provider === "claude-oauth").every((q) => q.error?.includes("429"))
        if (all429 && status.quotas.some((q) => q.provider === "claude-oauth")) {
          consecutive429s++
          // Exponential backoff: 2min, 4min, 8min, max 10min
          const backoffMs = Math.min(120_000 * Math.pow(2, consecutive429s - 1), 600_000)
          backoffUntil = Date.now() + backoffMs
          log.debug?.(`usage API rate-limited (429), backing off ${Math.round(backoffMs / 1000)}s`)
          if (consecutive429s === 1) {
            api.broadcast(
              `accountly: usage API rate-limited (429), backing off ${Math.round(backoffMs / 1000)}s`,
              "health:account:error",
              undefined,
              { delivery: "pull", topic: "health:account:rate-limit" },
            )
          }
          return backoffMs
        }
        consecutive429s = 0

        // Adaptive interval based on current utilization
        nextInterval = computePollInterval(maxUtil)

        // Warn about unavailable accounts (skip 429 errors — those are transient)
        const unavailable = findUnavailable(status).filter((u) => !u.error.includes("429"))
        for (const { name, error } of unavailable) {
          if (!warnedUnavailable.has(name)) {
            warnedUnavailable.add(name)
            if (api.claimDedup(`accountly:unavailable:${name}`)) {
              api.send(
                "chief",
                `Account "${name}" needs attention: ${error}. Run: \`ag profile claude doctor\` (or \`ag login\`) and retry`,
                "health:account:unavailable",
                undefined,
                { delivery: "push", topic: "health:account:unavailable" },
              )
            }
          }
        }
        // Clear warnings for recovered accounts
        for (const warned of warnedUnavailable) {
          if (!unavailable.some((u) => u.name === warned)) {
            warnedUnavailable.delete(warned)
          }
        }

        // Check if auto-switch needed
        const decision = shouldSwitch(status, thresholds)
        if (!decision.switch) return nextInterval

        // Cooldown check
        if (Date.now() - lastSwitchTime < SWITCH_COOLDOWN) {
          log.info?.(`switch needed but cooldown active: ${decision.reason}`)
          return nextInterval
        }

        // The standalone `accountly auto` switch command was retired with the
        // accountly CLI (15301). There is no non-launching "switch active
        // account" command — switching is `ag profile claude default <name>`,
        // a deliberate operator action. Surface the recommendation to chief
        // rather than auto-executing; reuse the cooldown to avoid re-spamming.
        log.info?.(`account switch recommended: ${decision.reason}`)
        api.send(
          "chief",
          `Account switch recommended (${decision.reason}). Run \`ag profile claude default <name>\` to switch.`,
          "health:account:error",
          undefined,
          { delivery: "push", topic: "health:account:switch-recommended" },
        )
        lastSwitchTime = Date.now()
      } catch (err) {
        // Rate-limit: only log once per unique error message per 10 minutes.
        // Previously this fired every poll (~5 min), flooding the warnings
        // channel with the same TypeError. See km-tribe.reliability-sweep-0415.
        const msg = err instanceof Error ? err.message : String(err)
        const now = Date.now()
        if (msg !== lastErrorMessage || now - lastErrorLoggedAt > 10 * 60_000) {
          log.warn?.(`accountly plugin error: ${msg}`)
          lastErrorMessage = msg
          lastErrorLoggedAt = now
        }
      }

      return nextInterval
    }

    // Recursive setTimeout for adaptive polling
    const schedule = () => {
      const tick = async () => {
        const interval = await check()
        schedule.interval = interval
        schedule()
      }
      timers.setTimeout(() => void tick(), schedule.interval)
    }
    schedule.interval = 120_000 // initial check after 2 min (gentler startup)
    schedule()

    return () => ac.abort()
  },

  instructions() {
    const t = getThresholds()
    return `- Account auto-rotation active: switches when 5h>${t.fiveHour}% or 7d>${t.sevenDay}% or month>${t.monthly}%`
  },
}
