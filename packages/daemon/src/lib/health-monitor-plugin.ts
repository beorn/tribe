/**
 * Tribe plugin: Health Monitor — samples machine health metrics and broadcasts
 * alerts when CPU load, memory pressure, or process counts exceed thresholds.
 *
 * Config via env vars:
 *   HEALTH_POLL_INTERVAL  — seconds between samples (default: 10)
 *   HEALTH_CPU_WARNING    — load avg multiplier for warning (default: 0.8)
 *   HEALTH_CPU_CRITICAL   — load avg multiplier for critical (default: 1.5)
 *   HEALTH_MEM_WARNING    — memory % for warning (default: 85)
 *   HEALTH_MEM_CRITICAL   — memory % for critical (default: 95)
 *   HEALTH_PROC_WARNING   — bun/node process count for warning (default: 50)
 *   HEALTH_DISK_WARNING   — disk usage % for warning (default: 85)
 *   HEALTH_DISK_CRITICAL   — disk usage % for critical (default: 95)
 *   HEALTH_GH_RATELIMIT_WARNING — GitHub API remaining % for warning (default: 20)
 *   HEALTH_FD_WARNING      — fd usage % for warning (default: 70)
 *   HEALTH_REAPER_ENABLED     — enable process reaper (default: "1")
 *   HEALTH_REAPER_CPU_THRESHOLD — CPU % threshold for suspect (default: 80). Must read as a finite number above 0:
 *     a refused value turns the reaper OFF and pages once, with every other check still running (29561 item 4).
 *   HEALTH_REAPER_AGE_MINUTES  — minimum process age in minutes (default: 30)
 *   HEALTH_REAPER_GRACE_SAMPLES — samples to wait after asking before kill (default: 6)
 */

import { existsSync, readdirSync, statSync, statfsSync, unlinkSync } from "node:fs"
import { cpus, totalmem, freemem, loadavg } from "node:os"
import { createLogger } from "loggily"
import { isReaperExempt } from "tribe-wire"
import {
  RELOAD_DEADLINE_MS,
  reloadDeadlineMs as deriveReloadDeadlineMs,
  reloadMaxDeclaredForDeadlineMs,
} from "tribe-wire/lib/reload-pacing"
import { cpuPressureReading, type CpuPressureReading } from "./cpu-pressure.ts"
import { createTimers } from "./timers.ts"
import { createEdgeAlertEmitter, type EdgeAlertObservationEmitter } from "tribe-wire/lib/alert-observation"
import { getGitHubToken, MISSING_GITHUB_TOKEN_STATUS } from "./github-plugin.ts"
import { startSingleFlightTicker, type SingleFlightRunner, type SingleFlightStats } from "./single-flight-ticker.ts"
import type { TribePluginApi, TribeClientApi } from "./plugin-api.ts"
import {
  createHealthProcessSource,
  SYSMON_COMMAND_TIMEOUT_MAX_MS,
  SYSMON_COMMAND_TIMEOUT_MS,
  type CanonicalHostScalarObservation,
  type CanonicalProcessObservation,
  type HealthProcessSource,
  type PendingProcRead,
} from "./health-process-source.ts"
import {
  checkCanonicalReaper,
  createCanonicalReaperState,
  type CanonicalReaperState,
} from "./health-monitor-canonical-reaper.ts"

const log = createLogger("tribe:health")
const CPU_ALERT_COOLDOWN_MS = 5 * 60_000
/**
 * The canonical CPU window's gap bound (30382), in polls of the EFFECTIVE cadence: one late sample (an interval up to
 * one and a half polls) is still observation time, a missed poll is not. Two observations further apart than the
 * bound bracket an undisclosed sampling gap, so the interval between them earns no qualifying credit and is named in
 * the message instead of silently shortening the window. The bound follows HEALTH_POLL_INTERVAL through
 * `cpuGapMsForCadence`, never a fixed number of seconds: a fixed 30 s would have made every interval a gap at a 40 s
 * cadence and silently killed CPU paging (@dev/5 review, 2026-10-20).
 */
const CPU_WINDOW_GAP_POLLS = 1.5
/** The gap bound for a poll cadence, in ms (30382): see CPU_WINDOW_GAP_POLLS. */
export function cpuGapMsForCadence(pollIntervalSec: number): number {
  return Math.round(pollIntervalSec * 1000 * CPU_WINDOW_GAP_POLLS)
}
const CPU_OFFENDER_MIN_PERCENT = 3

/**
 * #34311: what the CPU page says about pressure beside its load. A measured reading is reported with the
 * fact it came from; a host that cannot report pressure says so and names the rule it kept; an unreadable
 * one is loud with the reason. The fallback sentence is only for metrics built outside the canonical lane,
 * because those never consulted a fact and must not claim one.
 */
function cpuPressureClause(cpu: HealthMetrics["cpu"]): string {
  // A standalone metric never read `procs_running` (30382: only a canonical fact carries it), so the sentence
  // must not claim a runnable reading that was never taken (@cto, 34311-psi-source-ruling).
  const rule =
    cpu.runnableTasks === undefined && cpu.runnableUnavailable === undefined ? "load" : "load and runnable depth"
  const pressure = cpu.cpuPressure
  if (pressure === undefined) {
    return ` Busy-host notice, not evidence of starvation: this rule reads ${rule} only, and no CPU pressure reading gates it yet.`
  }
  switch (pressure.kind) {
    case "measured":
      return ` CPU pressure some avg60 ${pressure.someAvg60Percent.toFixed(2)}% from the same host:scalars fact; no pressure floor gates this page yet.`
    case "absent":
      return ` No CPU pressure reading on this host (${pressure.detail}); this page keeps its ${rule} rule.`
    case "unreadable":
      return ` CPU pressure is unreadable (${pressure.detail}); this page keeps its ${rule} rule.`
  }
}
const HEALTH_ALERT_ARGV_MAX_CHARS = 160
type CanonicalDiskCapacity = Extract<
  Extract<CanonicalHostScalarObservation, { kind: "available" }>["values"]["disk"],
  { kind: "supported" }
>["value"]

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface HealthMetrics {
  cpu: {
    loadAvg1m?: number
    loadAvg5m?: number
    coreCount?: number
    /** `procs_running` from the same host:scalars fact as the load (30382); only a canonical observation carries it. */
    runnableTasks?: number
    /** Why a canonical observation carries no `runnableTasks`: the producer omitted (`not-reported`) or declined it. */
    runnableUnavailable?: { readonly reason: string; readonly detail?: string }
    /**
     * CPU pressure stall information from the same `host:scalars` fact (34311), interpreted into three
     * outcomes. Absent means a host that reports no CPU pressure (macOS, standalone, a kernel without
     * /proc/pressure/cpu); unreadable means the fact carried it and it was malformed. Undefined only for
     * metrics built outside the canonical lane, where no fact was consulted at all.
     */
    cpuPressure?: CpuPressureReading
    topProcesses: Array<{ pid: number; cpu: number; mem?: number; command: string }>
  }
  memory?: {
    totalMB: number
    usedMB: number
    availableMB: number
    pressurePercent: number
    swapUsedMB?: number
  }
  disk?: CanonicalDiskCapacity
  fdCount?: {
    total: number
    perSession: Array<{ name: string; count: number }>
    limit: number
    /** Which like-with-like pair produced these two numbers. */
    basis: FdBasis
  }
  ghRateLimit?: {
    remaining: number
    limit: number
    resetAt: number // Unix timestamp
    usagePercent: number
  }
  bunProcesses?: number
  processObservation:
    | { readonly kind: "standalone-os" }
    | {
        readonly kind: "canonical-available"
        readonly observedAt: number
        readonly source: { readonly epoch: string; readonly sequence: number }
      }
    | {
        readonly diagnostic: Extract<CanonicalProcessObservation, { kind: "unavailable" }>["diagnostic"]
        readonly kind: "canonical-unavailable"
        readonly reason: string
      }
  scalarObservation:
    | { readonly kind: "standalone-os"; readonly unavailable: readonly ["disk.bytes", "disk.inodes"] }
    | {
        /**
         * Boot continuity proof (30427): the kernel boot id the producer read beside `values.oomKill` in the same
         * fact, or why there is none. Consulted only at a sampler replacement, never in same-epoch accounting.
         */
        readonly boot:
          | { readonly id: string; readonly kind: "proved" }
          | { readonly kind: "unproved"; readonly reason: string }
        readonly kind: "canonical-available"
        readonly observedAt: number
        readonly source: { readonly epoch: string; readonly sequence: number }
        readonly unavailable: readonly string[]
      }
    | { readonly detail?: string; readonly kind: "canonical-unavailable"; readonly reason: string }
  timestamp: number
}

export interface HealthAlert {
  type:
    | "cpu"
    | "memory"
    | "process-count"
    | "git-lock"
    | "disk"
    | "fd-count"
    | "gh-rate-limit"
    | "reaper"
    | "thresholds"
    | "chief-absent"
    | "attribution"
  severity: "warning" | "critical"
  message: string
  metrics: Partial<HealthMetrics>
  topOffenders: Array<{ pid: number; cpu: number; mem?: number; command: string }>
}

export interface HealthProcess {
  pid: number
  ppid: number
  pgid: number
  cpu: number
  mem?: number
  command: string
}

export interface ReaperSuspect {
  firstSeen: number
  samples: number
  asked: boolean
  /** One-shot flag: unclaimed escalation broadcast already sent (kill arm off). */
  escalated?: boolean
  command: string
  cpu: number
  etime: string
}

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------

export interface HealthThresholds {
  cpuWarningMultiplier: number
  cpuCriticalMultiplier: number
  memWarningPercent: number
  memCriticalPercent: number
  processCountWarning: number
  /** Process-count bar: bun/node processes expected per active agent (default: 10) */
  processPerAgent: number
  /** Process-count bar: the fixed chief/parent overhead (default: 6) */
  processChiefConst: number
  /** Process-count bar: the safety multiplier over the dynamic estimate (default: 1.5) */
  processSafetyMargin: number
  diskWarningPercent: number
  diskCriticalPercent: number
  fdWarningPercent: number
  /** Alert when GitHub API remaining % drops below this (default: 20) */
  ghRateLimitWarning: number
  /** How many consecutive samples above threshold before alerting */
  sustainedSamples: number
  /**
   * Canonical CPU rule (30382): the trailing span of ACTUAL observation time the qualifying time is measured in
   * (default 180 s). Internal to this detector, not an operator knob; `sustainedSamples` is shared with the
   * attribution-blindness page and stays untouched.
   */
  cpuWindowMs: number
  /** Canonical CPU rule (30382): qualifying observation time inside that window before a page (default 50 s). */
  cpuQualifyingMs: number
  /**
   * Canonical CPU rule (30382): two consecutive observations further apart than this bracket a sampling gap that is
   * disclosed and never credited. One and a half polls of the EFFECTIVE cadence (`cpuGapMsForCadence`), set by
   * `start()` from the parsed HEALTH_POLL_INTERVAL; the default carries the 10 s cadence (15 s).
   */
  cpuGapMs: number
  /** Reaper: enabled (default: true) */
  reaperEnabled: boolean
  /** Reaper: CPU % threshold for suspect detection (default: 80) */
  reaperCpuThreshold: number
  /** Reaper: minimum process age in minutes before suspect (default: 30) */
  reaperAgeMinutes: number
  /** Reaper: samples to wait after asking before escalating (default: 6, i.e. 60s at 10s interval) */
  reaperGraceSamples: number
  /**
   * Why a threshold was refused, when one was (29561 item 4, 29572). One mechanism for all twelve values: each entry
   * names the variable, the value it held, why it was refused, and the CONSEQUENCE - what the check that reads it does
   * now. A refusal rides beside the values rather than throwing, and start() pages once listing every entry.
   */
  thresholdRefusals?: readonly ThresholdRefusal[]
}

/**
 * What a refused threshold does to the check that reads it (29572).
 *
 * `off` is for a REAPER parameter only (cpu, age or grace): the reaper kills processes, so running it on a default the
 * operator did not choose could kill what they meant to spare. `default` is every passive alert threshold: an alert
 * left running at its declared default protects more than one switched off, and the refusal is paged either way
 * (@cto, 2026-10-15, refining his earlier OFF-for-everything rule).
 */
export type ThresholdConsequence = { readonly kind: "off"; readonly check: string } | { readonly kind: "default" }

/**
 * Why a numeric threshold could not be read (29561 item 4, 29572). `Number("eighty")` is NaN and a value at or below
 * zero fails the same way. Which way a NaN used to move depended on the comparison it fed: nine of these silenced the
 * alert they gated, the legacy reaper's age floor widened what it reaped, and the managed reaper's age floor silenced
 * it entirely. `consequence` is what the check does now instead.
 */
/** The three parameters that turn the reaper OFF when any of them is refused (@cto, 2026-10-15). */
const REAPER_PARAMETER_ENV_VARS = [
  "HEALTH_REAPER_CPU_THRESHOLD",
  "HEALTH_REAPER_AGE_MINUTES",
  "HEALTH_REAPER_GRACE_SAMPLES",
] as const

/** How strict a value's own bound is, after the one shared parse (@cto, 2026-10-15). */
export type ThresholdKind = "integer" | "float" | "percent"

export type ThresholdRefusal = {
  /** The variable the operator set. */
  readonly envVar: string
  /** The value it held, quoted as the operator typed it. */
  readonly raw: string
  /** Why the read was refused. One parse (Number) for every value, then the kind's own bound. */
  readonly reason: "not-a-number" | "not-positive" | "not-an-integer" | "not-a-percent"
  /** What the check that reads this value does now. */
  readonly consequence: string
}

/**
 * One strict reader for one numeric threshold (29561 item 4, 29572) - the only read path for any of the twelve.
 *
 * A throw is not the cure: `defaultThresholds()` runs inside this plugin's own `start()`, and the plugin loader disables
 * any plugin whose start throws, so a loud refusal at load would have switched off the disk checks, the bridge-lost
 * paging and the reaper together, behind one log line nobody reads (@cto, 2026-10-15). The refusal is returned beside
 * the value instead, carrying what the affected check now does; start() pages once about every entry.
 */
function readNumericThreshold(
  envVar: string,
  fallback: string,
  kind: ThresholdKind,
  onRefusal: ThresholdConsequence,
): { readonly value: number; readonly refusal?: ThresholdRefusal } {
  const declaredDefault = Number(fallback)
  const raw = process.env[envVar] ?? fallback
  const trimmed = raw.trim()
  const consequence = onRefusal.kind === "off" ? onRefusal.check + " is OFF" : "default " + declaredDefault + " in use"
  // ONE parse for every value, so this file has one strictness: Number() reads "85abc" and "0.8x" as NaN rather than as
  // a silent 85 and 0.8 - the old parseInt/parseFloat accepted both - and an empty value stays not-a-number rather
  // than reading as 0 (@cto, 2026-10-15). The kind then applies its own bound.
  const value = trimmed === "" ? Number.NaN : Number(trimmed)
  const refuse = (
    reason: ThresholdRefusal["reason"],
  ): { readonly value: number; readonly refusal: ThresholdRefusal } => ({
    refusal: { envVar, raw, reason, consequence },
    value: declaredDefault,
  })
  if (!Number.isFinite(value)) return refuse("not-a-number")
  if (kind === "percent" && !(value > 0 && value <= 100)) return refuse("not-a-percent")
  if (kind === "integer" && !Number.isInteger(value)) return refuse("not-an-integer")
  if (value <= 0) return refuse("not-positive")
  return { value }
}

/** The one line that names every refused threshold and what its check is doing instead (29561 item 4, 29572). */
export function formatThresholdRefusals(refusals: readonly ThresholdRefusal[]): string {
  const parts = refusals.map((refusal) => {
    const why =
      refusal.reason === "not-a-number"
        ? "is not a number"
        : refusal.reason === "not-an-integer"
          ? "is not a whole number"
          : refusal.reason === "not-a-percent"
            ? "is not a percentage above 0 and at most 100"
            : "is not above zero"
    return refusal.envVar + " " + why + ": " + JSON.stringify(refusal.raw) + " - " + refusal.consequence
  })
  const plural = refusals.length === 1 ? "" : "s"
  return (
    refusals.length +
    " health threshold" +
    plural +
    " refused: " +
    parts.join("; ") +
    ". Every other check is still running, and no check was left comparing against a value nobody chose (29561 item 4, 29572)"
  )
}

/**
 * The thresholds, with every refusal riding beside the values when there is one (29561 item 4, 29572).
 *
 * One reader, never two: all twelve values go through readNumericThreshold, so there is one strict-env-read mechanism
 * in this file. A caller that can act on a refusal (this plugin's own `start()`) pages once; a caller that only needs
 * numbers is unaffected. No refusal throws on its way back to the plugin loader, because that loader disables the whole
 * plugin whose start throws.
 */
export function defaultThresholds(pollIntervalSec: number = DEFAULT_HEALTH_POLL_INTERVAL_SEC): HealthThresholds {
  const refusals: ThresholdRefusal[] = []
  const off = (check: string): ThresholdConsequence => ({ kind: "off", check })
  const useDefault: ThresholdConsequence = { kind: "default" }
  const read = (envVar: string, fallback: string, kind: ThresholdKind, onRefusal: ThresholdConsequence): number => {
    const result = readNumericThreshold(envVar, fallback, kind, onRefusal)
    if (result.refusal !== undefined) refusals.push(result.refusal)
    return result.value
  }
  const reaperOff = (): ThresholdConsequence =>
    off("the process reaper (HEALTH_REAPER_ENABLED=0 is the declared way to switch it off)")
  // Passive alerts keep the declared default: an alert left running protects more than one switched off.
  const cpuWarningMultiplier = read("HEALTH_CPU_WARNING", "0.8", "float", useDefault)
  const cpuCriticalMultiplier = read("HEALTH_CPU_CRITICAL", "1.5", "float", useDefault)
  const memWarningPercent = read("HEALTH_MEM_WARNING", "85", "percent", useDefault)
  const memCriticalPercent = read("HEALTH_MEM_CRITICAL", "95", "percent", useDefault)
  const processCountWarning = read("HEALTH_PROC_WARNING", "50", "integer", useDefault)
  const processPerAgent = read("HEALTH_PROC_PER_AGENT", "10", "integer", useDefault)
  const processChiefConst = read("HEALTH_PROC_CHIEF_CONST", "6", "integer", useDefault)
  const processSafetyMargin = read("HEALTH_PROC_SAFETY_MARGIN", "1.5", "float", useDefault)
  const diskWarningPercent = read("HEALTH_DISK_WARNING", "85", "percent", useDefault)
  const diskCriticalPercent = read("HEALTH_DISK_CRITICAL", "95", "percent", useDefault)
  const fdWarningPercent = read("HEALTH_FD_WARNING", "70", "percent", useDefault)
  const ghRateLimitWarning = read("HEALTH_GH_RATELIMIT_WARNING", "20", "percent", useDefault)
  // The reaper kills processes, so ANY refused reaper parameter turns it OFF rather than run it on a default nobody chose.
  const reaperAgeMinutes = read("HEALTH_REAPER_AGE_MINUTES", "30", "integer", reaperOff())
  const reaperGraceSamples = read("HEALTH_REAPER_GRACE_SAMPLES", "6", "integer", reaperOff())
  const reaperCpuThreshold = read("HEALTH_REAPER_CPU_THRESHOLD", "80", "float", reaperOff())
  const reaperRefused = REAPER_PARAMETER_ENV_VARS.some((envVar) => refusals.some((entry) => entry.envVar === envVar))
  return {
    ...(refusals.length === 0 ? {} : { thresholdRefusals: refusals }),
    cpuWarningMultiplier,
    cpuCriticalMultiplier,
    memWarningPercent,
    memCriticalPercent,
    processCountWarning,
    processPerAgent,
    processChiefConst,
    processSafetyMargin,
    diskWarningPercent,
    diskCriticalPercent,
    fdWarningPercent,
    ghRateLimitWarning,
    // At 10s interval, 3 samples = 30s sustained
    sustainedSamples: 3,
    // 30382: 180 s of observation time, 50 s of it qualifying — the replayed candidate, deliberately not an env knob.
    cpuWindowMs: 180_000,
    cpuQualifyingMs: 50_000,
    cpuGapMs: cpuGapMsForCadence(pollIntervalSec),
    reaperEnabled: process.env.HEALTH_REAPER_ENABLED !== "0" && !reaperRefused,
    reaperCpuThreshold,
    reaperAgeMinutes,
    reaperGraceSamples,
  }
}

// ---------------------------------------------------------------------------
// Alert delivery — pure helper
// ---------------------------------------------------------------------------

export type HealthAlertDeliveryPlan = { kind: "broadcast" } | { kind: "direct"; recipients: readonly string[] }
type HealthSession = { name: string; pid: number; role: string }

/** Choose one fleet broadcast or one DM per unique responsible session. */
export function planHealthAlertDelivery(args: {
  severity: "warning" | "critical"
  attributedSessions: Set<string>
  hasUnattributed: boolean
}): HealthAlertDeliveryPlan {
  const shouldBroadcast = args.severity === "critical" || args.attributedSessions.size === 0 || args.hasUnattributed
  if (shouldBroadcast) return { kind: "broadcast" }
  return {
    kind: "direct",
    recipients: [...args.attributedSessions].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
  }
}

/** Resolve sampled attribution through stable live PIDs immediately before a
 * direct send, so a session renamed after metrics collection receives the
 * alert under its current canonical name. */
export function resolveLiveHealthRecipients(
  attributedSessions: ReadonlySet<string>,
  sampledSessions: readonly HealthSession[],
  liveSessions: readonly HealthSession[],
): Set<string> {
  const resolved = new Set<string>()
  for (const attributedName of attributedSessions) {
    const sampled = sampledSessions.find((session) => session.name === attributedName)
    const byPid = sampled && sampled.pid > 0 ? liveSessions.find((session) => session.pid === sampled.pid) : undefined
    const live = byPid ?? liveSessions.find((session) => session.name === attributedName)
    if (live) resolved.add(live.name)
  }
  return resolved
}

/** Execute the delivery plan without per-client fleet fanout. */
export function deliverHealthAlert(
  api: Pick<TribeClientApi, "send" | "broadcast" | "getActiveSessions">,
  alert: Pick<HealthAlert, "type" | "severity">,
  message: string,
  attributedSessions: Set<string>,
  hasUnattributed: boolean,
  sampledSessions?: readonly HealthSession[],
): HealthAlertDeliveryPlan {
  const delivery = planHealthAlertDelivery({
    severity: alert.severity,
    attributedSessions,
    hasUnattributed,
  })
  const topic = `health:${alert.type}:${alert.severity}`
  if (delivery.kind === "broadcast") {
    api.broadcast(message, topic, undefined, {
      delivery: alert.severity === "critical" ? "push" : "pull",
      topic,
    })
    return delivery
  }
  const liveSessions = api.getActiveSessions()
  const recipients = [
    ...resolveLiveHealthRecipients(attributedSessions, sampledSessions ?? liveSessions, liveSessions),
  ].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
  for (const recipient of recipients) {
    api.send(recipient, message, topic, undefined, { delivery: "push", topic })
  }
  return { kind: "direct", recipients }
}

// ---------------------------------------------------------------------------
// Metrics collection
// ---------------------------------------------------------------------------

/** Collect OS-level metrics (no child process needed). */
export function collectOsMetrics(): Omit<
  HealthMetrics,
  "bunProcesses" | "disk" | "cpu" | "processObservation" | "scalarObservation"
> & {
  cpu: Omit<HealthMetrics["cpu"], "topProcesses">
} {
  const [load1 = 0, load5 = 0] = loadavg()
  const totalBytes = totalmem()
  const freeBytes = freemem()
  const totalMB = Math.round(totalBytes / 1024 / 1024)
  const availableMB = Math.round(freeBytes / 1024 / 1024)
  const usedMB = totalMB - availableMB
  const pressurePercent = Math.round((usedMB / totalMB) * 100)

  return {
    cpu: {
      loadAvg1m: Math.round(load1 * 100) / 100,
      loadAvg5m: Math.round(load5 * 100) / 100,
      coreCount: cpus().length,
    },
    memory: {
      totalMB,
      usedMB,
      availableMB,
      pressurePercent,
      swapUsedMB: 0, // Populated by collectSwapUsage on macOS
    },
    timestamp: Date.now(),
  }
}

/** Parse macOS `sysctl vm.swapusage` output. */
export function parseSwapUsage(output: string): number {
  // Format: "vm.swapusage: total = 2048.00M  used = 123.45M  free = 1924.55M"
  const match = output.match(/used\s*=\s*([\d.]+)M/)
  return match ? parseFloat(match[1] ?? "0") : 0
}

/**
 * Parse macOS `vm_stat` output into a count of pages by category, plus page size.
 *
 * On macOS, Node's os.freemem() returns ONLY pages from the "free" pool — it does
 * not count "inactive" or "speculative" pages even though those are reclaimable
 * on demand. So a healthy system with 10 GB free + 50 GB inactive is reported as
 * "96% used" by os.freemem()-based math, triggering false "memory critical"
 * alarms. The fix is to parse vm_stat directly and compute pressure from the
 * pages that are actually in use — matching what Activity Monitor reports as
 * "Memory Used" (app memory + wired + compressed) and treating inactive +
 * speculative as reclaimable. See km-tribe.reliability-sweep-0415.
 *
 * Typical output header:
 *   Mach Virtual Memory Statistics: (page size of 16384 bytes)
 *   Pages free:                               641676.
 *   Pages active:                            3502447.
 *   Pages inactive:                          3101917.
 *   Pages speculative:                        461909.
 *   Pages wired down:                        1234567.
 *   Pages occupied by compressor:             234567.
 *   ...
 */
export function parseVmStat(output: string): {
  pageSizeBytes: number
  free: number
  active: number
  inactive: number
  speculative: number
  wired: number
  compressed: number
} {
  const pageSizeMatch = output.match(/page size of (\d+) bytes/)
  const pageSizeBytes = pageSizeMatch ? parseInt(pageSizeMatch[1] ?? "16384", 10) : 16384

  const readPages = (label: string): number => {
    const re = new RegExp(`${label}:\\s*(\\d+)\\.?`)
    const m = output.match(re)
    return m ? parseInt(m[1] ?? "0", 10) : 0
  }

  return {
    pageSizeBytes,
    free: readPages("Pages free"),
    active: readPages("Pages active"),
    inactive: readPages("Pages inactive"),
    speculative: readPages("Pages speculative"),
    wired: readPages("Pages wired down"),
    compressed: readPages("Pages occupied by compressor"),
  }
}

/** Parse one atomic process snapshot from
 * `ps -axo pid=,ppid=,pgid=,%cpu=,%mem=,command=`. */
export function parseProcessSnapshot(psOutput: string): HealthProcess[] {
  const processes: HealthProcess[] = []
  for (const line of psOutput.trim().split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+(.+)$/u)
    if (!match) continue
    const [, pidRaw = "", ppidRaw = "", pgidRaw = "", cpuRaw = "", memRaw = "", command = ""] = match
    const pid = Number.parseInt(pidRaw, 10)
    const ppid = Number.parseInt(ppidRaw, 10)
    const pgid = Number.parseInt(pgidRaw, 10)
    const cpu = Number.parseFloat(cpuRaw)
    const mem = Number.parseFloat(memRaw)
    if (![pid, ppid, pgid, cpu, mem].every(Number.isFinite)) continue
    processes.push({ pid, ppid, pgid, cpu, mem, command })
  }
  return processes
}

function isDescendantOf(pid: number, ancestorPid: number, pidToParent: ReadonlyMap<number, number>): boolean {
  let current = pid
  const visited = new Set<number>()
  while (current > 1 && !visited.has(current)) {
    if (current === ancestorPid) return true
    visited.add(current)
    const parent = pidToParent.get(current)
    if (parent === undefined) return false
    current = parent
  }
  return false
}

/**
 * Derive CPU/process-count inputs from one coherent process snapshot. The
 * monitor's own process group is excluded in addition to its descendant tree:
 * probe children inherit the group, while a descendant may start a new group.
 */
export function deriveProcessMetricsFromSnapshot(
  psOutput: string,
  supervisorPid: number,
): {
  topProcesses: HealthMetrics["cpu"]["topProcesses"]
  bunProcesses: number
  pidToParent: Map<number, number>
} {
  const snapshot = parseProcessSnapshot(psOutput)
  const pidToParent = new Map(snapshot.map((process) => [process.pid, process.ppid]))
  const supervisorPgid = snapshot.find((process) => process.pid === supervisorPid)?.pgid
  const observed = snapshot.filter(
    (process) =>
      process.pid !== supervisorPid &&
      (supervisorPgid === undefined || process.pgid !== supervisorPgid) &&
      !isDescendantOf(process.pid, supervisorPid, pidToParent),
  )

  return {
    // Match the operator survey's definition of a real CPU offender. A quiet
    // process must never become a blame target merely because it filled slot 5.
    topProcesses: topCpuConsumers(observed.filter((process) => process.cpu > CPU_OFFENDER_MIN_PERCENT)),
    bunProcesses: countBunNodeProcesses(observed),
    pidToParent,
  }
}

/** Derive ranking and count inputs from the exact canonical observation that
 * also carries routing. No PID is ever joined to a separately sampled table. */
export function deriveProcessMetricsFromCanonical(
  observation: Extract<CanonicalProcessObservation, { kind: "available" }>,
  supervisorPid: number,
  totalBytes?: number,
): {
  topProcesses: HealthMetrics["cpu"]["topProcesses"]
  bunProcesses: number
  pidToParent: Map<number, number>
} {
  const snapshot: HealthProcess[] = observation.processes.map(({ process }) => ({
    command: process.command,
    cpu: process.cpuPercent ?? 0,
    ...(process.rssBytes === undefined || totalBytes === undefined || totalBytes <= 0
      ? {}
      : { mem: (process.rssBytes / totalBytes) * 100 }),
    pgid: process.pgid,
    pid: process.pid,
    ppid: process.ppid,
  }))
  const pidToParent = new Map(snapshot.map((process) => [process.pid, process.ppid]))
  const supervisorPgid = snapshot.find((process) => process.pid === supervisorPid)?.pgid
  const observed = snapshot.filter(
    (process) =>
      process.pid !== supervisorPid &&
      (supervisorPgid === undefined || process.pgid !== supervisorPgid) &&
      !isDescendantOf(process.pid, supervisorPid, pidToParent),
  )
  return {
    topProcesses: topCpuConsumers(observed.filter((process) => process.cpu > CPU_OFFENDER_MIN_PERCENT)),
    bunProcesses: countBunNodeProcesses(observed),
    pidToParent,
  }
}

/**
 * Attribute a process to a tribe session by walking the PPID chain.
 * Session PIDs are stdio-adapter PIDs — their parent is the Claude Code process.
 * High-CPU processes are siblings (other children of the same Claude Code parent).
 */
export function attributeToSession(
  pid: number,
  pidToParent: Map<number, number>,
  sessions: Array<{ name: string; pid: number }>,
): string | null {
  // Build session parent PID map: Claude Code PID → session name
  const sessionParentToName = new Map<number, string>()
  for (const s of sessions) {
    const parentPid = pidToParent.get(s.pid)
    if (parentPid !== undefined) {
      sessionParentToName.set(parentPid, s.name)
    }
    // Also match the session PID itself
    sessionParentToName.set(s.pid, s.name)
  }

  // Walk up the PPID chain from the target process
  let current = pid
  const visited = new Set<number>()
  while (current > 1 && !visited.has(current)) {
    visited.add(current)
    const parent = pidToParent.get(current)
    if (parent === undefined) break

    // Check if the parent is a known Claude Code process
    const sessionName = sessionParentToName.get(parent)
    if (sessionName) return sessionName

    current = parent
  }

  return null
}

/** Count bun/node processes from a parsed process list. */
export function countBunNodeProcesses(processes: Array<{ command: string }>): number {
  return processes.filter((p) => /\b(bun|node)\b/.test(p.command)).length
}

/** Get top N CPU consumers from a parsed process list. */
export function topCpuConsumers(
  processes: Array<{ pid: number; cpu: number; mem?: number; command: string }>,
  n = 5,
): Array<{ pid: number; cpu: number; mem?: number; command: string }> {
  return [...processes]
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, n)
    .map((p) => ({
      pid: p.pid,
      cpu: p.cpu,
      ...(p.mem === undefined ? {} : { mem: p.mem }),
      command: p.command.slice(0, HEALTH_ALERT_ARGV_MAX_CHARS),
    }))
}

export function formatHealthAlertForDelivery(
  alert: Pick<HealthAlert, "type" | "message" | "topOffenders">,
  pidToParent: Map<number, number>,
  sessions: Array<{ name: string; pid: number; role: string }>,
): { message: string; attributedSessions: Set<string>; hasUnattributed: boolean } {
  const sessionLoad = new Map<string, string[]>()
  for (const process of alert.topOffenders) {
    const session = attributeToSession(process.pid, pidToParent, sessions)
    const key = session ?? "unattributed"
    const offenders = sessionLoad.get(key) ?? []
    const argv = process.command.slice(0, HEALTH_ALERT_ARGV_MAX_CHARS)
    offenders.push(`pid=${process.pid} cpu=${process.cpu}% argv=${argv}`)
    sessionLoad.set(key, offenders)
  }

  const attribution = [...sessionLoad].map(([name, offenders]) => `${name}: ${offenders.join(", ")}`).join(" | ")
  const attributedSessions = new Set([...sessionLoad.keys()].filter((name) => name !== "unattributed"))

  return {
    message:
      attribution !== ""
        ? `${alert.message}. ${attribution}`
        : alert.type === "cpu"
          ? `${alert.message}. offenders=none above ${CPU_OFFENDER_MIN_PERCENT}% after supervisor exclusion`
          : alert.message,
    attributedSessions,
    hasUnattributed: sessionLoad.has("unattributed"),
  }
}

/** Format process blame from the same canonical observation that produced the
 * offender ranking. Unknown and unowned remain operator-routed states. */
export function formatCanonicalHealthAlertForDelivery(
  alert: Pick<HealthAlert, "type" | "message" | "topOffenders">,
  observation: Extract<CanonicalProcessObservation, { kind: "available" }>,
): { message: string; attributedSessions: Set<string>; hasUnattributed: boolean } {
  const byPid = new Map(observation.processes.map((row) => [row.process.pid, row]))
  const excludedByPid = new Map((observation.excludedRows ?? []).map((row) => [row.pid, row]))
  const attributedSessions = new Set<string>()
  const offenders: string[] = []
  let hasUnattributed = false
  for (const process of alert.topOffenders) {
    const row = byPid.get(process.pid)
    const argv = process.command.slice(0, HEALTH_ALERT_ARGV_MAX_CHARS)
    const prefix = `pid=${process.pid} cpu=${process.cpu}% argv=${argv}`
    if (row?.attribution.kind === "owned" || row?.attribution.kind === "exempt") {
      attributedSessions.add(row.attribution.ownerId)
      offenders.push(`${row.attribution.ownerId} via=${row.attribution.via}: ${prefix}`)
      continue
    }
    hasUnattributed = true
    const excluded = row === undefined ? excludedByPid.get(process.pid) : undefined
    if (row?.attribution.kind === "unknown") {
      const evidence = row.attribution.evidence
      offenders.push(
        `unknown(${row.attribution.reason}; owners=${evidence.ownerIds.join(",") || "none"}; ownerCount=${evidence.ownerCount}; via=${evidence.vias.join(",") || "none"}; queried=${observation.diagnostic.query}; location=${observation.diagnostic.location}; excluded=${observation.diagnostic.excluded.join(",")}): ${prefix}`,
      )
    } else if (excluded !== undefined) {
      // Its census row was malformed and set aside (hh 25912): nothing about its owner was read, so it is not unowned.
      offenders.push(`excluded (${excluded.field}=${JSON.stringify(excluded.value) ?? "undefined"}): ${prefix}`)
    } else {
      offenders.push(`unowned: ${prefix}`)
    }
  }
  return {
    message:
      offenders.length > 0
        ? `${alert.message}. ${offenders.join(" | ")}`
        : alert.type === "cpu"
          ? `${alert.message}. offenders=none above ${CPU_OFFENDER_MIN_PERCENT}% after supervisor exclusion`
          : alert.message,
    attributedSessions,
    hasUnattributed,
  }
}

type CollectedProcessObservation = CanonicalProcessObservation | { readonly kind: "standalone-os" }

// The census bound is DESIGNED, so an incident that reports it as a bare reason
// string reports a working mechanism as an unexplained absence. Name the bound
// and say it is expected — but only for the reason that actually is the bound,
// or the note becomes a louder lie than the silence it replaces
// (@i/1-instruments/24962).
function censusBoundNote(reason: string): string {
  if (reason !== "source-command-timeout") return ""
  return (
    `: the census bound fired (${SYSMON_COMMAND_TIMEOUT_MS / 1000}s idle, scaled with the load up to ` +
    `${SYSMON_COMMAND_TIMEOUT_MAX_MS / 1000}s), which is expected under load`
  )
}

/**
 * ONE RULE, ONE PLACE: advance or clear the consecutive-blindness run for a
 * census, and return the run length. The sample loop calls this and reads the
 * returned run; the alert fires from that run.
 *
 * The run is stated here rather than inline in the sample loop because the loop
 * is a closure no test can drive. Passing a count straight to the formatter
 * would prove the formatter renders a number and say nothing about whether
 * anything ever counts one (@i/1-instruments/24962).
 *
 * `kind` accepts both spellings of a failed census: the canonical observation's
 * `"unavailable"` and the metrics field's `"canonical-unavailable"`.
 */
export function recordAttributionBlindness(
  state: { attributionBlindSamples: number; firedAlerts?: Set<string> },
  observation: { readonly kind: string },
): number {
  if (observation.kind === "unavailable" || observation.kind === "canonical-unavailable") {
    state.attributionBlindSamples++
  } else {
    state.attributionBlindSamples = 0
    state.firedAlerts?.delete("attribution:blind")
  }
  return state.attributionBlindSamples
}

// A standing failure restated N times reads as N unrelated events unless the
// restatement carries its own count (@i/1-instruments/24962).
function consecutiveNote(consecutiveBlindSamples: number): string {
  if (consecutiveBlindSamples < 2) return ""
  return `; attribution has now failed ${String(consecutiveBlindSamples)} consecutive samples`
}

export function formatCollectedHealthAlert(
  alert: Pick<HealthAlert, "type" | "message" | "topOffenders">,
  observation: CollectedProcessObservation,
  pidToParent: Map<number, number>,
  sessions: HealthSession[],
  consecutiveBlindSamples = 1,
): { message: string; attributedSessions: Set<string>; hasUnattributed: boolean } {
  if (observation.kind === "standalone-os") return formatHealthAlertForDelivery(alert, pidToParent, sessions)
  if (observation.kind === "available") return formatCanonicalHealthAlertForDelivery(alert, observation)
  // An unattributable incident still owes the reader a next move: the same
  // census, run by hand without the bound (@i/1-instruments/24962).
  const byHand = `hab sysmon snapshot --state-root ${observation.diagnostic.location}`
  return {
    attributedSessions: new Set<string>(),
    hasUnattributed: true,
    message: `${alert.message}. process attribution unavailable (${observation.reason})${censusBoundNote(observation.reason)}${consecutiveNote(consecutiveBlindSamples)}; run \`${byHand}\` to attribute by hand; queried ${observation.diagnostic.query} in ${observation.diagnostic.location}; excluded ${observation.diagnostic.excluded.join(",")}`,
  }
}

export function ownerForLockHolder(
  holderPid: number,
  observation: CollectedProcessObservation,
  pidToParent: Map<number, number>,
  sessions: HealthSession[],
): string | null {
  // lsof observes the holder after the canonical batch and supplies only a
  // PID. Without the holder's start time, joining it to an older incarnation
  // would be cross-batch attribution and can misroute after PID reuse.
  if (observation.kind === "available") return null
  if (observation.kind === "standalone-os") return attributeToSession(holderPid, pidToParent, sessions)
  return null
}

async function checkCollectedProcessReaper(
  observation: CollectedProcessObservation,
  metrics: HealthMetrics,
  pidToParent: Map<number, number>,
  sessions: HealthSession[],
  thresholds: HealthThresholds,
  state: AlertState,
  api: TribeClientApi,
): Promise<void> {
  if (observation.kind === "standalone-os") {
    await checkReaper(metrics.cpu.topProcesses, pidToParent, sessions, thresholds, state, api)
    return
  }
  checkCanonicalReaper(observation, thresholds, state.canonicalReaper, api, sessions)
}

// ---------------------------------------------------------------------------
// GitHub API rate limit
// ---------------------------------------------------------------------------

/** Parse GitHub `/rate_limit` JSON output. */
export function parseGhRateLimit(jsonOutput: string): { remaining: number; limit: number; resetAt: number } | null {
  try {
    const data = JSON.parse(jsonOutput) as Record<string, unknown>
    const resources = data?.resources as Record<string, unknown> | undefined
    const core = resources?.core as Record<string, unknown> | undefined
    if (
      core &&
      typeof core.remaining === "number" &&
      typeof core.limit === "number" &&
      typeof core.reset === "number"
    ) {
      return { remaining: core.remaining, limit: core.limit, resetAt: core.reset }
    }
    return null
  } catch {
    // silent-fallback-allow: malformed gh rate-limit JSON disables optional GitHub quota telemetry.
    return null
  }
}

export type GitHubRateLimitSample =
  | { readonly kind: "ok"; readonly rateLimit: { remaining: number; limit: number; resetAt: number } }
  | { readonly kind: "missing-token"; readonly status: string }
  | { readonly kind: "error"; readonly message: string }

/**
 * Sample GitHub REST `/rate_limit` using ONLY the explicitly declared
 * `GITHUB_TOKEN` env var — never spawning `gh` or falling back to an
 * operator's personal `gh` CLI login (#33176).
 */
export async function sampleGitHubRateLimit(options?: {
  env?: Readonly<Record<string, string | undefined>>
  fetchFn?: typeof fetch
  apiBaseUrl?: string
}): Promise<GitHubRateLimitSample> {
  const token = getGitHubToken(options?.env)
  if (!token) {
    return { kind: "missing-token", status: MISSING_GITHUB_TOKEN_STATUS }
  }
  const fetchFn = options?.fetchFn ?? fetch
  const baseUrl = (options?.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "")
  try {
    const res = await fetchFn(`${baseUrl}/rate_limit`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "bearly-health-monitor/0.1.0",
      },
      signal: AbortSignal.timeout(10_000),
    })
    const body = await res.text()
    if (!res.ok) {
      return {
        kind: "error",
        message: `GitHub API /rate_limit HTTP ${res.status}: ${body.replace(/\s+/g, " ").slice(0, 120)}`,
      }
    }
    const rateLimit = parseGhRateLimit(body)
    if (!rateLimit) {
      return { kind: "error", message: "GitHub API /rate_limit returned unparseable JSON" }
    }
    return { kind: "ok", rateLimit }
  } catch (err) {
    return {
      kind: "error",
      message: `GitHub API /rate_limit fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export async function checkGitHubRateLimit(
  alertState: Pick<AlertState, "firedAlerts">,
  thresholds: Pick<HealthThresholds, "ghRateLimitWarning">,
  api: Pick<TribeClientApi, "broadcast">,
  options?: {
    env?: Readonly<Record<string, string | undefined>>
    fetchFn?: typeof fetch
    apiBaseUrl?: string
    nowMs?: number
  },
): Promise<GitHubRateLimitSample> {
  const result = await sampleGitHubRateLimit(options)
  if (result.kind === "missing-token") {
    if (!alertState.firedAlerts.has("gh-rate-limit:missing-token")) {
      alertState.firedAlerts.add("gh-rate-limit:missing-token")
      const msg = `GitHub API rate limit monitor inactive: ${result.status}`
      log.warn?.(msg)
      api.broadcast(msg, "health:gh-rate-limit:missing-token", undefined, {
        delivery: "pull",
        topic: "health:gh-rate-limit:missing-token",
      })
    }
    return result
  }
  alertState.firedAlerts.delete("gh-rate-limit:missing-token")
  if (result.kind === "error") {
    log.warn?.(`health:gh-rate-limit: ${result.message}`)
    return result
  }
  const { rateLimit } = result
  const usagePercent = ((rateLimit.limit - rateLimit.remaining) / rateLimit.limit) * 100
  const remainingPercent = 100 - usagePercent
  if (remainingPercent < thresholds.ghRateLimitWarning && !alertState.firedAlerts.has("gh-rate-limit:warning")) {
    alertState.firedAlerts.add("gh-rate-limit:warning")
    const nowMs = options?.nowMs ?? Date.now()
    const resetIn = Math.max(0, Math.round((rateLimit.resetAt * 1000 - nowMs) / 60000))
    const msg = `GitHub API rate limit warning: ${rateLimit.remaining}/${rateLimit.limit} remaining (${Math.round(remainingPercent)}%). Resets in ${resetIn}min.`
    log.info?.(`alert: ${msg}`)
    api.broadcast(msg, "health:gh-rate-limit:warning", undefined, {
      delivery: "push",
      topic: "health:gh-rate-limit:warning",
    })
  } else if (remainingPercent >= thresholds.ghRateLimitWarning) {
    alertState.firedAlerts.delete("gh-rate-limit:warning")
  }
  return result
}

// ---------------------------------------------------------------------------
// File descriptor monitoring
// ---------------------------------------------------------------------------

/**
 * WHY `lsof` IS GONE, and why no filter could have saved it.
 *
 * The old sampler ran `lsof -n | wc -l` and called the LINE COUNT "open fds".
 * Two independent attempts to repair that by filtering were measured against
 * the kernel on the host that raised the false alarm (2026-09-08,
 * @ag/tribe/24297), and both failed:
 *
 *   lsof -n | wc -l                        200,011   (what the alarm counted)
 *   filtered to a numeric FD column        144,814
 *   lsof -n -F f, counting ^f<digits>      143,269
 *   kernel /proc/sys/fs/file-nr              6,639   (ground truth)
 *
 * The residual 20x is not noise and not a parsing bug: lsof lists one row per
 * TASK, so every descriptor a process holds is repeated once per THREAD. The
 * tribe daemon holds 89 descriptors and many threads. No column filter can
 * remove a duplication that is inherent to what lsof was asked to list, which
 * is why the count tracked thread count and flapped between samples.
 *
 * So the count comes from the kernel instead, and it is compared against a
 * limit of the SAME KIND. An all-process tally over `ulimit -n` — a PER-PROCESS
 * soft limit — was meaningless however accurate either half was.
 */
export type FdBasis = "linux-file-nr-vs-file-max"

export type FdReading =
  | { readonly kind: "measured"; readonly total: number; readonly limit: number; readonly basis: FdBasis }
  | { readonly kind: "not-measured"; readonly reason: string }

/** `/proc/sys/fs/file-nr` is "allocated  free  max"; the first field is the
 *  count of file handles the kernel currently has open, host-wide. */
export function parseFileNr(text: string): number | undefined {
  const allocated = text.trim().split(/\s+/u)[0]
  if (allocated === undefined) return undefined
  const n = Number.parseInt(allocated, 10)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/** `/proc/sys/fs/file-max`, the host-wide ceiling that pairs with file-nr. */
export function parseFileMax(text: string): number | undefined {
  const n = Number.parseInt(text.trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * Build the reading from whichever like-with-like pair is available.
 *
 * A sensor that cannot read reports NOT MEASURED rather than a value: emitting
 * a number from a source you could not read is how this alarm trained the fleet
 * to discount fd warnings before a real one ever arrived.
 */
export function resolveFdReading(sources: {
  readonly fileNr?: string | undefined
  readonly fileMax?: string | undefined
}): FdReading {
  const total = sources.fileNr === undefined ? undefined : parseFileNr(sources.fileNr)
  const limit = sources.fileMax === undefined ? undefined : parseFileMax(sources.fileMax)
  if (total !== undefined && limit !== undefined) {
    return { kind: "measured", total, limit, basis: "linux-file-nr-vs-file-max" }
  }
  return {
    kind: "not-measured",
    reason:
      "host-wide fd accounting needs /proc/sys/fs/file-nr and /proc/sys/fs/file-max, which this " +
      "host does not expose. Reporting NOT MEASURED rather than a value: the predecessor emitted " +
      "an lsof line count against a per-process ulimit, which fired falsely and flapped",
  }
}

// ---------------------------------------------------------------------------
// Git lock detection
// ---------------------------------------------------------------------------

export interface GitLockInfo {
  /** Absolute path to the lock file */
  path: string
  /** Short label: "main" for .git/index.lock, submodule name for modules lock */
  label: string
  /** PID and command of the process holding the lock (null if stale/unknown) */
  holder: { pid: number; command: string } | null
}

/** Parse lsof output to extract PID and command of file holder */
export function parseLsofOutput(output: string): { pid: number; command: string } | null {
  const lines = output.trim().split("\n")
  // Skip header line; parse first data line
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i]?.trim().split(/\s+/) ?? []
    // lsof columns: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
    if (parts.length < 2) continue
    const command = parts[0] ?? ""
    const pid = parseInt(parts[1] ?? "", 10)
    if (!isNaN(pid)) return { pid, command }
  }
  return null
}

/**
 * Find all git lock files: main repo + submodules.
 * Checks .git/index.lock and .git/modules/{name}/index.lock.
 */
export function findGitLockPaths(gitDir: string): Array<{ path: string; label: string }> {
  const locks: Array<{ path: string; label: string }> = []

  // Main repo lock
  const mainLock = `${gitDir}/index.lock`
  if (existsSync(mainLock)) {
    locks.push({ path: mainLock, label: "main" })
  }

  // Submodule locks: .git/modules/*/index.lock
  const modulesDir = `${gitDir}/modules`
  if (existsSync(modulesDir)) {
    try {
      const entries = readdirSync(modulesDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const subLock = `${modulesDir}/${entry.name}/index.lock`
        if (existsSync(subLock)) {
          locks.push({ path: subLock, label: entry.name })
        }
      }
    } catch {
      // Can't read modules dir — skip
    }
  }

  return locks
}

/**
 * Check if .git/index.lock exists and identify who holds it.
 * Returns null if no lock, or { pid, command } of the lock holder.
 */
export async function detectGitLock(gitDir: string): Promise<{ pid: number; command: string } | null> {
  const lockPath = `${gitDir}/index.lock`
  if (!existsSync(lockPath)) return null

  try {
    const proc = Bun.spawn(["lsof", lockPath], { stdout: "pipe", stderr: "ignore" })
    const output = await new Response(proc.stdout).text()
    return parseLsofOutput(output)
  } catch {
    // silent-fallback-allow: lsof failed, so the existing lock is reported without holder details.
    return null
  }
}

/**
 * Detect all git locks (main repo + submodules) and identify holders via lsof.
 * Returns an array of lock info objects with path, label, and holder details.
 */
export async function detectGitLocks(gitDir: string): Promise<GitLockInfo[]> {
  const lockPaths = findGitLockPaths(gitDir)
  if (lockPaths.length === 0) return []

  const results: GitLockInfo[] = []
  for (const { path, label } of lockPaths) {
    let holder: { pid: number; command: string } | null = null
    try {
      const proc = Bun.spawn(["lsof", path], { stdout: "pipe", stderr: "ignore" })
      const output = await new Response(proc.stdout).text()
      holder = parseLsofOutput(output)
    } catch {
      // lsof failed — lock exists but we can't determine holder
    }
    results.push({ path, label, holder })
  }
  return results
}

/**
 * Threshold in ms before alerting about a git lock with a live holder.
 *
 * Holderless locks never reach this threshold — they're reaped silently
 * after LOCK_REAP_AGE_MS (see below). This threshold applies only to locks
 * with an attributable holder via lsof: a slow git op, a hook running
 * lint/format/tsc, or a genuinely stuck process.
 *
 * 15s = 1.5x the default 10s poll interval, so the lock must genuinely
 * span more than one poll cycle before warning. Attribution (the holder's
 * session name when known) further filters noise.
 */
export const LOCK_ALERT_THRESHOLD_MS = 15_000

/** Threshold in ms for escalating a lock to a stale warning */
export const LOCK_STALE_THRESHOLD_MS = 30_000

/**
 * Minimum age in ms before auto-reaping a holderless lock.
 *
 * Git acquires `.git/index.lock` via `open(O_CREAT|O_EXCL)` and an active
 * holder is always visible via `lsof`. A lock with no holder is stale by
 * definition — there's no process to atomically rename it into place.
 *
 * The TOCTOU race between O_EXCL succeeding and the kernel registering the
 * FD visibly to lsof is sub-millisecond. A 1s guard closes it with zero
 * practical cost; real git ops complete in milliseconds.
 */
export const LOCK_REAP_AGE_MS = 1_000

/**
 * Attempt to reap a stale lock if it has no holder and has aged past the
 * race-guard threshold. Returns true if the lock was removed.
 *
 * Uses file mtime (when the lock was created) for age, not poll-based
 * "first-seen" — a fresh lock gets the full 1s grace regardless of when
 * the daemon noticed it.
 */
export function reapStaleLock(lock: GitLockInfo, nowMs: number = Date.now()): boolean {
  if (lock.holder) return false
  let fileMtimeMs: number
  try {
    fileMtimeMs = statSync(lock.path).mtimeMs
  } catch {
    // Already gone — treat as reaped.
    return true
  }
  if (nowMs - fileMtimeMs < LOCK_REAP_AGE_MS) return false
  try {
    unlinkSync(lock.path)
    return true
  } catch {
    // Race: another process reaped it, or we lack permissions.
    return false
  }
}

// ---------------------------------------------------------------------------
// Alert evaluation
// ---------------------------------------------------------------------------

export interface AlertState {
  cpuAboveCritical: number
  cpuAboveWarning: number
  memAboveCritical: number
  memAboveWarning: number
  /**
   * Consecutive samples where the scalar lane produced no disk capacity.
   *
   * A monitor that cannot see must say so. Without this the disk branch
   * silently cleared its own alerts whenever the metric was absent, so a host
   * whose scalar producer was gone looked exactly like a host under no
   * pressure — and did, through a 61G tmpfs reaching 86% and four seats losing
   * their shells with no warning (@i/4-supervision/24233).
   */
  scalarBlindSamples: number
  /**
   * Consecutive samples whose process census could not attribute.
   *
   * The same shape one level up: the monitor cannot attribute the load, and
   * without this nothing attributes the monitor's own failure to attribute.
   * Four incidents on 2026-09-17 each reported `source-command-timeout` and
   * each read as a separate event, so the fourth restatement carried no more
   * information than the first. A count is what separates a transient timeout
   * from a mechanism that has never once worked under load
   * (@i/1-instruments/24962).
   */
  attributionBlindSamples: number
  /** Track which alerts have been fired to avoid repeating */
  firedAlerts: Set<string>
  /** Per-alert last-fire timestamps (used by rate-limited alerts like chief:expired) */
  firedAt: Map<string, number>
  /** Track if we've already alerted about a git lock (dedup) */
  gitLockDetected: boolean
  /** Track when each lock was first seen — key is lock path, value is timestamp */
  lockFirstSeen: Map<string, number>
  /** Track which locks have had their stale warning sent */
  lockStaleWarned: Set<string>
  /** Reaper: tracked suspect PIDs with detection state */
  reaperSuspects: Map<number, ReaperSuspect>
  /** Managed reaper state is incarnation-keyed and never shared with the standalone ps path. */
  canonicalReaper: CanonicalReaperState
  /** Last canonical scalar fact evaluated for sustained thresholds. */
  lastScalarFact?: string
  /**
   * The canonical CPU window (30382): the evaluated observations inside the trailing `cpuWindowMs`, oldest first,
   * plus at most one older neighbour that serves as the left endpoint of the first in-window interval. The
   * standalone-os path never writes it; it keeps `cpuAboveCritical`/`cpuAboveWarning` above.
   */
  cpuWindow: CpuWindowSample[]
  /** What the sample that advanced `scalarBlindSamples` lacked: the whole scalar fact, or only `runnable` (30382). */
  scalarBlindCause?: ScalarBlindCause
}

export function createAlertState(): AlertState {
  return {
    cpuAboveCritical: 0,
    cpuAboveWarning: 0,
    cpuWindow: [],
    memAboveCritical: 0,
    memAboveWarning: 0,
    scalarBlindSamples: 0,
    attributionBlindSamples: 0,
    firedAlerts: new Set(),
    firedAt: new Map(),
    gitLockDetected: false,
    lockFirstSeen: new Map(),
    lockStaleWarned: new Set(),
    reaperSuspects: new Map(),
    canonicalReaper: createCanonicalReaperState(),
  }
}

/**
 * Format a git lock message for tribe broadcast.
 * Returns short plain-text messages suitable for tribe protocol.
 */
export function formatLockMessage(lock: GitLockInfo, sessionName: string | null, durationSec: number): string {
  const holder = formatLockHolder(lock, sessionName)
  const lockTarget = lock.label === "main" ? ".git/index.lock" : `.git/modules/${lock.label}/index.lock`
  return `git lock: ${lockTarget} held by ${holder} for ${durationSec}s`
}

/**
 * Format a stale lock warning message (>30s).
 */
export function formatStaleLockMessage(lock: GitLockInfo, sessionName: string | null, durationSec: number): string {
  const holder = formatLockHolder(lock, sessionName)
  const lockTarget = lock.label === "main" ? ".git/index.lock" : `.git/modules/${lock.label}/index.lock`
  return `git lock WARNING: ${lockTarget} held >${Math.floor(durationSec)}s by ${holder} -- may be stale`
}

// ---------------------------------------------------------------------------
// Bridge-lost paging (25662, @cto 430ba377)
// ---------------------------------------------------------------------------

export const BRIDGE_LOST_EMITTER = "tribe-health"
export const BRIDGE_LOST_CONDITION = "bridge-lost"
/** The health poll's interval when HEALTH_POLL_INTERVAL is unset. */
const DEFAULT_HEALTH_POLL_INTERVAL_SEC = 10
/** Bridge-lost judges a seat once per this many polls: the lag between a grace running out and the page. */
const BRIDGE_LOST_TICK_POLLS = 3
export const DEFAULT_BRIDGE_LOST_TICK_MS = DEFAULT_HEALTH_POLL_INTERVAL_SEC * BRIDGE_LOST_TICK_POLLS * 1000
/** Headroom past the slowest paced reload plus one tick. */
export const BRIDGE_LOST_GRACE_MARGIN_MS = 4_000
/**
 * The default grace is DERIVED from the adapters' reload deadline (25663 r3, @cto 5d1adade): a paced reload plus one
 * tick plus the margin. Widening the reload window, or slowing the health poll, lengthens the grace with it, so the
 * grace never falls inside a reload (25663 r4). An explicit TRIBE_BRIDGE_LOST_GRACE_SEC is validated instead.
 */
export function bridgeLostDefaultGraceMs(reloadDeadlineMs: number, tickMs: number): number {
  return reloadDeadlineMs + tickMs + BRIDGE_LOST_GRACE_MARGIN_MS
}
/**
 * The largest declared roster a bridge-lost grace supports (27825, @cto e19278ca): the reload deadline that fits
 * inside it (grace less one tick and the margin), one slot per seat. The config check names it so a roster past the
 * configured grace refuses loudly at config check (AC2) instead of sharing a reload slot.
 */
export function bridgeLostMaxDeclaredRoster(graceMs: number, tickMs: number): number {
  return reloadMaxDeclaredForDeadlineMs(graceMs - tickMs - BRIDGE_LOST_GRACE_MARGIN_MS)
}

export interface BridgeLostConfig {
  /** Paged in order; the first that is not itself lost receives the incident. */
  readonly owners: readonly string[]
  /** How long a seat stays missing-transport before it pages; longer than a reload re-exec. */
  readonly graceMs: number
}

export type BridgeLostArming =
  | { readonly armed: true; readonly config: BridgeLostConfig }
  | { readonly armed: false; readonly reason: string }

/**
 * Arm bridge-lost paging from the daemon's environment, or refuse by name. There is no default owner: a daemon
 * other habitats run must not page a seat name it was never told about. `reloadDeadlineMs` and `tickMs` are the live
 * bounds: the default grace is derived from them, and an explicit grace is validated against them (25663).
 * `declaredRoster` is the roster size the derived deadline was computed for (27825): the grace must support it, or the
 * check refuses with the ceiling named (AC2).
 */
export function parseBridgeLostConfig(
  env: Readonly<Record<string, string | undefined>>,
  bounds: { readonly reloadDeadlineMs?: number; readonly declaredRoster?: number; readonly tickMs?: number } = {},
): BridgeLostArming {
  const raw = env.TRIBE_BRIDGE_LOST_OWNERS
  if (raw === undefined || raw.trim() === "") {
    return { armed: false, reason: "TRIBE_BRIDGE_LOST_OWNERS is unset; name at least two owners" }
  }
  const owners = raw
    .split(",")
    .map((owner) => owner.trim())
    .filter((owner) => owner.length > 0)
  if (owners.length < 2) {
    return {
      armed: false,
      reason: `TRIBE_BRIDGE_LOST_OWNERS names ${owners.length} owner (${owners.join(", ")}); a lost owner needs a second to page`,
    }
  }
  const { reloadDeadlineMs, declaredRoster, tickMs = 0 } = bounds
  const graceRaw = env.TRIBE_BRIDGE_LOST_GRACE_SEC
  let graceMs: number
  if (graceRaw === undefined) {
    // The default follows the live tick and deadline this daemon runs with, so it cannot refuse itself.
    graceMs = bridgeLostDefaultGraceMs(
      reloadDeadlineMs ?? RELOAD_DEADLINE_MS,
      bounds.tickMs ?? DEFAULT_BRIDGE_LOST_TICK_MS,
    )
  } else {
    const graceSec = Number(graceRaw)
    if (!Number.isFinite(graceSec) || graceSec <= 0) {
      return {
        armed: false,
        reason: `TRIBE_BRIDGE_LOST_GRACE_SEC must be a positive number of seconds, got ${JSON.stringify(graceRaw)}`,
      }
    }
    graceMs = graceSec * 1000
    if (reloadDeadlineMs !== undefined && graceMs <= reloadDeadlineMs + tickMs) {
      return {
        armed: false,
        reason:
          `TRIBE_BRIDGE_LOST_GRACE_SEC=${graceSec} is not greater than the reload deadline (${reloadDeadlineMs / 1000} s) ` +
          `plus one tick (${tickMs / 1000} s); a reload would page`,
      }
    }
  }
  // 27825 AC2: name the ceiling. A roster past what the configured grace supports refuses loudly here, at config
  // check, rather than sharing a reload slot at daemon start.
  const maxDeclared = bridgeLostMaxDeclaredRoster(graceMs, tickMs)
  if (declaredRoster !== undefined && declaredRoster > maxDeclared) {
    return {
      armed: false,
      reason:
        `the declared roster names ${declaredRoster} seats but the bridge-lost grace of ${graceMs / 1000}s supports ` +
        `${maxDeclared}; raise TRIBE_BRIDGE_LOST_GRACE_SEC or lower the roster`,
    }
  }
  return { armed: true, config: { owners, graceMs } }
}

/** What one tick knows: transport projection plus the durable ball tracker's open bridge-lost incidents. */
export interface BridgeLostFacts {
  /** Seats hab expects up whose transport is gone (membership state `missing-transport`). */
  readonly missing: ReadonlyArray<{
    readonly name: string
    readonly launchParentPid: number | null
    readonly expectedRecord?: string
    /** The seat's last authenticated call (its presence heartbeat). A pull seat such as agy answers by calls and
     *  never holds a transport, so a fresh call means its bridge is serving (#30614). */
    readonly lastCallAt?: number
    /** The provider its row recorded at join, for repair advice that matches the seat; null when unrecorded. */
    readonly provider?: string | null
  }>
  /** Names with a live transport now. */
  readonly connected: ReadonlySet<string>
  /** Seats whose launch exited with a settled reason, mapped to that reason. */
  readonly exited: ReadonlyMap<string, string>
  /**
   * Seats hab expects up that have no live transport and are not missing-transport, mapped to their membership state:
   * a refused reconnect (`foreign-identity-transport`) or a launch with no row (`never-registered`).
   */
  readonly unreachable: ReadonlyMap<string, string>
  /** Open incidents from the durable tracker; never from memory, so a restart cannot lose a clear. */
  readonly openIncidents: ReadonlyArray<{ readonly subject: string; readonly recipient: string }>
}

/** Grace clocks only. The durable row has no last-live time, so first-seen is in memory: a restart delays a page by
 *  at most one grace and never loses a clear, because clears read the tracker. */
export interface BridgeLostMemory {
  readonly firstSeen: Map<string, number>
  /** Seats already announced to "*" because no owner was connected. */
  readonly broadcast: Set<string>
  /** The unreachable state each open incident's owner was last told, so a state is named once per change. */
  readonly namedState: Map<string, string>
}

let currentBridgeLostArming: BridgeLostArming = { armed: false, reason: "the health monitor has not started" }

/** The running monitor's arming, for cli_health and `tribe doctor` ("bridge-lost paging disarmed: <reason>"). */
export function getBridgeLostArming(): BridgeLostArming {
  return currentBridgeLostArming
}

let currentSampleTicker: SingleFlightRunner | undefined

/**
 * The health sample's own cadence, for cli_health and `tribe doctor`: a skipped tick is a sample nobody took, so its
 * count rides the rail rather than only the daemon log (24248, @cto bace5ece). Undefined until the monitor starts.
 */
export function getHealthSampleStats(): SingleFlightStats | undefined {
  return currentSampleTicker?.stats()
}

export function createBridgeLostMemory(): BridgeLostMemory {
  return { firstSeen: new Map(), broadcast: new Set(), namedState: new Map() }
}

export interface BridgeLostAction {
  readonly kind: "raise" | "clear" | "broadcast"
  readonly recipient: string
  readonly content: string
  /** The condition line. An incident wakes its owner on the open and when this changes, never on a new count. */
  readonly summary: string
  readonly incident?: { readonly emitter: string; readonly subject: string; readonly condition: string }
}

/** The /mcp menu is Claude's; any other recorded provider is told what works for it (#30614). An unrecorded
 *  provider keeps the advice it always had. */
function bridgeRepairAdvice(provider: string | null | undefined): string {
  if (provider === null || provider === undefined || provider === "claude") {
    return "Repair from its pane: /mcp, plugin:tribe:tribe, Reconnect."
  }
  return `${provider} has no /mcp menu: read its pane, then recover it through hab.`
}

const bridgeLostIncident = (seat: string) => ({
  emitter: BRIDGE_LOST_EMITTER,
  subject: seat,
  condition: BRIDGE_LOST_CONDITION,
})

/**
 * One tick of bridge-lost paging. Reads transport state only, never an unread count: on 2026-09-24 @chief reading
 * over the CLI silenced the unread-driven alert while its bridge stayed dead for five hours.
 */
export function checkBridgeLost(
  facts: BridgeLostFacts,
  now: number,
  memory: BridgeLostMemory,
  config: BridgeLostConfig,
): BridgeLostAction[] {
  const actions: BridgeLostAction[] = []
  const serving = new Map<string, number>()
  for (const seat of facts.missing) {
    if (seat.lastCallAt !== undefined && now - seat.lastCallAt < config.graceMs) serving.set(seat.name, seat.lastCallAt)
  }
  const lostSeats = facts.missing.filter((seat) => !serving.has(seat.name))
  const missingNames = new Set(lostSeats.map((seat) => seat.name))
  const open = new Map(facts.openIncidents.map((incident) => [incident.subject, incident.recipient]))

  for (const [subject, recipient] of open) {
    if (missingNames.has(subject)) continue
    const state = facts.unreachable.get(subject)
    if (state !== undefined && facts.exited.get(subject) === undefined) {
      if (memory.namedState.get(subject) !== state) {
        memory.namedState.set(subject, state)
        const content =
          `${subject}'s tribe bridge is still lost: membership reads it ${state}, so the incident stays open. ` +
          `Repair from its pane: /mcp, plugin:tribe:tribe, Reconnect.`
        const summary = `${subject}'s tribe bridge is still lost: ${state}`
        actions.push({ kind: "raise", recipient, content, summary, incident: bridgeLostIncident(subject) })
      }
      continue
    }
    const exit = facts.exited.get(subject)
    const lastCall = serving.get(subject)
    const why =
      exit !== undefined
        ? `${subject} exited (${exit}); hab owns the restart`
        : facts.connected.has(subject)
          ? `${subject}'s transport is live again`
          : lastCall !== undefined
            ? `${subject}'s calls are serving (last ${Math.round((now - lastCall) / 1000)}s ago); it holds no transport`
            : `${subject} is no longer a seat hab expects up`
    actions.push({
      kind: "clear",
      recipient,
      content: `cleared: ${why}`,
      summary: `cleared: ${why}`,
      incident: bridgeLostIncident(subject),
    })
  }
  for (const seat of memory.firstSeen.keys()) {
    if (!missingNames.has(seat)) memory.firstSeen.delete(seat)
  }
  for (const seat of memory.broadcast) {
    if (!missingNames.has(seat)) memory.broadcast.delete(seat)
  }
  for (const seat of memory.namedState.keys()) {
    if (!facts.unreachable.has(seat) || !open.has(seat)) memory.namedState.delete(seat)
  }

  for (const seat of lostSeats) {
    // A seat that answered by calls went silent at its last call, not when this monitor first saw it.
    const since = seat.lastCallAt ?? memory.firstSeen.get(seat.name) ?? now
    memory.firstSeen.set(seat.name, since)
    if (now - since < config.graceMs || open.has(seat.name)) continue
    const minutes = Math.floor((now - since) / 60_000)
    const expectedSource = seat.expectedRecord ? ` (${seat.expectedRecord})` : " (declared roster)"
    const content =
      `${seat.name}'s tribe bridge is lost ${minutes} min: hab expects it up${expectedSource}, its launch parent ` +
      `${seat.launchParentPid ?? "unknown"} has no transport. ${bridgeRepairAdvice(seat.provider)}`
    // Only an owner with a live transport can read the page: a lost, exited or never-registered owner cannot.
    const owner = config.owners.find((candidate) => candidate !== seat.name && facts.connected.has(candidate))
    if (owner !== undefined) {
      actions.push({
        kind: "raise",
        recipient: owner,
        content,
        summary: `${seat.name}'s tribe bridge is lost`,
        incident: bridgeLostIncident(seat.name),
      })
    } else if (!memory.broadcast.has(seat.name)) {
      memory.broadcast.add(seat.name)
      actions.push({
        kind: "broadcast",
        recipient: "*",
        content: `${content} Paged to everyone: no configured owner is connected (${config.owners.join(", ")}).`,
        summary: `${seat.name}'s tribe bridge is lost; no owner is connected`,
      })
    }
  }
  return actions
}

const bridgeLostEdgeEmitters = new WeakMap<BridgeLostMemory, EdgeAlertObservationEmitter>()
const bridgeLostOpenAlerts = new WeakMap<BridgeLostMemory, Map<string, string>>()

function bridgeLostEdgeEmitter(memory: BridgeLostMemory): EdgeAlertObservationEmitter {
  let emitter = bridgeLostEdgeEmitters.get(memory)
  if (emitter === undefined) {
    emitter = createEdgeAlertEmitter((line) => {
      process.stdout.write(line)
    })
    bridgeLostEdgeEmitters.set(memory, emitter)
  }
  return emitter
}

function bridgeLostOpenMap(memory: BridgeLostMemory): Map<string, string> {
  let open = bridgeLostOpenAlerts.get(memory)
  if (open === undefined) {
    open = new Map()
    bridgeLostOpenAlerts.set(memory, open)
  }
  return open
}

/** Read the tick's facts from the daemon and emit checkBridgeLost's edge observations on stdout (#31086 cutover). */
export function runBridgeLostTick(
  api: TribeClientApi,
  arming: BridgeLostArming,
  memory: BridgeLostMemory,
  now: number,
): void {
  if (!arming.armed || api.getSeatTransportFacts === undefined) return
  const transport = api.getSeatTransportFacts()
  const openMap = bridgeLostOpenMap(memory)
  const edgeEmitter = bridgeLostEdgeEmitter(memory)
  const openIncidents = [...openMap.entries()].map(([subject, recipient]) => ({ subject, recipient }))
  const missingNames = new Set(transport.missing.map((row) => row.name))
  const defaultOwner = arming.config.owners[0] ?? "@chief"
  for (const action of checkBridgeLost({ ...transport, openIncidents }, now, memory, arming.config)) {
    log.info?.(`bridge-lost ${action.kind} -> ${action.recipient}: ${action.content}`)
    const type = `health:${BRIDGE_LOST_CONDITION}`
    if (action.kind === "broadcast" || action.incident === undefined) {
      api.broadcast(action.content, type, undefined, { delivery: "push", topic: type, summary: action.summary })
    } else {
      edgeEmitter.emit({
        emitter: action.incident.emitter,
        subject: action.incident.subject,
        condition: action.incident.condition,
        state: action.kind === "raise" ? "firing" : "resolved",
        owner: action.recipient,
        summary: action.summary,
      })
      if (action.kind === "raise") openMap.set(action.incident.subject, action.recipient)
      else openMap.delete(action.incident.subject)
    }
  }
  // Emit absent -> resolved once for every healthy connected/exited seat so a restarted daemon resolves any
  // pre-restart firing bridge-lost alert; createEdgeAlertEmitter suppresses all subsequent healthy ticks.
  for (const seat of [...transport.connected, ...transport.exited.keys()]) {
    if (missingNames.has(seat) || openMap.has(seat)) continue
    edgeEmitter.emit({
      emitter: BRIDGE_LOST_EMITTER,
      subject: seat,
      condition: BRIDGE_LOST_CONDITION,
      state: "resolved",
      owner: defaultOwner,
      summary: `${seat}: bridge healthy`,
    })
  }
}

export const PROC_READ_PINNED_EMITTER = "health-monitor"
export const PROC_READ_PINNED_CONDITION = "proc-read-pinned"
/** Runtime health is @chief's; a stuck process is a host condition no seat owns. */
export const PROC_READ_PINNED_OWNER = "@chief"
/**
 * How long a census /proc read may stay pending before it names a stuck process (24248, @cto 0fb300a3): five minutes,
 * ten census intervals at hab's default 30 s. A read of a process's own cmdline or environ waits on that process's
 * mmap lock; on a loaded host it settles in milliseconds, so one held for ten censuses is a process holding its lock,
 * not load.
 */
export const PROC_READ_PINNED_AFTER_MS = 5 * 60_000

export interface ProcReadPinnedAction {
  readonly kind: "raise" | "clear"
  readonly recipient: string
  readonly content: string
  /** The condition line: stable while the condition holds, so a repeat never re-wakes the owner. */
  readonly summary: string
  readonly incident: { readonly emitter: string; readonly subject: string; readonly condition: string }
}

const procReadPinnedIncident = (subject: string) => ({
  emitter: PROC_READ_PINNED_EMITTER,
  subject,
  condition: PROC_READ_PINNED_CONDITION,
})

/**
 * The incident subject for one process incarnation. The incident key joins its parts with ":", which a part may not
 * contain, and a Linux start time is `linux:<boot id>:<ticks>`; so the start time's ":" become "/" (review-adhoc5
 * dc27b86b: with the raw start time every raise threw and no incident was ever sent).
 */
export function procReadPinnedSubject(pid: number, startTime: string | undefined): string {
  return `pid-${pid}@${(startTime ?? "start-unknown").replaceAll(":", "/")}`
}

function procReadPinnedPid(subject: string): string {
  return /^pid-(\d+)@/u.exec(subject)?.[1] ?? subject
}

/**
 * One census's verdict on pinned /proc reads. Raises once per process incarnation (pid plus start time) whose read has
 * been pending past the threshold, upserts only when its condition line changes, and clears when a later census no
 * longer reports the read (it settled, or the process is gone). A census that says nothing about pending reads (the
 * snapshot itself failed) changes nothing: absence of evidence there is not a settled read.
 */
export function checkPinnedProcReads(
  observation: CollectedProcessObservation,
  now: number,
  openIncidents: ReadonlyArray<{ readonly subject: string; readonly recipient: string }>,
  told: ReadonlyMap<string, string>,
): ProcReadPinnedAction[] {
  let pending: readonly PendingProcRead[]
  if (observation.kind === "available") pending = []
  else if (observation.kind === "unavailable" && observation.reason === "process-census-incomplete") {
    pending = observation.pendingProcReads?.reads ?? []
  } else return []

  const pinned = new Map<string, PendingProcRead[]>()
  for (const read of pending) {
    if (now - Date.parse(read.since) < PROC_READ_PINNED_AFTER_MS) continue
    const subject = procReadPinnedSubject(read.pid, read.startTime)
    pinned.set(subject, [...(pinned.get(subject) ?? []), read])
  }

  const actions: ProcReadPinnedAction[] = []
  const open = new Map(openIncidents.map((incident) => [incident.subject, incident.recipient]))
  for (const [subject, recipient] of open) {
    if (pinned.has(subject)) continue
    const why = `cleared: pid ${procReadPinnedPid(subject)}'s /proc read settled or the process is gone`
    actions.push({ kind: "clear", recipient, content: why, summary: why, incident: procReadPinnedIncident(subject) })
  }
  for (const [subject, reads] of pinned) {
    const [oldest] = [...reads].sort((left, right) => left.since.localeCompare(right.since))
    if (oldest === undefined) continue
    const paths = [...new Set(reads.map((read) => read.path))].sort().join(", ")
    const summary = `pid ${oldest.pid} has held a /proc read pending since ${oldest.since}: ${paths}`
    if (told.get(subject) === summary) continue
    const minutes = Math.floor((now - Date.parse(oldest.since)) / 60_000)
    const content =
      `${summary} (${minutes} min; process start ${oldest.startTime ?? "unknown: its stat read is the one pending"}). ` +
      "This process is blocking /proc reads of its own cmdline or environ; find it with `hab sysmon snapshot` and " +
      "kill or fix it. Each pinned read holds one runtime I/O thread in habmod until the process releases its lock."
    actions.push({
      kind: "raise",
      recipient: open.get(subject) ?? PROC_READ_PINNED_OWNER,
      content,
      summary,
      incident: procReadPinnedIncident(subject),
    })
  }
  return actions
}

const procReadPinnedEdgeEmitters = new WeakMap<Map<string, string>, EdgeAlertObservationEmitter>()

function procReadPinnedEdgeEmitter(told: Map<string, string>): EdgeAlertObservationEmitter {
  let emitter = procReadPinnedEdgeEmitters.get(told)
  if (emitter === undefined) {
    emitter = createEdgeAlertEmitter((line) => {
      process.stdout.write(line)
    })
    procReadPinnedEdgeEmitters.set(told, emitter)
  }
  return emitter
}

/** Emit checkPinnedProcReads's edge observations on stdout through createEdgeAlertEmitter (#31086 cutover). */
export function runProcReadPinnedTick(
  _api: TribeClientApi,
  observation: CollectedProcessObservation,
  told: Map<string, string>,
  now: number,
): void {
  const edgeEmitter = procReadPinnedEdgeEmitter(told)
  const openIncidents = [...told.keys()].map((subject) => ({ subject, recipient: PROC_READ_PINNED_OWNER }))
  for (const action of checkPinnedProcReads(observation, now, openIncidents, told)) {
    log.info?.(`proc-read-pinned ${action.kind} -> ${action.recipient}: ${action.summary}`)
    edgeEmitter.emit({
      emitter: action.incident.emitter,
      subject: action.incident.subject,
      condition: action.incident.condition,
      state: action.kind === "raise" ? "firing" : "resolved",
      owner: action.recipient,
      summary: action.summary,
    })
    if (action.kind === "raise") told.set(action.incident.subject, action.summary)
    else told.delete(action.incident.subject)
  }
}

/**
 * Format the lock holder — prefer "<session> (PID <pid>)" when both are known,
 * since the session name is what a human remembers but the PID is still the
 * useful handle for `kill`/`ps`. Fall back to one or the other, or "unknown".
 */
function formatLockHolder(lock: GitLockInfo, sessionName: string | null): string {
  const pid = lock.holder?.pid
  if (sessionName && pid !== undefined) return `${sessionName} (PID ${pid})`
  if (sessionName) return sessionName
  if (pid !== undefined) return `PID ${pid}`
  return "unknown"
}

/**
 * Evaluate metrics against thresholds and return any new alerts.
 * Mutates `state` to track sustained conditions.
 */
// Process-count baseline assumes ~10 bun/node child procs per active agent
// (accountly wrapper + stdio-adapter + tribe MCP + claude proc + transient
// bd-CLI invocations all add up) plus a fixed chief/daemon constant. Tunable
// via env vars when a new agent shape changes the baseline.

/** Dynamic process-count threshold that scales with active-agent count.
 *  When 0 active agents, falls back to the static `processCountWarning`
 *  so the daemon still alerts in standalone deployments. When the dynamic
 *  number exceeds the static floor, the dynamic one wins — alarms shouldn't
 *  fire just because a healthy 4-agent baseline is over the old 50 bar. */
export function dynamicProcessThreshold(
  staticThreshold: number,
  activeAgentCount: number,
  dynamicProcess: { readonly perAgent: number; readonly chiefConst: number; readonly safetyMargin: number },
): number {
  if (activeAgentCount <= 0) return staticThreshold
  const dynamic = Math.ceil(
    dynamicProcess.chiefConst + dynamicProcess.perAgent * activeAgentCount * dynamicProcess.safetyMargin,
  )
  return Math.max(staticThreshold, dynamic)
}

function scalarFactIdentity(observation: HealthMetrics["scalarObservation"]): string | undefined {
  return observation.kind === "canonical-available"
    ? `${observation.source.epoch}\0${observation.source.sequence}`
    : undefined
}

/** One judged canonical observation in the CPU window (30382). `at` is the fact's own `observedAt`. */
export interface CpuWindowSample {
  readonly at: number
  /** The validated kernel boot id the fact carried (`values.oomKill`), or undefined while the boot is unproved (30427). */
  readonly boot: string | undefined
  readonly critical: boolean
  /**
   * True on the first sample of a new sampler epoch whose credit was carried from the previous one (30427): the
   * interval ending here is a sampler replacement, excluded from every reduction for as long as the sample is kept.
   */
  readonly crossing: boolean
  readonly epoch: string
  readonly sequence: number
  readonly warning: boolean
}

export interface CpuWindowMeasure {
  /** Observation time inside the window whose bracketing observations were BOTH critical-qualifying. */
  readonly criticalMs: number
  /** The same for warning-qualifying (critical implies warning). */
  readonly warningMs: number
  /** Observation time inside the window that consecutive observations cover without a gap. */
  readonly coveredMs: number
  /** Intervals inside the window longer than the gap bound (`HealthThresholds.cpuGapMs`): disclosed, never credited. */
  readonly gaps: number
  readonly gapMs: number
  /** Sampler replacements inside the window whose credit was carried (30427): disclosed, their interval excluded. */
  readonly crossings: number
  readonly crossingMs: number
  /** Distinct observations inside the window, the current one included. */
  readonly observations: number
}

/** What advanced the scalar blindness counter (30382): the whole fact was unreadable, or only `runnable` was missing. */
export type ScalarBlindCause =
  | { readonly kind: "scalar-fact"; readonly reason: string; readonly detail?: string }
  | { readonly kind: "runnable"; readonly reason: string; readonly detail?: string }

/**
 * THE CANONICAL CPU RULE, in one paragraph (30382). Each observation is identified by its own `observedAt` and its
 * source `epoch`/`sequence`; a repeated pair never reaches here (the fact-identity gate in `evaluateAlerts` declines
 * to re-judge it) and so contributes no new time, while a rewound sequence or a rewound clock is a source reset and
 * starts the window over. An epoch change is a sampler replacement (30427): the window is carried across it only
 * when both sides prove the same kernel boot (`CpuWindowSample.boot`), the clock did not rewind and the crossing is
 * inside `gapBoundMs`; that crossing interval is then excluded from every reduction, and any other replacement
 * resets. The window is `windowMs` of ACTUAL observation time ending at the current
 * observation, never a count of polls. Qualifying time is the sum of the intervals between consecutive observations
 * whose BOTH ends qualify, clipped to the window's trailing boundary; an interval longer than `gapBoundMs` (one and a half
 * polls of the effective cadence, `HealthThresholds.cpuGapMs`, derived from HEALTH_POLL_INTERVAL) is an
 * undisclosed sampling gap that earns no credit and is reported instead of shortening the window; a stale or
 * unavailable fact never arrives here at all (the caller resets the window). The current observation must itself
 * qualify before anything fires; severity precedence (critical supersedes warning) and the cooldown are the caller's
 * and unchanged. Retained-series replays must apply exactly this accounting.
 */
export function recordCpuWindowSample(
  window: CpuWindowSample[],
  sample: CpuWindowSample,
  windowMs: number,
  gapBoundMs: number,
): CpuWindowMeasure {
  const last = window[window.length - 1]
  let crossing = false
  if (last !== undefined) {
    if (last.epoch === sample.epoch) {
      // Unchanged (30382): a rewound sequence or a rewound clock is a source reset; a long same-epoch interval stays
      // a disclosed, uncredited gap in `measureCpuWindow` and never resets earlier history.
      if (sample.sequence < last.sequence || sample.at < last.at) window.length = 0
    } else {
      // A sampler replacement (30427). Credit is carried only when BOTH sides carry a validated boot id, the ids
      // match, the clock did not rewind and the crossing is inside the cadence-derived gap bound. A changed boot
      // resets even at a 1 s gap; an unproved boot on either side keeps the 30382 reset; sequence numbers are never
      // compared across epochs (the new sampler restarts at 1).
      const carried =
        last.boot !== undefined &&
        sample.boot !== undefined &&
        last.boot === sample.boot &&
        sample.at >= last.at &&
        sample.at - last.at <= gapBoundMs
      if (carried) crossing = true
      else window.length = 0
    }
  }
  window.push(crossing ? { ...sample, crossing: true } : sample)
  // Anything older than this cannot even be the left endpoint of an in-window interval without bracketing a gap.
  const oldest = sample.at - windowMs - gapBoundMs
  let first = window[0]
  while (first !== undefined && first.at < oldest) {
    window.shift()
    first = window[0]
  }
  return measureCpuWindow(window, sample.at, windowMs, gapBoundMs)
}

export function measureCpuWindow(
  window: readonly CpuWindowSample[],
  now: number,
  windowMs: number,
  gapBoundMs: number,
): CpuWindowMeasure {
  const start = now - windowMs
  let criticalMs = 0
  let warningMs = 0
  let coveredMs = 0
  let gaps = 0
  let gapMs = 0
  let crossings = 0
  let crossingMs = 0
  let observations = 0
  let previous: CpuWindowSample | undefined
  for (const current of window) {
    const before = previous
    previous = current
    if (current.at <= start) continue
    observations += 1
    if (before === undefined) continue
    const span = current.at - Math.max(before.at, start)
    // A carried sampler replacement (30427): a real observation that credits no time, tested strictly before the gap
    // test so the gap disclosure can never shadow the exclusion.
    if (current.crossing) {
      crossings += 1
      crossingMs += span
      continue
    }
    if (current.at - before.at > gapBoundMs) {
      gaps += 1
      gapMs += span
      continue
    }
    coveredMs += span
    if (before.critical && current.critical) criticalMs += span
    if (before.warning && current.warning) warningMs += span
  }
  return { coveredMs, criticalMs, crossingMs, crossings, gapMs, gaps, observations, warningMs }
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`
}

function describeCpuWindow(measured: CpuWindowMeasure): string {
  const parts = [`${measured.observations} observations covering ${seconds(measured.coveredMs)}`]
  if (measured.gaps > 0) {
    parts.push(`${measured.gaps} sampling gap(s) totalling ${seconds(measured.gapMs)} not credited`)
  }
  if (measured.crossings > 0) {
    parts.push(`${measured.crossings} sampler replacement(s) totalling ${seconds(measured.crossingMs)} excluded`)
  }
  return parts.join("; ")
}

function describeDiskCapacity(capacity: CanonicalDiskCapacity): { detail: string; usagePercent: number } {
  const byteUsage = Math.round((capacity.usedBytes / capacity.totalBytes) * 100)
  const inodes = capacity.inodes
  const inodeUsage =
    inodes?.kind === "supported" ? Math.round((inodes.value.used / inodes.value.total) * 100) : undefined
  const inodeDetail =
    inodes?.kind === "supported"
      ? `${inodeUsage}% inodes (${inodes.value.used}/${inodes.value.total})`
      : `inodes unavailable (${inodes?.reason ?? "not-reported"})`
  const detail =
    `${capacity.path}: ${inodeDetail}; ${byteUsage}% bytes ` +
    `(${capacity.usedBytes}/${capacity.totalBytes}, ${capacity.availableBytes} available)` +
    (capacity.path === "/" ? "" : "; root filesystem not covered")
  return { detail, usagePercent: Math.max(byteUsage, inodeUsage ?? Number.NEGATIVE_INFINITY) }
}

export function evaluateAlerts(
  metrics: HealthMetrics,
  thresholds: HealthThresholds,
  state: AlertState,
  activeAgentCount = 0,
): HealthAlert[] {
  const alerts: HealthAlert[] = []
  const scalarFact = scalarFactIdentity(metrics.scalarObservation)
  const evaluateScalarMetrics = scalarFact === undefined || scalarFact !== state.lastScalarFact
  if (scalarFact !== undefined && evaluateScalarMetrics) state.lastScalarFact = scalarFact

  // SEEING IS NOT A THRESHOLD EVALUATION, and this clearing edge must not sit
  // behind the dedupe gate above.
  //
  // `evaluateScalarMetrics` exists so the evaluator does not re-judge numbers
  // it has already judged. That is right for thresholds and WRONG for
  // blindness, because blindness is not a fact about the numbers — it is a
  // fact about whether this process can read them at all.
  //
  // The failure it caused, found by `@ci` returning head 6dee0742 unadmitted:
  // while blind the observation carries NO identity, so `state.lastScalarFact`
  // is never overwritten and still holds the last PRE-OUTAGE epoch+sequence. A
  // journal RETRY that re-emits that same fact — an ordinary re-read, not an
  // exotic input — then reads as "same fact, skip". The clearing inside the
  // disk branches never runs, `scalarBlindSamples` stays at 2 and `disk:blind`
  // stays in `firedAlerts`, so the NEXT real outage counts back up and is
  // swallowed by its own dedupe entry. That is the swallowed-alert failure this
  // whole change exists to end, reintroduced one gate away from the fix.
  //
  // The predicate is the same one the disk branch uses, and deliberately so:
  // blind means NO scalar facts at all, which is narrower than "no disk number
  // in this sample" — a platform that honestly reports disk as unsupported is
  // seeing, not blind.
  //
  // The two clears inside the disk branches below are left in place rather than
  // deleted. They are now redundant for every case this one covers, and keeping
  // them makes this change strictly additive: no sample that cleared before can
  // stop clearing because of it.
  //
  // SEEING ALSO NEEDS `runnable` ON A CANONICAL FACT (30382). A readable fact
  // without it still evaluates disk and memory but cannot judge the CPU rule,
  // and that partial state is blindness to disclose, not a reading that
  // clears it. A standalone-os observation has no runnable by platform and is
  // still seeing: a platform limit is not an outage.
  const scalarSeeing =
    metrics.scalarObservation.kind === "standalone-os" ||
    (metrics.scalarObservation.kind === "canonical-available" && metrics.cpu.runnableTasks !== undefined)
  if (scalarSeeing) {
    state.scalarBlindSamples = 0
    state.firedAlerts.delete("disk:blind")
    delete state.scalarBlindCause
  }
  const cores = metrics.cpu.coreCount
  const load = metrics.cpu.loadAvg1m
  const runnable = metrics.cpu.runnableTasks

  // --- CPU ---
  // TWO SOURCES, TWO RULES (30382). A standalone-os sampler reads loadavg and
  // has no runnable count, so it keeps the load-only consecutive-sample rule
  // exactly as it was: applying the AND there would silence CPU on every host
  // outside hab. A canonical host:scalars fact carries `runnable`, and there
  // the rule is MEASURED OBSERVATION TIME — see `recordCpuWindowSample`. A
  // canonical observation without `runnable` cannot be judged: it resets the
  // window (no inferred credit across it) and is disclosed further down as
  // partial blindness rather than silently taking the load-only rule.
  if (
    evaluateScalarMetrics &&
    metrics.scalarObservation.kind === "standalone-os" &&
    cores !== undefined &&
    load !== undefined
  ) {
    const cpuCriticalThreshold = cores * thresholds.cpuCriticalMultiplier
    const cpuWarningThreshold = cores * thresholds.cpuWarningMultiplier
    const cpuCriticalCoolingDown =
      metrics.timestamp - (state.firedAt.get("cpu:critical") ?? Number.NEGATIVE_INFINITY) < CPU_ALERT_COOLDOWN_MS
    const cpuWarningCoolingDown =
      metrics.timestamp - (state.firedAt.get("cpu:warning") ?? Number.NEGATIVE_INFINITY) < CPU_ALERT_COOLDOWN_MS

    if (load > cpuCriticalThreshold) {
      state.cpuAboveCritical++
      state.cpuAboveWarning++
    } else if (load > cpuWarningThreshold) {
      state.cpuAboveCritical = 0
      state.cpuAboveWarning++
    } else {
      state.cpuAboveCritical = 0
      state.cpuAboveWarning = 0
      state.firedAlerts.delete("cpu:critical")
      state.firedAlerts.delete("cpu:warning")
    }

    if (
      state.cpuAboveCritical >= thresholds.sustainedSamples &&
      !state.firedAlerts.has("cpu:critical") &&
      !cpuCriticalCoolingDown
    ) {
      state.firedAlerts.add("cpu:critical")
      state.firedAlerts.delete("cpu:warning") // Supersedes warning
      state.firedAt.set("cpu:critical", metrics.timestamp)
      state.firedAt.set("cpu:warning", metrics.timestamp)
      alerts.push({
        type: "cpu",
        severity: "critical",
        message: `CPU critical: load ${load} exceeds ${cpuCriticalThreshold.toFixed(1)} (${cores} cores x ${thresholds.cpuCriticalMultiplier}) for ${thresholds.sustainedSamples * 10}s${cpuPressureClause(metrics.cpu)}`,
        metrics: { cpu: metrics.cpu },
        topOffenders: metrics.cpu.topProcesses.slice(0, 5),
      })
    } else if (
      state.cpuAboveWarning >= thresholds.sustainedSamples &&
      !state.firedAlerts.has("cpu:warning") &&
      !state.firedAlerts.has("cpu:critical") &&
      !cpuWarningCoolingDown
    ) {
      state.firedAlerts.add("cpu:warning")
      state.firedAt.set("cpu:warning", metrics.timestamp)
      alerts.push({
        type: "cpu",
        severity: "warning",
        message: `CPU warning: load ${load} exceeds ${cpuWarningThreshold.toFixed(1)} (${cores} cores x ${thresholds.cpuWarningMultiplier}) for ${thresholds.sustainedSamples * 10}s${cpuPressureClause(metrics.cpu)}`,
        metrics: { cpu: metrics.cpu },
        topOffenders: metrics.cpu.topProcesses.slice(0, 5),
      })
    }
  } else if (
    evaluateScalarMetrics &&
    metrics.scalarObservation.kind === "canonical-available" &&
    cores !== undefined &&
    load !== undefined &&
    runnable !== undefined
  ) {
    const cpuCriticalThreshold = cores * thresholds.cpuCriticalMultiplier
    const cpuWarningThreshold = cores * thresholds.cpuWarningMultiplier
    const cpuCriticalCoolingDown =
      metrics.timestamp - (state.firedAt.get("cpu:critical") ?? Number.NEGATIVE_INFINITY) < CPU_ALERT_COOLDOWN_MS
    const cpuWarningCoolingDown =
      metrics.timestamp - (state.firedAt.get("cpu:warning") ?? Number.NEGATIVE_INFINITY) < CPU_ALERT_COOLDOWN_MS
    // Qualifying = load above the line AND more runnable tasks than cores. A load average outlives the queue by
    // minutes (measured 2026-10-19: 327 s on the warning line against a 50 s runnable run), so load alone is churn.
    const saturated = runnable > cores
    const sample: CpuWindowSample = {
      at: metrics.timestamp,
      boot: metrics.scalarObservation.boot.kind === "proved" ? metrics.scalarObservation.boot.id : undefined,
      critical: saturated && load > cpuCriticalThreshold,
      crossing: false,
      epoch: metrics.scalarObservation.source.epoch,
      sequence: metrics.scalarObservation.source.sequence,
      warning: saturated && load > cpuWarningThreshold,
    }
    const measured = recordCpuWindowSample(state.cpuWindow, sample, thresholds.cpuWindowMs, thresholds.cpuGapMs)
    const where = `with ${runnable} runnable tasks over ${cores} cores`
    const window = `of the last ${seconds(thresholds.cpuWindowMs)} observed (${describeCpuWindow(measured)})`

    // Below the warning line on either leg clears both dedupe entries, as the load-only rule does below its
    // warning line; inside the warning band `cpu:critical` stays fired, also as before.
    if (!sample.warning) {
      state.firedAlerts.delete("cpu:critical")
      state.firedAlerts.delete("cpu:warning")
    }

    // THE CURRENT OBSERVATION MUST ITSELF QUALIFY: retained history alone never pages.
    if (
      sample.critical &&
      measured.criticalMs >= thresholds.cpuQualifyingMs &&
      !state.firedAlerts.has("cpu:critical") &&
      !cpuCriticalCoolingDown
    ) {
      state.firedAlerts.add("cpu:critical")
      state.firedAlerts.delete("cpu:warning") // Supersedes warning
      state.firedAt.set("cpu:critical", metrics.timestamp)
      state.firedAt.set("cpu:warning", metrics.timestamp)
      alerts.push({
        type: "cpu",
        severity: "critical",
        message:
          `CPU critical: load ${load} exceeds ${cpuCriticalThreshold.toFixed(1)} (${cores} cores x ${thresholds.cpuCriticalMultiplier}) ` +
          `${where} for ${seconds(measured.criticalMs)} ${window}${cpuPressureClause(metrics.cpu)}`,
        metrics: { cpu: metrics.cpu },
        topOffenders: metrics.cpu.topProcesses.slice(0, 5),
      })
    } else if (
      sample.warning &&
      measured.warningMs >= thresholds.cpuQualifyingMs &&
      !state.firedAlerts.has("cpu:warning") &&
      !state.firedAlerts.has("cpu:critical") &&
      !cpuWarningCoolingDown
    ) {
      state.firedAlerts.add("cpu:warning")
      state.firedAt.set("cpu:warning", metrics.timestamp)
      alerts.push({
        type: "cpu",
        severity: "warning",
        message:
          `CPU warning: load ${load} exceeds ${cpuWarningThreshold.toFixed(1)} (${cores} cores x ${thresholds.cpuWarningMultiplier}) ` +
          `${where} for ${seconds(measured.warningMs)} ${window}${cpuPressureClause(metrics.cpu)}`,
        metrics: { cpu: metrics.cpu },
        topOffenders: metrics.cpu.topProcesses.slice(0, 5),
      })
    }
  } else if (evaluateScalarMetrics) {
    // An unavailable scalar fact, or a canonical one without `runnable`, breaks the sequence without inventing
    // healthy values: no credit is inferred across it, so the window starts over on the next judged observation.
    state.cpuWindow.length = 0
    state.cpuAboveCritical = 0
    state.cpuAboveWarning = 0
    state.firedAlerts.delete("cpu:critical")
    state.firedAlerts.delete("cpu:warning")
  }

  // --- Memory ---
  const memory = metrics.memory
  if (evaluateScalarMetrics && memory !== undefined) {
    const memPressure = memory.pressurePercent

    if (memPressure > thresholds.memCriticalPercent) {
      state.memAboveCritical++
      state.memAboveWarning++
    } else if (memPressure > thresholds.memWarningPercent) {
      state.memAboveCritical = 0
      state.memAboveWarning++
    } else {
      state.memAboveCritical = 0
      state.memAboveWarning = 0
      state.firedAlerts.delete("memory:critical")
      state.firedAlerts.delete("memory:warning")
    }

    if (state.memAboveCritical >= 1 && !state.firedAlerts.has("memory:critical")) {
      state.firedAlerts.add("memory:critical")
      state.firedAlerts.delete("memory:warning")
      alerts.push({
        type: "memory",
        severity: "critical",
        message: `Memory critical: ${memPressure}% used (${memory.usedMB}MB / ${memory.totalMB}MB)${memory.swapUsedMB === undefined ? "" : `, swap: ${memory.swapUsedMB}MB`}`,
        metrics: { memory },
        topOffenders: metrics.cpu.topProcesses.slice(0, 5),
      })
    } else if (
      state.memAboveWarning >= 1 &&
      !state.firedAlerts.has("memory:warning") &&
      !state.firedAlerts.has("memory:critical")
    ) {
      state.firedAlerts.add("memory:warning")
      alerts.push({
        type: "memory",
        severity: "warning",
        message: `Memory warning: ${memPressure}% used (${memory.usedMB}MB / ${memory.totalMB}MB)`,
        metrics: { memory },
        topOffenders: metrics.cpu.topProcesses.slice(0, 5),
      })
    }
  } else if (evaluateScalarMetrics) {
    state.memAboveCritical = 0
    state.memAboveWarning = 0
    state.firedAlerts.delete("memory:critical")
    state.firedAlerts.delete("memory:warning")
  }

  // --- Process count ---
  // Threshold scales with active agents — 4 agents × ~10 procs each + chief
  // overhead easily exceeds a static 50 bar in normal operation. The
  // dynamicProcessThreshold helper falls back to the static value when no
  // agents are connected (standalone deployments), so the bar never goes
  // BELOW the configured static threshold.
  const processThreshold = dynamicProcessThreshold(thresholds.processCountWarning, activeAgentCount, {
    perAgent: thresholds.processPerAgent,
    chiefConst: thresholds.processChiefConst,
    safetyMargin: thresholds.processSafetyMargin,
  })
  if (metrics.bunProcesses !== undefined && metrics.bunProcesses > processThreshold) {
    if (!state.firedAlerts.has("process-count:warning")) {
      state.firedAlerts.add("process-count:warning")
      const thresholdDetail =
        activeAgentCount > 0
          ? `${processThreshold} dynamic for ${activeAgentCount} agents (static floor: ${thresholds.processCountWarning})`
          : `${processThreshold}`
      alerts.push({
        type: "process-count",
        severity: "warning",
        message: `Process count warning: ${metrics.bunProcesses} bun/node processes (threshold: ${thresholdDetail})`,
        metrics: { bunProcesses: metrics.bunProcesses },
        topOffenders: metrics.cpu.topProcesses.slice(0, 5),
      })
    }
  } else if (metrics.bunProcesses !== undefined) {
    state.firedAlerts.delete("process-count:warning")
  }

  // --- Disk ---
  //
  // TWO INDEPENDENT JUDGEMENTS, and coupling them is how the second one dies.
  // A capacity number answers "is this filesystem full"; the scalar
  // observation answers "can this daemon see the canonical lane at all". They
  // used to share a branch, because the only source of a number WAS that lane,
  // so a number implied sight. `readDiskCapacityDirect` broke that implication
  // on purpose: the direct filesystem read hands us a number while the lane is
  // still dead. Under the old shape that number cleared `disk:blind` and the
  // fallback would have silently DELETED the only announcement that the
  // canonical lane produces nothing — trading a threshold that cannot fire for
  // a blindness alert that cannot fire (@i/4-supervision/24233, caught by the
  // end-to-end arm of `health-monitor-disk-blind.test.ts`).
  if (evaluateScalarMetrics && metrics.disk) {
    const disk = describeDiskCapacity(metrics.disk)
    if (disk.usagePercent > thresholds.diskCriticalPercent) {
      if (!state.firedAlerts.has("disk:critical")) {
        state.firedAlerts.add("disk:critical")
        state.firedAlerts.delete("disk:warning") // Supersedes warning
        alerts.push({
          type: "disk",
          severity: "critical",
          message: `Disk critical: ${disk.detail}`,
          metrics: { disk: metrics.disk },
          topOffenders: [],
        })
      }
    } else if (disk.usagePercent > thresholds.diskWarningPercent) {
      if (!state.firedAlerts.has("disk:warning") && !state.firedAlerts.has("disk:critical")) {
        state.firedAlerts.add("disk:warning")
        alerts.push({
          type: "disk",
          severity: "warning",
          message: `Disk warning: ${disk.detail}`,
          metrics: { disk: metrics.disk },
          topOffenders: [],
        })
      }
    } else {
      state.firedAlerts.delete("disk:critical")
      state.firedAlerts.delete("disk:warning")
    }
  } else if (evaluateScalarMetrics) {
    // NO DISK METRIC AT ALL — neither the canonical lane nor the direct read
    // produced one. This branch used to clear the disk alerts and say
    // nothing, which is why a host at 86% looked identical to a host at rest:
    // the monitor was not deciding against a warning, it had nothing to decide
    // with, and absence of measurement was indistinguishable from absence of
    // pressure. Announce the blindness on the same path the disk alert itself
    // would use — a log line is how this stayed invisible.
    //
    // Two consecutive samples, matching the disk-I/O rule above: sustained
    // blindness holds ONE open condition, while a single failed read does not
    // page. The count also makes this fire from BOOT — a daemon that has never
    // seen a scalar takes this branch on every sample — rather than only on a
    // working-to-blind transition, which is the shape the live failure had.
    state.firedAlerts.delete("disk:critical")
    state.firedAlerts.delete("disk:warning")
  }

  // --- Scalar-lane blindness ---
  //
  // Judged from the OBSERVATION alone, never from whether a disk number
  // reached us: see the note on the disk block above for why a number no
  // longer implies sight. This runs on every sample the disk block runs on,
  // including the ones where a direct reading produced a threshold alert in
  // the same pass — "this filesystem is filling up" and "this daemon cannot
  // see the canonical lane" are both true then, and both are worth saying.
  if (evaluateScalarMetrics) {
    // BLIND MEANS NO SCALAR FACTS AT ALL, which is narrower than "no disk
    // number here". An observation that declares disk unavailable — the
    // standalone-os kind names `disk.bytes` and `disk.inodes` outright — is not
    // blind, it is honestly reporting a platform limit, and crying blind at it
    // is the noise that gets an alert muted. Muted is how the real one stayed
    // invisible, so the narrow rule is the useful one. Three existing delivery
    // tests caught the broad version; they were right and are untouched.
    if (scalarSeeing) {
      // A NON-BLIND OBSERVATION IS THE CLEARING EDGE, and it has to clear the
      // DEDUPE ENTRY as well as the counter. Resetting only the counter latches
      // the condition: `disk:blind` stays in firedAlerts, so the next real
      // outage counts back up to two and is then swallowed by its own dedupe —
      // the swallowed-alert failure this whole change exists to end,
      // reintroduced one branch away from the fix. Every non-blind
      // observation clears it here, whether or not it carried a disk number:
      // a canonical reading, and the standalone-os kind that carries scalar
      // facts and no disk number both take this path.
      state.scalarBlindSamples = 0
      state.firedAlerts.delete("disk:blind")
    } else {
      // ONE COUNTER, because it is one question — can this process evaluate the
      // full scalar rule set — and the cause recorded beside it is the firing
      // sample's own: the whole fact unreadable, or (30382) a readable fact
      // whose `runnable` the producer omitted or declined, which leaves disk and
      // memory judged and only the CPU rule blind.
      state.scalarBlindSamples++
      state.scalarBlindCause =
        metrics.scalarObservation.kind === "canonical-unavailable"
          ? {
              kind: "scalar-fact",
              reason: metrics.scalarObservation.reason,
              ...(metrics.scalarObservation.detail === undefined ? {} : { detail: metrics.scalarObservation.detail }),
            }
          : {
              kind: "runnable",
              reason: metrics.cpu.runnableUnavailable?.reason ?? "not-reported",
              ...(metrics.cpu.runnableUnavailable?.detail === undefined
                ? {}
                : { detail: metrics.cpu.runnableUnavailable.detail }),
            }
      if (
        state.scalarBlindSamples >= 2 &&
        !state.firedAlerts.has("disk:blind") &&
        metrics.scalarObservation.kind !== "canonical-unavailable"
      ) {
        // PARTIAL: say exactly which rule is blind and which are not, so the
        // reader is never sent to repair a disk or memory lane that is working.
        state.firedAlerts.add("disk:blind")
        const cause = state.scalarBlindCause
        alerts.push({
          type: "disk",
          severity: "warning",
          message:
            "Host scalar monitoring is PARTIALLY BLIND: the host scalar fact is readable but `runnable` is " +
            `unavailable (reason \`${cause.reason}\`${cause.detail === undefined ? "" : `: ${cause.detail}`}) for ` +
            `${String(state.scalarBlindSamples)} consecutive samples, so the canonical CPU rule (load above the ` +
            "line AND more runnable tasks than cores) cannot fire for this ONE reason. Disk and memory ARE still " +
            "being evaluated, and the load-only CPU rule does not apply to a canonical observation (30382). " +
            "Check `values.runnable` in `hab sysmon snapshot --kind scalars`; a Linux producer reads it from " +
            "/proc/stat `procs_running`, and `unsupported-on-platform` means this host cannot supply it.",
          metrics: {},
          topOffenders: [],
        })
      } else if (
        state.scalarBlindSamples >= 2 &&
        !state.firedAlerts.has("disk:blind") &&
        metrics.scalarObservation.kind === "canonical-unavailable"
      ) {
        state.firedAlerts.add("disk:blind")
        // THE REASON NAMES A DIFFERENT STAGE FOR EACH VALUE, and reporting the
        // wrong one sends the reader to the wrong repair — worse than saying
        // nothing, because it is actionable and false. `scalar-fact-unavailable`
        // is zero facts in the journal, so no producer has ever written and one
        // is MISSING. `scalar-fact-stale` is facts that exist with the newest
        // past its max age, so a producer wrote and then STOPPED and one is
        // DOWN. Anything else arrived through a path not enumerated here and
        // must not be described as either. The reason reported is the one from
        // the sample that fired; consecutive blind samples may carry different
        // reasons, and the condition is blindness, not any single reason.
        const { detail, reason } = metrics.scalarObservation
        // HAND THE READER THE EXPERIMENT, NOT A CAUSE. `scalar-fact-unavailable`
        // means THE READER FOUND NOTHING, which covers a missing producer AND a
        // reader that cannot resolve the journal — and naming one confidently
        // is what cost a day on 2026-09-07, when the producer was healthy the
        // whole time and 22 host:scalars sat in the journal unread. A
        // diagnostic that cannot distinguish stages must give the reader the
        // test that does; that survives a fourth cause nobody has thought of.
        const remediation =
          reason === "hab-environment-contradictory"
            ? // THE SOURCE ALREADY MEASURED WHICH VARIABLE IS MISSING, so say
              // it. `detail` carries `processSource.reason` verbatim — "hab
              // session markers are set (…) but HAB_SESSION_DIR is not" — and
              // regenerating generic advice from the reason CODE discarded a
              // stage this diagnostic had already established.
              //
              // That discard cost a real investigation on 2026-09-07: a seat
              // ran exactly the comparison the generic wording named, saw all
              // three markers present and correct, read the environment as
              // HEALTHY, and published a root cause it had to retract — while
              // the one name that ends the question, HAB_SESSION_DIR, sat
              // computed one layer down. A diagnostic must not DISCARD a stage
              // it already measured (@cto 6e05294a). The closing clause exists
              // because the misread was specifically "the markers are all
              // there, so the environment is fine".
              (detail ?? "this daemon is under hab and cannot locate its journal.") +
              " The cause is in THIS process's environment, not in the producer. " +
              "Read them with `tr '\\0' '\\n' < /proc/<daemon-pid>/environ | grep ^HAB_` — " +
              "the MISSING name is the repair; the markers that are present are not the answer."
            : reason === "scalar-fact-stale"
              ? "reason `scalar-fact-stale` means facts EXIST and the newest is past its max age, so a " +
                "sampler wrote and then stopped — look for a producer that DIED, not one never declared."
              : "reason `" +
                reason +
                "` means THE READER FOUND NOTHING, which does NOT by itself say whether the producer " +
                "is missing or the reader cannot resolve the journal. RUN THIS to tell them apart: " +
                "`hab sysmon snapshot --session-dir <habitat>/run/sessions/habmod --kind scalars`. " +
                "Facts available there while `--state-root` reports unavailable means the READER path " +
                "is at fault — check its resolution, not the sampler. Nothing there either means the " +
                "producer really is absent."
        alerts.push({
          type: "disk",
          severity: "warning",
          message:
            "Host scalar monitoring is BLIND: no scalar facts for " +
            `${String(state.scalarBlindSamples)} consecutive samples, so NO scalar-backed threshold ` +
            "can fire — disk, memory and cpu are all silent for this ONE reason, not three. " +
            "(fd-count is NOT among them: it reads /proc/sys/fs directly and is unaffected.) " +
            `Check \`hab sysmon snapshot --kind scalars\`; ${remediation}`,
          metrics: {},
          topOffenders: [],
        })
      }
    }
  }

  // --- Attribution blindness ---
  // A census that fails to attribute for sustained samples is BLIND. The run
  // advances or clears in ONE place — `recordAttributionBlindness` — and the
  // alert fires once that run reaches the threshold, so 30 hours of failure
  // cannot pass silently again (@i/1-instruments/24962).
  const attributionBlindRun = recordAttributionBlindness(state, metrics.processObservation)
  if (
    metrics.processObservation.kind === "canonical-unavailable" &&
    attributionBlindRun >= thresholds.sustainedSamples &&
    !state.firedAlerts.has("attribution:blind")
  ) {
    state.firedAlerts.add("attribution:blind")
    alerts.push({
      type: "attribution",
      severity: "warning",
      message:
        `Process census attribution is BLIND: process census has failed for ${String(attributionBlindRun)} consecutive samples (${metrics.processObservation.reason}). ` +
        `Run \`hab sysmon snapshot --state-root ${metrics.processObservation.diagnostic.location}\` to attribute by hand; ` +
        `queried ${metrics.processObservation.diagnostic.query}; excluded ${metrics.processObservation.diagnostic.excluded.join(",")}`,
      metrics: {},
      topOffenders: [],
    })
  }

  // --- File descriptors ---
  if (metrics.fdCount) {
    const usagePercent = (metrics.fdCount.total / metrics.fdCount.limit) * 100
    if (usagePercent > thresholds.fdWarningPercent) {
      if (!state.firedAlerts.has("fd-count:warning")) {
        state.firedAlerts.add("fd-count:warning")
        alerts.push({
          type: "fd-count",
          severity: "warning",
          message:
            `FD count warning: ${metrics.fdCount.total} open fds ` +
            `(${Math.round(usagePercent)}% of ${metrics.fdCount.limit} limit, basis ${metrics.fdCount.basis})`,
          metrics: {},
          topOffenders: [],
        })
      }
    } else {
      state.firedAlerts.delete("fd-count:warning")
    }
  }

  return alerts
}

// ---------------------------------------------------------------------------
// Process reaper — auto-kill stuck bun/node processes
// ---------------------------------------------------------------------------

/**
 * Parse `ps` etime field to minutes.
 * Formats: "MM:SS", "HH:MM:SS", "D-HH:MM:SS", or just seconds.
 */
export function parseEtime(etime: string): number {
  const trimmed = etime.trim()
  if (!trimmed) return 0

  // Format: D-HH:MM:SS
  const dayMatch = trimmed.match(/^(\d+)-(\d+):(\d+):(\d+)$/)
  if (dayMatch) {
    const days = parseInt(dayMatch[1] ?? "0", 10)
    const hours = parseInt(dayMatch[2] ?? "0", 10)
    const mins = parseInt(dayMatch[3] ?? "0", 10)
    return days * 24 * 60 + hours * 60 + mins
  }

  // Format: HH:MM:SS
  const hmsMatch = trimmed.match(/^(\d+):(\d+):(\d+)$/)
  if (hmsMatch) {
    const hours = parseInt(hmsMatch[1] ?? "0", 10)
    const mins = parseInt(hmsMatch[2] ?? "0", 10)
    return hours * 60 + mins
  }

  // Format: MM:SS
  const msMatch = trimmed.match(/^(\d+):(\d+)$/)
  if (msMatch) {
    return parseInt(msMatch[1] ?? "0", 10)
  }

  return 0
}

/**
 * Check for stuck bun/node processes and manage the reaper lifecycle:
 * 1. Detect suspects (>cpuThreshold% CPU, >ageMinutes old, bun/node)
 * 2. Track for 3 consecutive samples before asking
 * 3. Ask sessions to claim ownership (broadcast query)
 * 4. Kill unclaimed after graceSamples more samples
 */
export async function checkReaper(
  topProcesses: Array<{ pid: number; cpu: number; command: string }>,
  pidToParent: Map<number, number>,
  sessions: Array<{ name: string; pid: number; role: string }>,
  thresholds: HealthThresholds,
  state: AlertState,
  api: TribeClientApi,
  // gap 1: a PID an operator marked exempt (a live #undead repro) is never reaped.
  // Injected for tests; production reads the on-disk exempt markers.
  isExempt: (pid: number) => boolean = isReaperExempt,
): Promise<void> {
  if (!thresholds.reaperEnabled) return

  const now = Date.now()
  const seenPids = new Set<number>()

  // Find high-CPU bun/node processes
  const highCpuProcs = topProcesses.filter(
    (p) => p.cpu > thresholds.reaperCpuThreshold && /\b(bun|node)\b/.test(p.command),
  )

  for (const proc of highCpuProcs) {
    seenPids.add(proc.pid)

    // Skip processes owned by active sessions
    const owner = attributeToSession(proc.pid, pidToParent, sessions)
    if (owner) continue

    // gap 1: never even track an operator-exempted PID as a reaper suspect.
    if (isExempt(proc.pid)) continue

    // Check process age via ps -p <pid> -o etime=
    let etime = ""
    let ageMinutes = 0
    try {
      const etimeProc = Bun.spawn(["ps", "-p", String(proc.pid), "-o", "etime="], {
        stdout: "pipe",
        stderr: "ignore",
      })
      etime = (await new Response(etimeProc.stdout).text()).trim()
      ageMinutes = parseEtime(etime)
    } catch {
      continue // Can't determine age — skip
    }

    if (ageMinutes < thresholds.reaperAgeMinutes) continue

    // Track or update suspect
    const existing = state.reaperSuspects.get(proc.pid)
    if (existing) {
      existing.samples++
      existing.cpu = proc.cpu
      existing.etime = etime
    } else {
      state.reaperSuspects.set(proc.pid, {
        firstSeen: now,
        samples: 1,
        asked: false,
        command: proc.command.slice(0, 80),
        cpu: proc.cpu,
        etime,
      })
    }
  }

  // Prune suspects no longer in the high-CPU list
  for (const [pid] of state.reaperSuspects) {
    if (!seenPids.has(pid)) {
      state.reaperSuspects.delete(pid)
    }
  }

  // Process suspects through the lifecycle
  for (const [pid, suspect] of state.reaperSuspects) {
    // gap 1: an exemption can land AFTER a PID was tracked — honor it at the
    // decision point too, so an exempt repro is never asked about or escalated.
    if (isExempt(pid)) {
      log.info?.(`reaper: PID ${pid} is reaper-exempt — skipping (live repro / under investigation)`)
      state.reaperSuspects.delete(pid)
      continue
    }

    // After 3 samples: ask sessions to claim
    if (suspect.samples >= 3 && !suspect.asked) {
      suspect.asked = true
      const consequence = "Reply to claim it; unclaimed processes are escalated to the operator."
      const msg = `health:reaper: PID ${pid} (${suspect.command}) at ${suspect.cpu}% CPU for ${suspect.etime}. Is this yours? ${consequence}`
      log.info?.(`reaper: asking about PID ${pid}`)
      api.broadcast(msg, "health:reaper:query", undefined, {
        delivery: "push",
        topic: "health:reaper:query",
      })
    }

    // After 3 + graceSamples: check for claims, then escalate
    if (suspect.asked && suspect.samples >= 3 + thresholds.reaperGraceSamples) {
      // Check if anyone claimed this PID
      const claimed = api.hasRecentMessage(`reaper:claim PID ${pid}`)
      if (claimed) {
        log.info?.(`reaper: PID ${pid} claimed by a session, removing from suspects`)
        state.reaperSuspects.delete(pid)
        continue
      }

      // Verify the process still exists before escalating.
      let stillAlive = false
      try {
        const checkProc = Bun.spawn(["ps", "-p", String(pid), "-o", "pid="], {
          stdout: "pipe",
          stderr: "ignore",
        })
        const checkOutput = (await new Response(checkProc.stdout).text()).trim()
        stillAlive = checkOutput.length > 0
      } catch {
        stillAlive = false
      }

      if (!stillAlive) {
        state.reaperSuspects.delete(pid)
        continue
      }

      // Intervention is an operator decision, never automatic. Escalate ONCE
      // per suspect and keep tracking so a later claim or exit still clears it.
      if (!suspect.escalated) {
        suspect.escalated = true
        const escMsg = `health:reaper: PID ${pid} (${suspect.command}) unclaimed after ${thresholds.reaperGraceSamples * 10}s at ${suspect.cpu}% CPU for ${suspect.etime} — operator decision required (reply "reaper:claim PID ${pid}" to clear)`
        log.info?.(`reaper: escalating unclaimed PID ${pid}`)
        api.broadcast(escMsg, "health:reaper:unclaimed", undefined, {
          delivery: "push",
          topic: "health:reaper:unclaimed",
        })
      }
      continue
    }
  }
}

// ---------------------------------------------------------------------------
// Full metrics collection
// ---------------------------------------------------------------------------

interface CollectFullMetricsDeps {
  readonly collectOsMetrics?: typeof collectOsMetrics
  /** Injected so a test can drive the fallback without a real filesystem. */
  readonly readDiskCapacity?: () => CanonicalDiskCapacity | undefined
}

function metricUnavailableNames(observation: Extract<CanonicalHostScalarObservation, { kind: "available" }>): string[] {
  const unavailable: string[] = (["cpu", "disk", "memory", "swap"] as const).filter(
    (name) => observation.values[name].kind === "unavailable",
  )
  if (observation.values.disk.kind === "supported" && observation.values.disk.value.inodes?.kind !== "supported") {
    unavailable.push("disk.inodes")
  }
  return unavailable
}

/**
 * Disk capacity read DIRECTLY from the filesystem, because the lane this metric
 * is typed against is carrying nothing.
 *
 * THE BUG THIS FIXES IS AN ALERT THAT CANNOT FIRE. `metrics.disk` is typed as a
 * canonical host-scalar observation, and on 2026-09-11 the canonical lane
 * returned `scalar-fact-unavailable` for BOTH its kinds — paired with a
 * positive control, so the lane was genuinely empty rather than the invocation
 * wrong. `metrics.disk` was therefore never populated and the 85% threshold
 * could not fire. On 2026-09-07 a 61G tmpfs reached 86% and four seats lost
 * their shells with no alert ever having been possible
 * (@i/4-supervision/24233).
 *
 * THE CAUSE IS AN EMPTY JOURNAL, NOT A MISSING PRODUCER, and the difference
 * decides when this code dies. `readLatestHostScalarSnapshot` returns
 * `scalar-fact-unavailable` when the journal holds ZERO facts. The writer
 * exists and landed (ag `1917be42b3`, setting `HAB_SCALAR_JOURNAL_DIR` to the
 * same `sessionDir` the reader uses). The daemon serving these metrics was
 * launched before that landed, so its environ carries no journal dir, and it is
 * reparented to init — no supervisor tree contains it, so nothing will restart
 * it into the fix. The relaunch is a deliberate, deferred wire break held by
 * `@chief` (measured and ruled 2026-09-12; @i/4-supervision/24248). Reading
 * "no producer is declared" off this symptom is the wrong cause, and it was the
 * first thing this comment said.
 *
 * A field typed as an observation that nothing fills is a PROXY, not a
 * mechanism. Reading capacity here is not a second implementation of the scalar
 * lane; it is declining to depend on a lane that is not carrying a value.
 *
 * DEATH CONDITION, and it is the whole reason this is acceptable rather than
 * debt: **when the scalar journal starts carrying facts, the disk branch
 * becomes their consumer and this direct read is DELETED.** Not when a producer
 * is declared — one already is — but when the lane actually carries a value,
 * which is one daemon relaunch away and is the only condition an observer can
 * check. `collectFullMetrics` already prefers the canonical value whenever one
 * exists, so the day the journal fills this becomes dead code rather than a
 * second source of truth.
 *
 * `HEALTH_DISK_PATH` defaults to `/tmp` because that is the filesystem the
 * fleet actually dies on — a RAM-backed tmpfs shared by every seat — and
 * `describeDiskCapacity` already says "root filesystem not covered" for any
 * non-root path, so the report stays honest about what it measured.
 */
export function readDiskCapacityDirect(
  path: string = process.env.HEALTH_DISK_PATH ?? "/tmp",
  statfs: typeof statfsSync = statfsSync,
): CanonicalDiskCapacity | undefined {
  let stats: ReturnType<typeof statfsSync>
  try {
    stats = statfs(path)
  } catch (error) {
    // Never throws at the caller: this runs inside metric collection, and a
    // health monitor that crashes on an unreadable mount reports nothing at
    // all. The absent value is itself reported by the blindness branch.
    // silent-fallback-allow: an unreadable mount is a real answer here — the caller renders it as "disk capacity unavailable", never as healthy
    void error
    return undefined
  }
  const blockSize = Number(stats.bsize)
  const totalBlocks = Number(stats.blocks)
  const freeBlocks = Number(stats.bfree)
  const availableBlocks = Number(stats.bavail)
  const totalBytes = totalBlocks * blockSize
  // A filesystem reporting a zero or nonsensical size is not a 0%-full disk —
  // it is an unusable reading, and a usage percentage computed from it would
  // divide by zero and alert on NaN. Report nothing rather than a number.
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return undefined
  if (!Number.isFinite(freeBlocks) || !Number.isFinite(availableBlocks)) return undefined
  const totalInodes = Number(stats.files)
  const freeInodes = Number(stats.ffree)
  const inodesReported = Number.isFinite(totalInodes) && totalInodes > 0 && Number.isFinite(freeInodes)
  return {
    availableBytes: availableBlocks * blockSize,
    freeBytes: freeBlocks * blockSize,
    inodes: inodesReported
      ? {
          kind: "supported",
          value: { free: freeInodes, total: totalInodes, used: totalInodes - freeInodes },
        }
      : {
          kind: "unavailable",
          metric: "disk.inodes",
          platform: process.platform,
          // Named, not blank: a filesystem that reports no inode table (tmpfs
          // on some kernels, and every overlay mount here) is a different fact
          // from a read that failed, and the report says which.
          reason: "statfs-reported-no-inode-table",
        },
    path,
    totalBytes,
    usedBytes: (totalBlocks - freeBlocks) * blockSize,
  }
}

/**
 * The boot-continuity proof of one validated observation (30427): the boot id from a supported `oomKill`, else why
 * there is none. Typed from the parsed observation; an absent or unavailable proof is disclosed, never guessed, and it
 * never joins the metrics-unavailable list that drives other alerts.
 */
function bootProof(
  oomKill: Extract<CanonicalHostScalarObservation, { kind: "available" }>["values"]["oomKill"],
): Extract<HealthMetrics["scalarObservation"], { kind: "canonical-available" }>["boot"] {
  if (oomKill?.kind === "supported") return { id: oomKill.value.bootId, kind: "proved" }
  if (oomKill === undefined) return { kind: "unproved", reason: "oomKill absent" }
  return {
    kind: "unproved",
    reason: oomKill.detail === undefined ? oomKill.reason : `${oomKill.reason}: ${oomKill.detail}`,
  }
}

function canonicalScalarMetrics(
  observation: CanonicalHostScalarObservation,
): Pick<HealthMetrics, "cpu" | "disk" | "memory" | "scalarObservation" | "timestamp"> {
  if (observation.kind === "unavailable") {
    return {
      cpu: { topProcesses: [] },
      scalarObservation: {
        ...(observation.detail === undefined ? {} : { detail: observation.detail }),
        kind: "canonical-unavailable",
        reason: observation.reason,
      },
      timestamp: Date.now(),
    }
  }
  const { values } = observation
  const bytesPerMB = 1024 * 1024
  const cpu =
    values.cpu.kind === "supported"
      ? {
          coreCount: values.cpu.value.logicalCores,
          loadAvg1m: values.cpu.value.loadAverage1m,
          loadAvg5m: values.cpu.value.loadAverage5m,
          // Same fact, no new read (30382). Absent when the producer omitted or declined it — and then NAMED, so the
          // evaluator discloses the missing cause instead of reading it as zero or as healthy.
          ...(values.runnable?.kind === "supported"
            ? { runnableTasks: values.runnable.value.tasks }
            : {
                runnableUnavailable:
                  values.runnable === undefined
                    ? { reason: "not-reported" }
                    : {
                        reason: values.runnable.reason,
                        ...(values.runnable.detail === undefined ? {} : { detail: values.runnable.detail }),
                      },
              }),
          cpuPressure: cpuPressureReading(values.pressure),
          topProcesses: [],
        }
      : { topProcesses: [] }
  const memory =
    values.memory.kind === "supported"
      ? {
          availableMB: Math.round(values.memory.value.availableBytes / bytesPerMB),
          pressurePercent: Math.round((values.memory.value.usedBytes / values.memory.value.totalBytes) * 100),
          ...(values.swap.kind === "supported"
            ? { swapUsedMB: Math.round(values.swap.value.usedBytes / bytesPerMB) }
            : {}),
          totalMB: Math.round(values.memory.value.totalBytes / bytesPerMB),
          usedMB: Math.round(values.memory.value.usedBytes / bytesPerMB),
        }
      : undefined
  const disk = values.disk.kind === "supported" ? values.disk.value : undefined
  return {
    cpu,
    ...(disk === undefined ? {} : { disk }),
    ...(memory === undefined ? {} : { memory }),
    scalarObservation: {
      boot: bootProof(values.oomKill),
      kind: "canonical-available",
      observedAt: observation.observedAt,
      source: observation.source,
      unavailable: metricUnavailableNames(observation),
    },
    timestamp: observation.observedAt,
  }
}

export async function collectFullMetrics(
  processSource: HealthProcessSource = createHealthProcessSource(),
  deps: CollectFullMetricsDeps = {},
): Promise<{
  metrics: HealthMetrics
  pidToParent: Map<number, number>
  processObservation: CollectedProcessObservation
}> {
  // A MISCONFIGURED source is BLIND, not standalone, and the mapping is where
  // that distinction becomes an alert. `standalone-os` reaches the disk branch
  // as an honest platform limit and is deliberately NOT cried blind; a
  // contradictory hab environment reaches it as `canonical-unavailable`, which
  // IS blind, so the condition fires and carries the reason with it. The daemon
  // that never asks becomes the daemon that says why it cannot ask.
  const [processObservation, scalarObservation] =
    processSource.kind === "managed"
      ? await Promise.all([processSource.read(), processSource.readScalars()])
      : processSource.kind === "misconfigured"
        ? ([
            { kind: "standalone-os" },
            {
              detail: processSource.reason,
              kind: "unavailable",
              reason: "hab-environment-contradictory",
              schema: "host-scalar-observation/1",
            },
          ] as const)
        : ([{ kind: "standalone-os" }, { kind: "standalone-os" }] as const)
  const sampledHostMetrics: Pick<HealthMetrics, "cpu" | "disk" | "memory" | "scalarObservation" | "timestamp"> =
    scalarObservation.kind === "standalone-os"
      ? (() => {
          const sampled = (deps.collectOsMetrics ?? collectOsMetrics)()
          return {
            ...sampled,
            cpu: { ...sampled.cpu, topProcesses: [] },
            scalarObservation: {
              kind: "standalone-os" as const,
              unavailable: ["disk.bytes", "disk.inodes"] as const,
            },
          }
        })()
      : canonicalScalarMetrics(scalarObservation)

  // ONE SEAM, covering every path that leaves `disk` absent — the canonical
  // lane being unavailable, and the standalone sampler which omits disk
  // outright. Filling it here rather than in each branch means a future branch
  // cannot forget. The canonical value always WINS when one exists, so this
  // never shadows a real producer; see readDiskCapacityDirect's death
  // condition (@i/4-supervision/24233).
  const directDisk =
    sampledHostMetrics.disk === undefined ? (deps.readDiskCapacity ?? readDiskCapacityDirect)() : undefined
  const hostMetrics = directDisk === undefined ? sampledHostMetrics : { ...sampledHostMetrics, disk: directDisk }

  let topProcesses: Array<{ pid: number; cpu: number; mem?: number; command: string }> = []
  let bunProcesses: number | undefined
  let swapUsedMB = 0
  let pidToParent = new Map<number, number>()
  let fdCount: HealthMetrics["fdCount"]
  if (processObservation.kind === "available") {
    const totalBytes =
      scalarObservation.kind === "available" && scalarObservation.values.memory.kind === "supported"
        ? scalarObservation.values.memory.value.totalBytes
        : undefined
    const processMetrics = deriveProcessMetricsFromCanonical(processObservation, process.pid, totalBytes)
    topProcesses = processMetrics.topProcesses
    bunProcesses = processMetrics.bunProcesses
    pidToParent = processMetrics.pidToParent
  }

  try {
    // Two small kernel reads, no spawn and no 200,000-line pipe per sample.
    // `undefined` (not "0") when unreadable, so resolveFdReading can tell "this
    // host does not expose it" from "it read zero".
    const fdCountOutputPromise: Promise<string | undefined> = Bun.file("/proc/sys/fs/file-nr")
      .text()
      .catch(() => undefined)
    const ulimitOutputPromise: Promise<string | undefined> = Bun.file("/proc/sys/fs/file-max")
      .text()
      .catch(() => undefined)
    const psOutput =
      processObservation.kind === "standalone-os"
        ? new Response(
            Bun.spawn(["ps", "-axo", "pid=,ppid=,pgid=,%cpu=,%mem=,command="], {
              stdout: "pipe",
              stderr: "ignore",
            }).stdout,
          ).text()
        : Promise.resolve("")
    const [observedPs, fdCountOutput, ulimitOutput] = await Promise.all([
      psOutput,
      fdCountOutputPromise.catch(() => undefined),
      ulimitOutputPromise.catch(() => undefined),
    ])
    if (processObservation.kind === "standalone-os") {
      const processMetrics = deriveProcessMetricsFromSnapshot(observedPs, process.pid)
      topProcesses = processMetrics.topProcesses
      bunProcesses = processMetrics.bunProcesses
      pidToParent = processMetrics.pidToParent
    }
    // File descriptor count — host-wide against a host-wide ceiling, or nothing.
    const reading = resolveFdReading({ fileNr: fdCountOutput, fileMax: ulimitOutput })
    if (reading.kind === "measured") {
      fdCount = { total: reading.total, perSession: [], limit: reading.limit, basis: reading.basis }
    } else {
      // Deliberately leaves fdCount undefined so no threshold can fire from a
      // source we could not read. The reason is logged rather than broadcast:
      // a host without /proc is a configuration fact, not an incident.
      log.debug?.(`fd accounting NOT MEASURED: ${reading.reason}`)
    }
  } catch (err) {
    log.debug?.(`health metric collection failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // macOS swap detection + accurate memory pressure via vm_stat.
  // os.freemem() on Darwin reports only truly-free pages and misses the
  // ~50 GB of inactive/compressed memory that is reclaimable on demand, so
  // it systematically over-reports pressure ("96% used" with 60 GB actually
  // available). Override with vm_stat-derived numbers matching Activity
  // Monitor semantics. See km-tribe.reliability-sweep-0415.
  let memoryOverride: { usedMB: number; availableMB: number; pressurePercent: number } | null = null
  if (processObservation.kind === "standalone-os" && process.platform === "darwin") {
    try {
      const swapProc = Bun.spawn(["sysctl", "vm.swapusage"], { stdout: "pipe", stderr: "ignore" })
      const swapOutput = await new Response(swapProc.stdout).text()
      swapUsedMB = parseSwapUsage(swapOutput)
    } catch {
      // Swap info unavailable — not critical
    }
    try {
      const vmStatProc = Bun.spawn(["vm_stat"], { stdout: "pipe", stderr: "ignore" })
      const vmStatOutput = await new Response(vmStatProc.stdout).text()
      const vm = parseVmStat(vmStatOutput)
      const bytesPerMB = 1024 * 1024
      const toMB = (pages: number): number => Math.round((pages * vm.pageSizeBytes) / bytesPerMB)

      // "Genuinely used" = active + wired + compressed. This is what
      // Activity Monitor shows as "Memory Used".
      const usedMB = toMB(vm.active + vm.wired + vm.compressed)
      // "Available" = free + inactive + speculative. Inactive pages are
      // reclaimable on demand without pressure; speculative is page cache.
      const availableMB = toMB(vm.free + vm.inactive + vm.speculative)
      const totalMB = usedMB + availableMB
      const pressurePercent = totalMB > 0 ? Math.round((usedMB / totalMB) * 100) : 0
      memoryOverride = { usedMB, availableMB, pressurePercent }
    } catch {
      // Fall back to os.freemem() values if vm_stat is unavailable
    }
  }

  return {
    metrics: {
      cpu: {
        ...hostMetrics.cpu,
        topProcesses,
      },
      ...(hostMetrics.memory === undefined
        ? {}
        : {
            memory: {
              ...hostMetrics.memory,
              ...memoryOverride,
              ...(processObservation.kind === "standalone-os" ? { swapUsedMB } : {}),
            },
          }),
      disk: hostMetrics.disk,
      fdCount,
      ...(bunProcesses === undefined ? {} : { bunProcesses }),
      processObservation:
        processObservation.kind === "standalone-os"
          ? processObservation
          : processObservation.kind === "available"
            ? {
                kind: "canonical-available",
                observedAt: processObservation.observedAt,
                source: processObservation.source,
              }
            : {
                diagnostic: processObservation.diagnostic,
                kind: "canonical-unavailable",
                reason: processObservation.reason,
              },
      scalarObservation: hostMetrics.scalarObservation,
      timestamp: hostMetrics.timestamp,
    },
    pidToParent,
    processObservation,
  }
}

// ---------------------------------------------------------------------------
// Last completed monitor sample (for on-demand readers)
// ---------------------------------------------------------------------------

/**
 * A sample older than this many poll intervals is STALE: the monitor is not
 * completing ticks, so its last sample is a healthy-looking snapshot of a
 * wedged process. The reader still serves it — a fresh census on the request
 * path is what wedged the loop in 28196 — but reports `stale: true` past the
 * bound instead of hiding the age.
 */
export const HEALTH_SAMPLE_STALE_INTERVALS = 3

export interface CompletedHealthSample {
  readonly metrics: HealthMetrics
  readonly observedAt: number
}

let lastCompletedHealthSample: CompletedHealthSample | undefined

/** Record the monitor's just-completed sample. Called once per successful tick. */
function recordCompletedHealthSample(metrics: HealthMetrics, at: number): void {
  lastCompletedHealthSample = { metrics, observedAt: at }
}

export interface HealthMachineResolution {
  /** The monitor's last completed sample, or null when none has landed yet. */
  readonly metrics: HealthMetrics | null
  /** Age (ms) of the monitor sample backing this answer; null when none has landed yet. */
  readonly ageMs: number | null
  /** True when the sample is past the stale bound or absent, so a wedged monitor reads as stale. */
  readonly stale: boolean
  /** Where the served metrics came from — the monitor's sample, or nothing at all. */
  readonly source: "monitor-sample" | "none"
  /** The bound `ageMs` is compared against, carried so a reader can see what "stale" meant. */
  readonly staleAfterMs: number
}

/**
 * Serve the monitor's last completed sample, synchronously and without ever
 * running a census (28196). The daemon is single-threaded, and the per-request
 * `collectFullMetrics()` this replaced (a `hab sysmon snapshot` walk measured at
 * 0.62–0.70 s, and past 5 s under host load — the fault that timed out
 * `cli_health` itself) occupied the loop so 5 s-deadline readers queued behind
 * it. This resolver is deliberately synchronous: it cannot await a probe, so the
 * reply is bounded by CPU work, not by a census walk.
 *
 * A sample past `staleAfterMs` (3 poll intervals) is STILL served — with
 * `stale: true` and its `ageMs` — because collecting fresh instead is exactly
 * the stall being fixed; a wedged monitor must read as stale, never as a silent
 * fresh-looking snapshot. With no sample landed yet (the first ticks after
 * start), `metrics` is null and the source is `none`.
 */
export function resolveHealthMachine(
  opts: {
    readonly now?: () => number
    readonly pollIntervalMs?: number
    /** An explicit sample to consider in place of the module cache. */
    readonly sample?: CompletedHealthSample | undefined
  } = {},
): HealthMachineResolution {
  const now = opts.now ?? Date.now
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_SEC * 1000
  const staleAfterMs = pollIntervalMs * HEALTH_SAMPLE_STALE_INTERVALS
  const cached = opts.sample === undefined ? lastCompletedHealthSample : opts.sample
  if (cached === undefined) {
    return { metrics: null, ageMs: null, stale: true, source: "none", staleAfterMs }
  }
  const ageMs = now() - cached.observedAt
  return {
    metrics: cached.metrics,
    ageMs,
    stale: ageMs > staleAfterMs,
    source: "monitor-sample",
    staleAfterMs,
  }
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

export const healthMonitorPlugin: TribePluginApi = {
  name: "health-monitor",

  available() {
    // Always available — uses only OS APIs
    return true
  },

  start(api: TribeClientApi) {
    const pollIntervalSec =
      parseInt(process.env.HEALTH_POLL_INTERVAL ?? String(DEFAULT_HEALTH_POLL_INTERVAL_SEC), 10) ||
      DEFAULT_HEALTH_POLL_INTERVAL_SEC
    const thresholds = defaultThresholds(pollIntervalSec)
    // 29561 item 4: a refused reaper threshold turns the reaper OFF and says so ONCE, here, rather than throwing out
    // of start(). A throw would have made the plugin loader disable this whole plugin - disk, bridge-lost paging and
    // the reaper together - behind one log line (@cto, 2026-10-15). Severity critical because the page is the point:
    // it broadcasts (push) through the monitor's ordinary alert path with every other check still running.
    // 29561 item 4 + 29572: every refused threshold is named in ONE page here, once per start(). A refused reaper
    // parameter (cpu, age or grace) turns the reaper OFF; a refused alert threshold keeps its check running at the
    // declared default; the page says which, per entry. Nothing throws, so the plugin stays loaded and every other
    // check keeps running.
    if (thresholds.thresholdRefusals !== undefined) {
      const refusalMessage = formatThresholdRefusals(thresholds.thresholdRefusals)
      log.error?.(refusalMessage)
      deliverHealthAlert(api, { severity: "critical", type: "thresholds" }, refusalMessage, new Set(), true)
    }
    const alertState = createAlertState()
    const processSource = createHealthProcessSource()

    const ac = new AbortController()
    const timers = createTimers(ac.signal)

    let ghRateSampleCount = 0
    let chiefPresenceSampleCount = 0
    const bridgeLostMemory = createBridgeLostMemory()
    const procReadPinnedTold = new Map<string, string>()
    // 25663/27825: a paced reload takes at most the deadline derived from the expected roster (the window grows with
    // it), so the grace must outlast that plus one tick; the config check refuses a roster past what the grace holds.
    const declaredRoster = api.getExpectedMemberCount?.()
    const bridgeLostParsed = parseBridgeLostConfig(process.env, {
      reloadDeadlineMs: declaredRoster === undefined ? RELOAD_DEADLINE_MS : deriveReloadDeadlineMs(declaredRoster),
      declaredRoster,
      tickMs: pollIntervalSec * BRIDGE_LOST_TICK_POLLS * 1000,
    })
    currentBridgeLostArming =
      bridgeLostParsed.armed && api.getSeatTransportFacts === undefined
        ? { armed: false, reason: "this daemon's plugin API exposes no seat transport facts" }
        : bridgeLostParsed
    if (currentBridgeLostArming.armed) {
      log.info?.(
        `bridge-lost paging armed: owners=${currentBridgeLostArming.config.owners.join(",")} grace=${currentBridgeLostArming.config.graceMs / 1000}s`,
      )
    } else {
      log.error?.(`bridge-lost paging disarmed: ${currentBridgeLostArming.reason}`)
    }
    log.info?.(
      `starting: poll=${pollIntervalSec}s, cpu warn=${thresholds.cpuWarningMultiplier}x crit=${thresholds.cpuCriticalMultiplier}x, mem warn=${thresholds.memWarningPercent}% crit=${thresholds.memCriticalPercent}%`,
    )

    async function sample(): Promise<void> {
      try {
        const { metrics, pidToParent, processObservation } = await collectFullMetrics(processSource)
        // Publish this tick for on-demand readers (cli_health) so they serve it
        // instead of re-running the census per request (28196).
        recordCompletedHealthSample(metrics, Date.now())
        const sessions = api.getActiveSessions()
        // Pass active-agent count so process-count threshold scales with the
        // number of connected sessions; alarms tuned for solo dev shouldn't
        // fire on a healthy 4-agent baseline.
        const activeAgentCount = new Set(sessions.map((session) => session.name)).size
        const alerts = evaluateAlerts(metrics, thresholds, alertState, activeAgentCount)

        const blindRun = alertState.attributionBlindSamples

        for (const alert of alerts) {
          const formatted = formatCollectedHealthAlert(alert, processObservation, pidToParent, sessions, blindRun)
          log.info?.(`alert: ${formatted.message}`)
          deliverHealthAlert(
            api,
            alert,
            formatted.message,
            formatted.attributedSessions,
            formatted.hasUnattributed,
            sessions,
          )
        }

        chiefPresenceSampleCount++
        if (chiefPresenceSampleCount % 3 === 0) {
          try {
            runBridgeLostTick(api, currentBridgeLostArming, bridgeLostMemory, Date.now())
          } catch (err) {
            log.error?.(`bridge-lost check failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        }

        try {
          runProcReadPinnedTick(api, processObservation, procReadPinnedTold, Date.now())
        } catch (err) {
          log.error?.(`proc-read-pinned check failed: ${err instanceof Error ? err.message : String(err)}`)
        }

        // --- Process reaper ---
        await checkCollectedProcessReaper(
          processObservation,
          metrics,
          pidToParent,
          sessions,
          thresholds,
          alertState,
          api,
        )

        // --- Git lock detection (main repo + submodules) ---
        const gitDir = `${process.cwd()}/.git`
        const locks = await detectGitLocks(gitDir)
        const now = Date.now()
        const activeLockPaths = new Set<string>()

        for (const lock of locks) {
          activeLockPaths.add(lock.path)

          // Auto-reap holderless locks: git uses O_EXCL, no holder = stale.
          // Silent + logged on daemon (not broadcast) so reaps are observable
          // for incident analysis without flooding agent channels.
          if (!lock.holder && reapStaleLock(lock, now)) {
            log.info?.(`git-lock reaped: path=${lock.path} label=${lock.label} (no holder)`)
            // Drop tracking for this lock — it's gone.
            alertState.lockFirstSeen.delete(lock.path)
            alertState.lockStaleWarned.delete(lock.path)
            alertState.firedAlerts.delete(`git-lock:${lock.path}`)
            activeLockPaths.delete(lock.path)
            continue
          }

          // Track when we first saw this lock
          if (!alertState.lockFirstSeen.has(lock.path)) {
            alertState.lockFirstSeen.set(lock.path, now)
          }
          const firstSeen = alertState.lockFirstSeen.get(lock.path) ?? now
          const durationMs = now - firstSeen
          const durationSec = Math.round(durationMs / 1000)

          // Attribute to a session if possible
          const sessionName = lock.holder
            ? ownerForLockHolder(lock.holder.pid, processObservation, pidToParent, sessions)
            : null

          // First detection: broadcast lock info. Suppress unattributed locks
          // under the stale threshold — "held by unknown for 10s" is almost
          // always concurrent commits across sessions briefly overlapping the
          // poll window, not a real stuck process. If we CAN attribute the
          // holder (lsof found a known session's PID), warn at the shorter
          // threshold so the owner knows they're blocking the tribe.
          const lockKey = `git-lock:${lock.path}`
          const shouldAlert =
            !alertState.firedAlerts.has(lockKey) &&
            durationMs >= LOCK_ALERT_THRESHOLD_MS &&
            (sessionName != null || durationMs >= LOCK_STALE_THRESHOLD_MS)
          if (shouldAlert) {
            alertState.gitLockDetected = true
            alertState.firedAlerts.add(lockKey)
            const lockMsg = formatLockMessage(lock, sessionName, durationSec)
            log.info?.(`alert: ${lockMsg}`)

            // km-tribe.event-classification: first-detect git-lock is ambient
            // (most are concurrent commits resolving in <30s). The session
            // attributed to the lock still gets a DM so the holder can act —
            // the channel envelope's reply hint is derived at delivery time.
            if (sessionName) {
              for (const recipient of resolveLiveHealthRecipients(
                new Set([sessionName]),
                sessions,
                api.getActiveSessions(),
              )) {
                api.send(recipient, lockMsg, "health:git-lock:warning", undefined, {
                  delivery: "push",
                  topic: "health:git-lock:warning",
                })
              }
            }
            api.broadcast(lockMsg, "health:git-lock:warning", undefined, {
              delivery: "pull",
              topic: "health:git-lock:warning",
            })
          }

          // Stale lock escalation: >30s — actionable, the lock is stuck.
          if (durationMs > LOCK_STALE_THRESHOLD_MS && !alertState.lockStaleWarned.has(lock.path)) {
            alertState.lockStaleWarned.add(lock.path)
            const staleMsg = formatStaleLockMessage(lock, sessionName, durationMs / 1000)
            log.info?.(`alert: ${staleMsg}`)
            api.broadcast(staleMsg, "health:git-lock:warning", undefined, {
              delivery: "push",
              topic: "health:git-lock:stale",
            })
          }
        }

        // Clean up tracking for released locks
        for (const [path] of alertState.lockFirstSeen) {
          if (!activeLockPaths.has(path)) {
            alertState.lockFirstSeen.delete(path)
            alertState.lockStaleWarned.delete(path)
            alertState.firedAlerts.delete(`git-lock:${path}`)
          }
        }
        if (locks.length === 0 && alertState.gitLockDetected) {
          alertState.gitLockDetected = false
        }

        // --- GitHub API rate limit (every 5th sample — ~50s) ---
        ghRateSampleCount++
        if (ghRateSampleCount % 5 === 0) {
          await checkGitHubRateLimit(alertState, thresholds, api)
        }
      } catch (err) {
        log.error?.(`sample failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // One sample at a time. `sample()` spawns `iostat -d -c 2 -w 1` (>=2s by
    // construction), `lsof -n | wc -l`, a full `ps -axo` dump, a `hab sysmon
    // snapshot` walk of the habitat journal and a network `/rate_limit` fetch.
    // none of them deadlined. A bare `setInterval(() => void sample(), 10s)`
    // starts another sample every tick regardless, so any run that outlasts the
    // interval leaves runs overlapping and every later tick piles another one
    // on for as long as the slowness lasts — the accumulating wedge. Skipped
    // ticks are counted and logged, never shed silently.
    const sampleTicker = startSingleFlightTicker({
      name: "health-sample",
      intervalMs: pollIntervalSec * 1000,
      run: sample,
      timers,
      log: { warn: (message) => log.warn?.(message), error: (message) => log.error?.(message) },
    })

    currentSampleTicker = sampleTicker

    // Initial sample after a short delay (let daemon finish startup). Routed
    // through the same ticker so it cannot overlap the first interval tick.
    timers.setTimeout(() => sampleTicker.tick(), 2_000)

    return () => ac.abort()
  },

  instructions() {
    return "- Health monitoring active: CPU, memory, process count, disk space, disk I/O, file descriptor count, GitHub API rate limit, git lock alerts, and process reaper are broadcast automatically. To claim a process the reaper is targeting, reply with 'reaper:claim PID <pid>'."
  },
}
