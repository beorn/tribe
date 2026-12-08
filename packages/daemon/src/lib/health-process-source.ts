import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { createLogger } from "loggily"
import { HAB_SESSION_MARKERS } from "../../../wire/src/daemon-environment.ts"
import {
  BoundedProcessCommandError,
  runBoundedProcessCommand,
  type BoundedProcessCommandResult,
} from "../../../recall/src/lib/bounded-process.ts"
import { HAB_CLI_BIN_ENV, HAB_SERVICE_NAME_ENV, HAB_SESSION_DIR_ENV } from "tribe-wire/lib/hab-session-env"

const log = createLogger("tribe:health:process-source")

/**
 * Which hab CLI this source SPAWNS per call, resolved at SPAWN time (28657).
 *
 * A per-call tool must come from the CURRENT promoted landing, not a PATH baked at the daemon's launch: the wire
 * daemon spawned a launch-baked `hab` by NAME, outside its import-graph digest, so a promotion that changed hab's
 * code was invisible to the controller, its restart was correctly skipped as `measured-equivalent`, and the reader
 * stayed on an abandoned journal for hours (@cto ed3c07a4). `HAB_CLI_BIN` names the promotion pointer
 * (`<landingHome>/current/node_modules/.bin/hab`), so the spawn follows promotion without a restart.
 *
 * Set-but-missing is a typed unavailable that NAMES the path, never a PATH fallback (the `HAB_INHAB_BIN` rule). Unset
 * keeps the standalone `hab` fallback, still ANNOUNCED -- at WARN, because in a landings habitat "unset" IS this
 * incident's signature and an info line can be filtered away (@cto 28657, N2).
 */
export interface HabCliResolution {
  /** argv[0] for every `hab sysmon snapshot` this source spawns. */
  readonly argv0: string
  /** What an operator is told: the injected pointer, or PATH's hab when unset. */
  readonly announcement: string
  /** True when `argv0` came from `HAB_CLI_BIN`, whose existence is re-checked per SPAWN, never cached. */
  readonly injected: boolean
}

/** Exported from module-private so its contract test can diff the announcement text (@testonly). */
export function resolveHabCli(env: NodeJS.ProcessEnv): HabCliResolution {
  const injected = env[HAB_CLI_BIN_ENV]?.trim()
  if (injected === undefined || injected === "") {
    return { announcement: "PATH hab (HAB_CLI_BIN unset)", argv0: "hab", injected: false }
  }
  return { announcement: `HAB_CLI_BIN ${injected}`, argv0: injected, injected: true }
}

/**
 * The injected hab CLI, absent RIGHT NOW — a per-SPAWN fact, never a cached verdict (@cto 28657, N1). Resolving
 * existence once when the source was built made a pointer that is briefly absent as the daemon starts a PERMANENT
 * outage for that daemon's whole life: a transient must not become the standing answer. Nothing injected is left to
 * the spawn's own failure, because there is no path to name.
 */
function missingInjectedHabCli(habCli: HabCliResolution): string | undefined {
  if (!habCli.injected) return undefined
  return existsSync(habCli.argv0) ? undefined : habCli.argv0
}

/** One startup line naming the hab this source spawns, so a promotion skew is visible without an incident (28657). */
let habCliAnnounced = false

const PROCESS_OBSERVATION_SCHEMA = "process-observation/1" as const
const HOST_SCALAR_OBSERVATION_SCHEMA = "host-scalar-observation/1" as const
const DEFAULT_MAX_AGE_MS = 90_000
const MAX_COMMAND_CHARS = 512
const MAX_DIAGNOSTIC_CHARS = 1_024
const MAX_ROUTING_TEXT_CHARS = 256
const EXCLUDED_FALLBACKS = ["standalone-os-resample", "cross-batch-attribution", "implicit-unowned"] as const
const OBSERVATION_QUERY = "latest exact process census with owner attribution"
/**
 * The session name hab sysmon resolves under `--state-root X`: it reads the journal at `X/<this>`. It is what hab
 * ECHOES as `diagnostic.location`, so the census path names it in one declaration rather than two literals
 * (@i/4-supervision/28186).
 */
const HABD_SESSION_NAME = "habmod"

/**
 * Bounds for the managed `hab sysmon snapshot` child.
 *
 * Live specimen 2026-08-13: health-monitor `sample()` every HEALTH_POLL_INTERVAL
 * (default 10s) called `createHealthProcessSource().read()` + `readScalars()` in
 * parallel. Each spawned `hab sysmon snapshot --state-root <sessions>` and then
 * the parent did unbounded `Response(stdout).text()`. Under a multi-GB
 * `run/sessions/habmod` habcp journal the child burned ~1.5GB rchar per spawn
 * for several seconds (State R), the parent slurped the same stream, and the
 * daemon event loop starved — every RPC (cli_health, pending, inbox-status)
 * timed out. Valid process-observation/1 is ONE JSON line (KB-scale). Anything
 * larger or slower is a pathological journal walk, not a useful census.
 *
 * These bounds are code-enforced (not config-optional): a knob that reopens the
 * multi-GB slurper is how the defect returns. HEALTH_POLL_INTERVAL only sets
 * how often we *attempt*; the circuit below stops re-attempting after failure.
 */
export const SYSMON_COMMAND_TIMEOUT_MS = 2_500

/**
 * #41986 (@chief d8fa53c7): the process census answers process-attribution-unavailable on every call on the live host
 * (@hab/41986-host-overload-spawners-and/41994-sysmon-process-census-blind) and still costs ~1.7 CPU-s each time.
 * While this names that issue, readBoth() runs only the scalar census and reports the process reading as
 * unavailable, reason "source-census-skipped", naming the issue, so the blindness stays visible. Set it to null
 * when 41994 is cured.
 */
export const PROCESS_CENSUS_SKIPPED_FOR: string | null = "@hab/41986-host-overload-spawners-and/41994-sysmon-process-census-blind"
/**
 * The most any one snapshot may take, at any load. The single-flight health ticker never overlaps samples, so a
 * slow one skips ticks (counted) and cannot pile up; past this cap a snapshot is a pathological walk, not load.
 */
export const SYSMON_COMMAND_TIMEOUT_MAX_MS = 10_000

/**
 * One snapshot's ceiling: the base on an idle host, growing with the one-minute load per core, capped at
 * SYSMON_COMMAND_TIMEOUT_MAX_MS. A load of 30 to 60 on 32 cores is this host's normal evening, where the snapshot
 * measured 0.5 to 1.7 s and the fixed 2.5 s bound fired five times in an hour (24248, ruled by @chief: fix the
 * ceiling, not the load). An unreadable load (0 where the platform has none) keeps the base, never a larger bound.
 * The load is the one hab last reported in this source's own scalar snapshot, never sampled here: the daemon reads
 * the host only through hab sysmon (lint-tool-surface-boundaries, raw-host-sampler-outside-hab).
 */
export function sysmonCommandTimeoutMs(load1: number, cores: number): number {
  const perCore = Number.isFinite(load1) && load1 > 0 && cores > 0 ? load1 / cores : 0
  return Math.min(SYSMON_COMMAND_TIMEOUT_MAX_MS, Math.round(SYSMON_COMMAND_TIMEOUT_MS * (1 + perCore)))
}
const SYSMON_KILL_GRACE_MS = 2_000
const SYSMON_REAP_GRACE_MS = 2_000
const SYSMON_DRAIN_GRACE_MS = 2_500
/**
 * One JSON line of process-observation/1.
 *
 * Measured 2026-09-23 live host census: 886 processes yielded 278,044 bytes
 * (~313.8 bytes/process). Sized to host process counts with generous room
 * (up to ~6,500 concurrent processes at ~310 bytes/process = 2,000,000 bytes,
 * ~1.9 MiB), admitting ~7x today's census while keeping pathological multi-GB
 * journal walks bounded.
 */
export const SYSMON_MAX_OUTPUT_BYTES = 2_000_000
/**
 * Consecutive hard failures (timeout / oversized output / uncertain settlement) before opening the circuit. A poll
 * reads the census and the scalars together, so this is three whole failed polls: one slow poll at high load
 * leaves the next poll free to answer, where two failures opened the circuit on a single slow poll (24248).
 */
export const SYSMON_CIRCUIT_FAILURES = 6
/** How long the circuit stays open — 6× default 10s poll, not forever. */
export const SYSMON_CIRCUIT_OPEN_MS = 60_000
const ROUTING_VIAS = new Set(["env", "reactive", "root", "tree"])
const SCALAR_PLATFORMS = new Set([
  "aix",
  "android",
  "cygwin",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "netbsd",
  "openbsd",
  "sunos",
  "win32",
])
const SCALAR_UNAVAILABLE_REASONS = new Set([
  "counter-reset",
  "mount-changed",
  "not-reported",
  "provider-error",
  "unsupported-on-filesystem",
  "unsupported-on-platform",
  "unresolvable-device",
  "warming-up",
])

export type ProcessRoutingAttribution =
  | {
      readonly kind: "exempt" | "owned"
      readonly ownerId: string
      readonly ownerLiveness?: "live" | "down" | "unknown"
      readonly via: string
    }
  | { readonly kind: "unowned" }
  | {
      readonly evidence: {
        readonly ownerCount: number
        readonly ownerIds: readonly string[]
        readonly vias: readonly string[]
      }
      readonly kind: "unknown"
      readonly reason: string
    }

export interface ProcessObservationRow {
  readonly attribution: ProcessRoutingAttribution
  readonly process: {
    readonly command: string
    readonly cpuPercent?: number
    readonly pgid: number
    readonly pid: number
    readonly ppid: number
    readonly rssBytes?: number
    readonly startTime: string
    readonly startTimeResolutionMs?: number
  }
}

/** A census /proc read still pending, as hab's snapshot reports it (24248); startTime is absent while stat is pending. */
export interface PendingProcRead {
  readonly path: string
  readonly pid: number
  readonly since: string
  readonly startTime?: string
}

export interface PendingProcReads {
  readonly budget: number
  readonly reads: readonly PendingProcRead[]
}

/**
 * A census row hab sysmon set aside by name because it was malformed (hh 25912). It is not in `processes`, and it is
 * not unowned: nothing about its owner was read (hh 25917).
 */
export interface ExcludedProcessRow {
  readonly pid: number | "unknown"
  readonly command: string
  readonly field: string
  readonly value?: unknown
  readonly detail: string
}

export type CanonicalProcessObservation =
  | {
      readonly diagnostic: {
        readonly excluded: readonly string[]
        readonly location: string
        readonly query: string
      }
      readonly kind: "available"
      readonly observedAt: number
      readonly processes: readonly ProcessObservationRow[]
      readonly schema: typeof PROCESS_OBSERVATION_SCHEMA
      readonly source: { readonly epoch: string; readonly sequence: number }
      /** Present when hab sysmon excluded malformed rows (hh 25912). */
      readonly excludedRows?: readonly ExcludedProcessRow[]
    }
  | {
      readonly diagnostic: {
        readonly detail?: string
        readonly excluded: readonly string[]
        readonly location: string
        readonly query: string
      }
      readonly kind: "unavailable"
      readonly pendingProcReads?: PendingProcReads
      readonly reason: string
      readonly schema: typeof PROCESS_OBSERVATION_SCHEMA
    }

type ScalarUnavailableMetric = {
  readonly detail?: string
  readonly kind: "unavailable"
  readonly metric: "cpu" | "disk" | "disk.inodes" | "diskIo" | "memory" | "oomKill" | "pressure" | "runnable" | "swap"
  readonly platform: string
  readonly reason: string
}

type ScalarMetric<Name extends ScalarUnavailableMetric["metric"], Value> =
  | { readonly kind: "supported"; readonly value: Value }
  | (ScalarUnavailableMetric & { readonly metric: Name })

export type CanonicalHostScalarObservation =
  | {
      readonly kind: "available"
      readonly observedAt: number
      readonly schema: typeof HOST_SCALAR_OBSERVATION_SCHEMA
      readonly source: { readonly epoch: string; readonly sequence: number }
      readonly values: {
        readonly cpu: ScalarMetric<
          "cpu",
          {
            readonly busyPercent?: number
            readonly loadAverage1m: number
            readonly loadAverage5m: number
            readonly loadAverage15m: number
            readonly logicalCores: number
          }
        >
        /**
         * `procs_running` against the logical core count, from the same fact (30382). Optional because retained
         * facts that predate the field omit it and a producer may decline it (darwin: unsupported-on-platform); an
         * absent field is legal, a malformed one rejects the whole observation like every other scalar.
         */
        readonly runnable?: ScalarMetric<"runnable", { readonly logicalCores: number; readonly tasks: number }>
        /**
         * CPU pressure stall information, from the same fact (34311). Only `some` avg60 is consumed by the health
         * monitor; the producer writes the memory averages and both totals beside it. Optional for the same reasons
         * as `runnable`: retained facts predate the field, a host without /proc/pressure/cpu declines it by name
         * (`not-reported`), and a present-but-malformed metric rejects the whole observation.
         */
        readonly pressure?: ScalarMetric<"pressure", { readonly cpuSomeAvg60Percent: number }>
        /**
         * The kernel boot id the producer read beside its OOM-kill counter, from the same fact (30427): the optional
         * boot-continuity proof the CPU window consults at a sampler replacement. Absent on retained facts and
         * producers that predate it, unavailable where the producer declines it (darwin), and a present-but-malformed
         * one rejects the whole observation like every other scalar.
         */
        readonly oomKill?: ScalarMetric<"oomKill", { readonly bootId: string; readonly count: number }>
        readonly disk: ScalarMetric<
          "disk",
          {
            readonly availableBytes: number
            readonly freeBytes: number
            readonly inodes?: ScalarMetric<
              "disk.inodes",
              { readonly free: number; readonly total: number; readonly used: number }
            >
            readonly path: string
            readonly totalBytes: number
            readonly usedBytes: number
          }
        >
        readonly diskIo: ScalarMetric<"diskIo", { readonly readWriteBytesPerSecond: number }>
        readonly kind: "host:scalars"
        readonly memory: ScalarMetric<
          "memory",
          { readonly availableBytes: number; readonly totalBytes: number; readonly usedBytes: number }
        >
        readonly sampleBudgetMs: number
        readonly sampleDurationMs: number
        readonly sampleOverBudget: boolean
        readonly swap: ScalarMetric<
          "swap",
          { readonly freeBytes: number; readonly totalBytes: number; readonly usedBytes: number }
        >
      }
    }
  | {
      readonly detail?: string
      readonly kind: "unavailable"
      readonly reason: string
      readonly schema: typeof HOST_SCALAR_OBSERVATION_SCHEMA
    }

export type HealthProcessSource =
  | { readonly kind: "standalone-os" }
  /**
   * Under hab, but without the configuration needed to read its journal.
   *
   * This is NOT `standalone-os` and the difference is the whole defect it
   * exists to end: `standalone-os` means no journal EXISTS, which is honest and
   * must stay silent, while this means a journal probably exists and we cannot
   * reach it, which must be LOUD. One value naming both is why every
   * scalar-backed alert on this host was silent for the life of the monitor.
   */
  | { readonly kind: "misconfigured"; readonly reason: string }
  | {
      readonly kind: "managed"
      readonly read: () => Promise<CanonicalProcessObservation>
      readonly readScalars: () => Promise<CanonicalHostScalarObservation>
      /** Both observations from one census run (`--kind both`): what the health monitor reads each tick (#41986). */
      readonly readBoth: () => Promise<readonly [CanonicalProcessObservation, CanonicalHostScalarObservation]>
    }

export interface HealthProcessSourceOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Tests only: overrides PROCESS_CENSUS_SKIPPED_FOR (null runs the census). */
  readonly processCensusSkippedFor?: string | null
  readonly maxAgeMs?: number
  /** Injected clock for circuit-breaker tests. */
  readonly now?: () => number
  /**
   * A fixed ceiling for every snapshot. Unset, each snapshot's ceiling scales (sysmonCommandTimeoutMs) with the load
   * and logical cores of this source's last available scalar observation, and is the base before the first.
   */
  readonly commandTimeoutMs?: number
  readonly maxOutputBytes?: number
  readonly circuitFailures?: number
  readonly circuitOpenMs?: number
  /**
   * Test seam. Production uses Tribe's shared bounded process-tree runner.
   * Injected doubles may throw BoundedProcessCommandError.
   */
  readonly runCommand?: (argv: readonly string[], timeoutMs: number) => Promise<BoundedProcessCommandResult>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function isBoundedText(value: unknown, maxChars = MAX_ROUTING_TEXT_CHARS): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxChars
}

function hasExactDiagnostic(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.query === OBSERVATION_QUERY &&
    isBoundedText(value.location, MAX_DIAGNOSTIC_CHARS) &&
    Array.isArray(value.excluded) &&
    value.excluded.length === EXCLUDED_FALLBACKS.length &&
    value.excluded.every((item, index) => item === EXCLUDED_FALLBACKS[index])
  )
}

function isAttribution(value: unknown): value is ProcessRoutingAttribution {
  if (!isRecord(value) || typeof value.kind !== "string") return false
  if (value.kind === "unowned") return true
  if (value.kind === "owned" || value.kind === "exempt") {
    return (
      isBoundedText(value.ownerId) &&
      typeof value.via === "string" &&
      ROUTING_VIAS.has(value.via) &&
      (value.ownerLiveness === undefined ||
        value.ownerLiveness === "live" ||
        value.ownerLiveness === "down" ||
        value.ownerLiveness === "unknown")
    )
  }
  if (value.kind !== "unknown" || !isBoundedText(value.reason) || !isRecord(value.evidence)) return false
  return (
    Number.isSafeInteger(value.evidence.ownerCount) &&
    (value.evidence.ownerCount as number) >= 0 &&
    isStringArray(value.evidence.ownerIds) &&
    value.evidence.ownerIds.length <= 8 &&
    value.evidence.ownerIds.every((ownerId) => isBoundedText(ownerId)) &&
    (value.evidence.ownerCount as number) >= value.evidence.ownerIds.length &&
    new Set(value.evidence.ownerIds).size === value.evidence.ownerIds.length &&
    isStringArray(value.evidence.vias) &&
    value.evidence.vias.length <= ROUTING_VIAS.size &&
    value.evidence.vias.every((via) => ROUTING_VIAS.has(via)) &&
    new Set(value.evidence.vias).size === value.evidence.vias.length
  )
}

function isProcess(value: unknown): value is ProcessObservationRow["process"] {
  return (
    isRecord(value) &&
    isPositiveInteger(value.pid) &&
    Number.isSafeInteger(value.ppid) &&
    (value.ppid as number) >= 0 &&
    Number.isSafeInteger(value.pgid) &&
    (value.pgid as number) >= 0 &&
    typeof value.startTime === "string" &&
    value.startTime.length > 0 &&
    typeof value.command === "string" &&
    value.command.length > 0 &&
    value.command.length <= MAX_COMMAND_CHARS &&
    (value.cpuPercent === undefined || isFiniteNonNegative(value.cpuPercent)) &&
    (value.rssBytes === undefined || (Number.isSafeInteger(value.rssBytes) && (value.rssBytes as number) >= 0)) &&
    (value.startTimeResolutionMs === undefined ||
      (isFiniteNonNegative(value.startTimeResolutionMs) && value.startTimeResolutionMs > 0))
  )
}

function isPendingProcReads(value: unknown): value is PendingProcReads {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.budget) &&
    (value.budget as number) >= 0 &&
    Array.isArray(value.reads) &&
    value.reads.every(
      (read) =>
        isRecord(read) &&
        isBoundedText(read.path) &&
        isPositiveInteger(read.pid) &&
        isBoundedText(read.since) &&
        !Number.isNaN(Date.parse(read.since)) &&
        (read.startTime === undefined || isBoundedText(read.startTime)),
    )
  )
}

function isExcludedRow(value: unknown): value is ExcludedProcessRow {
  return (
    isRecord(value) &&
    (value.pid === "unknown" || isPositiveInteger(value.pid)) &&
    typeof value.command === "string" &&
    isBoundedText(value.field) &&
    typeof value.detail === "string" &&
    value.detail.length <= MAX_DIAGNOSTIC_CHARS
  )
}

function parseObservation(value: unknown): CanonicalProcessObservation | undefined {
  if (!isRecord(value) || value.schema !== PROCESS_OBSERVATION_SCHEMA || typeof value.kind !== "string") {
    return undefined
  }
  if (value.kind === "unavailable") {
    if (
      !isBoundedText(value.reason) ||
      !hasExactDiagnostic(value.diagnostic) ||
      (value.diagnostic.detail !== undefined &&
        (typeof value.diagnostic.detail !== "string" || value.diagnostic.detail.length > MAX_DIAGNOSTIC_CHARS)) ||
      (value.pendingProcReads !== undefined && !isPendingProcReads(value.pendingProcReads))
    ) {
      return undefined
    }
    return value as CanonicalProcessObservation
  }
  if (
    value.kind !== "available" ||
    !hasExactDiagnostic(value.diagnostic) ||
    !isFiniteNonNegative(value.observedAt) ||
    !isRecord(value.source) ||
    typeof value.source.epoch !== "string" ||
    value.source.epoch.length === 0 ||
    !isPositiveInteger(value.source.sequence) ||
    !Array.isArray(value.processes)
  ) {
    return undefined
  }
  if (
    value.excludedRows !== undefined &&
    !(Array.isArray(value.excludedRows) && value.excludedRows.every(isExcludedRow))
  ) {
    return undefined
  }
  const identities = new Set<string>()
  const pids = new Set<number>()
  for (const row of value.processes) {
    if (!isRecord(row) || !isProcess(row.process) || !isAttribution(row.attribution)) return undefined
    const identity = `${row.process.pid}\0${row.process.startTime}`
    if (identities.has(identity) || pids.has(row.process.pid)) return undefined
    identities.add(identity)
    pids.add(row.process.pid)
  }
  return value as CanonicalProcessObservation
}

function isUnavailableScalarMetric(value: unknown, metric: string): boolean {
  return (
    isRecord(value) &&
    value.kind === "unavailable" &&
    value.metric === metric &&
    isBoundedText(value.platform) &&
    SCALAR_PLATFORMS.has(value.platform) &&
    isBoundedText(value.reason) &&
    SCALAR_UNAVAILABLE_REASONS.has(value.reason) &&
    (value.detail === undefined || typeof value.detail === "string")
  )
}

function isSupportedScalarMetric(value: unknown, validate: (metric: Record<string, unknown>) => boolean): boolean {
  return isRecord(value) && value.kind === "supported" && isRecord(value.value) && validate(value.value)
}

function isScalarMetric(value: unknown, metric: ScalarUnavailableMetric["metric"]): boolean {
  if (isUnavailableScalarMetric(value, metric)) return true
  if (metric === "disk.inodes") {
    return isSupportedScalarMetric(
      value,
      ({ free, total, used }) =>
        isNonNegativeInteger(free) && isNonNegativeInteger(used) && isPositiveInteger(total) && free + used === total,
    )
  }
  if (metric === "runnable") {
    // Placed before the unconditional swap validator at the end: that one would reject every runnable row.
    return isSupportedScalarMetric(
      value,
      (item) => isNonNegativeInteger(item.tasks) && isPositiveInteger(item.logicalCores),
    )
  }
  if (metric === "pressure") {
    // Before the unconditional swap validator, like runnable and oomKill: that one would reject every pressure row.
    // A finite number is all the fact has to carry to be readable. Range is interpreted in cpu-pressure.ts, so an
    // out-of-range value stays a NAMED unreadable reading instead of blinding the whole observation and with it
    // every load, memory and disk page that rides the same fact.
    return isSupportedScalarMetric(
      value,
      (item) => typeof item.cpuSomeAvg60Percent === "number" && Number.isFinite(item.cpuSomeAvg60Percent),
    )
  }
  if (metric === "oomKill") {
    // Also before the unconditional swap validator (30427): placed after it, every supported boot proof would read
    // malformed, every boot would be unproved, and the continuity rule would silently never carry a window.
    return isSupportedScalarMetric(value, (item) => isBoundedText(item.bootId) && isNonNegativeInteger(item.count))
  }
  if (metric === "cpu") {
    return isSupportedScalarMetric(
      value,
      (item) =>
        (item.busyPercent === undefined || (isFiniteNonNegative(item.busyPercent) && item.busyPercent <= 100)) &&
        isFiniteNonNegative(item.loadAverage1m) &&
        isFiniteNonNegative(item.loadAverage5m) &&
        isFiniteNonNegative(item.loadAverage15m) &&
        isPositiveInteger(item.logicalCores),
    )
  }
  if (metric === "disk") {
    return isSupportedScalarMetric(
      value,
      (item) =>
        isNonNegativeInteger(item.availableBytes) &&
        isNonNegativeInteger(item.freeBytes) &&
        isBoundedText(item.path, MAX_DIAGNOSTIC_CHARS) &&
        isNonNegativeInteger(item.totalBytes) &&
        item.totalBytes > 0 &&
        isNonNegativeInteger(item.usedBytes) &&
        item.availableBytes <= item.totalBytes &&
        item.availableBytes <= item.freeBytes &&
        item.freeBytes <= item.totalBytes &&
        item.usedBytes <= item.totalBytes &&
        item.freeBytes + item.usedBytes === item.totalBytes &&
        (item.inodes === undefined || isScalarMetric(item.inodes, "disk.inodes")),
    )
  }
  if (metric === "diskIo") {
    return isSupportedScalarMetric(value, (item) => isFiniteNonNegative(item.readWriteBytesPerSecond))
  }
  if (metric === "memory") {
    return isSupportedScalarMetric(
      value,
      (item) =>
        isNonNegativeInteger(item.availableBytes) &&
        isNonNegativeInteger(item.totalBytes) &&
        item.totalBytes > 0 &&
        isNonNegativeInteger(item.usedBytes) &&
        item.availableBytes <= item.totalBytes &&
        item.usedBytes <= item.totalBytes &&
        item.availableBytes + item.usedBytes === item.totalBytes,
    )
  }
  return isSupportedScalarMetric(
    value,
    (item) =>
      isFiniteNonNegative(item.freeBytes) &&
      isFiniteNonNegative(item.totalBytes) &&
      isFiniteNonNegative(item.usedBytes) &&
      item.freeBytes <= item.totalBytes &&
      item.usedBytes <= item.totalBytes &&
      Math.abs(item.totalBytes - item.freeBytes - item.usedBytes) <= 1,
  )
}

function parseScalarObservation(value: unknown): CanonicalHostScalarObservation | undefined {
  if (!isRecord(value) || value.schema !== HOST_SCALAR_OBSERVATION_SCHEMA || typeof value.kind !== "string") {
    return undefined
  }
  if (value.kind === "unavailable") {
    return isBoundedText(value.reason) &&
      (value.detail === undefined || (typeof value.detail === "string" && value.detail.length <= MAX_DIAGNOSTIC_CHARS))
      ? (value as CanonicalHostScalarObservation)
      : undefined
  }
  if (
    value.kind !== "available" ||
    !isFiniteNonNegative(value.observedAt) ||
    !isRecord(value.source) ||
    !isBoundedText(value.source.epoch) ||
    !isPositiveInteger(value.source.sequence) ||
    !isRecord(value.values) ||
    value.values.kind !== "host:scalars" ||
    !isFiniteNonNegative(value.values.sampleBudgetMs) ||
    !isFiniteNonNegative(value.values.sampleDurationMs) ||
    typeof value.values.sampleOverBudget !== "boolean" ||
    !isScalarMetric(value.values.cpu, "cpu") ||
    !isScalarMetric(value.values.disk, "disk") ||
    !isScalarMetric(value.values.diskIo, "diskIo") ||
    !isScalarMetric(value.values.memory, "memory") ||
    // Absent stays legal (older retained facts); present-but-malformed rejects the observation, never reads as zero.
    (value.values.runnable !== undefined && !isScalarMetric(value.values.runnable, "runnable")) ||
    (value.values.pressure !== undefined && !isScalarMetric(value.values.pressure, "pressure")) ||
    (value.values.oomKill !== undefined && !isScalarMetric(value.values.oomKill, "oomKill")) ||
    !isScalarMetric(value.values.swap, "swap")
  ) {
    return undefined
  }
  return value as CanonicalHostScalarObservation
}

function unavailable(
  sessionDir: string,
  reason: string,
  detail?: string,
): Extract<CanonicalProcessObservation, { kind: "unavailable" }> {
  return {
    diagnostic: {
      ...(detail === undefined || detail === "" ? {} : { detail: detail.slice(0, MAX_DIAGNOSTIC_CHARS) }),
      excluded: EXCLUDED_FALLBACKS,
      location: sessionDir,
      query: OBSERVATION_QUERY,
    },
    kind: "unavailable",
    reason,
    schema: PROCESS_OBSERVATION_SCHEMA,
  }
}

function scalarUnavailable(
  checkedPath: string,
  reason: string,
  detail?: string,
): Extract<CanonicalHostScalarObservation, { kind: "unavailable" }> {
  // GATE 3: blindness NAMES THE PATH IT CHECKED. The process-side `unavailable`
  // has carried `location` all along; the scalar side carried only a reason, so
  // a scalar outage could say it found nothing and never say WHERE it looked.
  // That mattered less while the location was derived in-process from a
  // variable the reader could inspect themselves. Now that the journal root is
  // INJECTED, "where did you look" is the first question a reader has, and an
  // answer that omits it sends them back to guessing — the failure this whole
  // change exists to end (@i/4-supervision/24248, @cto gate 3).
  const located = `at=${checkedPath}${detail === undefined || detail === "" ? "" : ` ${detail}`}`
  return {
    detail: located.slice(0, MAX_DIAGNOSTIC_CHARS),
    kind: "unavailable",
    reason,
    schema: HOST_SCALAR_OBSERVATION_SCHEMA,
  }
}

function mapCommandError(error: unknown): { reason: string; detail: string } {
  if (error instanceof BoundedProcessCommandError) {
    if (error.failure.kind === "timeout") {
      return { reason: "source-command-timeout", detail: error.failure.message }
    }
    if (error.failure.kind === "output-too-large") {
      return { reason: "source-output-too-large", detail: error.failure.message }
    }
    if (error.failure.kind === "settlement-failed") {
      return { reason: "source-command-settlement-failed", detail: error.failure.message }
    }
    return { reason: "source-command-failed", detail: error.failure.message }
  }
  return { reason: "source-command-failed", detail: error instanceof Error ? error.message : String(error) }
}

/** Hard failures that mean "do not re-pay multi-GB journal walks every poll". */
function isCircuitFailure(reason: string): boolean {
  return (
    reason === "source-command-timeout" ||
    reason === "source-output-too-large" ||
    reason === "source-command-settlement-failed"
  )
}

// The markers that prove hab launched this process live beside the standalone
// sanitizer that keeps them true (wire/src/daemon-environment.ts); the client
// spawn gate reads the same list (24906).
export { HAB_SESSION_MARKERS }

export function createHealthProcessSource(options: HealthProcessSourceOptions = {}): HealthProcessSource {
  const env = options.env ?? process.env
  const sessionDir = env[HAB_SESSION_DIR_ENV]?.trim()
  // THE JOURNAL ROOT, INJECTED, and deliberately not a member of the
  // `HAB_SESSION_*` family. `HAB_SESSION_DIR` answered two unrelated questions
  // — "am I hab-MANAGED" (lifecycle) and "where is the journal" (access) — and
  // the standalone sanitizer strips it for the lifecycle answer, correctly, so
  // a daemon cannot inherit hab's idle-quit and never retire. Severing journal
  // access was the side effect. Hab now derives this value through
  // `habdSessionPaths`, the same owner habmod uses to decide where to WRITE,
  // and hands it over; the consumer resolves nothing and spells no layout.
  const injectedJournalDir = env.HAB_SCALAR_JOURNAL_DIR?.trim()
  if (!sessionDir && injectedJournalDir) {
    return managedProcessSource(injectedJournalDir, options, env)
  }
  if (!sessionDir) {
    // CONTRADICTORY ENVIRONMENT. hab session markers are present and the one
    // variable this source needs is not. That is never a healthy standalone,
    // whatever put it in that state, so it is reported rather than absorbed.
    //
    // Measured 2026-09-07: the live daemon carried HAB_SESSION_HABITAT_ROOT,
    // HAB_SESSION_LAUNCH_ID and HAB_SESSION_INSTRUCTION_ANCHOR and no
    // HAB_SESSION_DIR among 84 variables, because
    // `sanitizeStandaloneDaemonEnvironment` strips it before minting a
    // standalone supervisor — CORRECTLY, so the daemon cannot inherit hab's
    // idle-quit marker and never retire. The strip is right. Reading a
    // LIFECYCLE answer as the answer to a JOURNAL-ACCESS question is the bug.
    const present = HAB_SESSION_MARKERS.filter((name) => env[name]?.trim())
    if (present.length > 0) {
      return {
        kind: "misconfigured",
        reason:
          `hab session markers are set (${present.join(", ")}) but HAB_SESSION_DIR is not, ` +
          "so this daemon is under hab and cannot locate its journal. It is NOT standalone: " +
          "standalone means no journal exists. Host scalars — disk, memory, cpu, fd-count — are " +
          "all unreadable for this one reason (@i/4-supervision/24233).",
      }
    }
    return { kind: "standalone-os" }
  }
  if (!env[HAB_SERVICE_NAME_ENV]?.trim()) return { kind: "standalone-os" }
  // The legacy path keeps its own derivation, per the precedence rule: an
  // environment that still carries `HAB_SESSION_DIR` behaves exactly as it did
  // before this change. The session name lives in ONE declaration
  // (HABD_SESSION_NAME); it leaves the moment this branch can be retired, once
  // every launcher injects.
  return managedProcessSource(join(dirname(sessionDir), HABD_SESSION_NAME), options, env)
}

/**
 * The managed source, given the controller session directory it should read.
 *
 * Taking the RESOLVED directory as a parameter is what lets the injected path
 * and the legacy path share one implementation: there is no second copy of the
 * read logic to drift, and the caller decides where the journal is.
 */
function managedProcessSource(
  controllerSessionDir: string,
  options: HealthProcessSourceOptions,
  env: NodeJS.ProcessEnv,
): HealthProcessSource {
  const stateRoot = dirname(controllerSessionDir)
  const habCli = resolveHabCli(env)
  if (!habCliAnnounced) {
    habCliAnnounced = true
    const line = { hab: habCli.announcement }
    // N2 (@cto 28657): in a landings habitat, an unset HAB_CLI_BIN IS this incident's signature, and an info line
    // can be filtered out of the wire's log. The injected case stays info: it is the expected, healthy reading.
    if (habCli.injected) log.info?.("health process source: the hab it spawns per call", line)
    else log.warn?.("health process source: the hab it spawns per call", line)
  }
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  const processCensusSkippedFor =
    options.processCensusSkippedFor === undefined ? PROCESS_CENSUS_SKIPPED_FOR : options.processCensusSkippedFor
  const now = options.now ?? Date.now
  // The load hab last reported: a poll's snapshots take their ceiling from the scalars the previous poll read. The
  // first successful scalar seeds the scale; until it lands (a cold start in a spike) the base holds, and if the circuit
  // opens first, the success that follows its window seeds it (@cto ef3f9fdb).
  let lastLoad: { readonly load1: number; readonly cores: number } | undefined
  const ceilingMs = (): number =>
    options.commandTimeoutMs ??
    (lastLoad === undefined ? SYSMON_COMMAND_TIMEOUT_MS : sysmonCommandTimeoutMs(lastLoad.load1, lastLoad.cores))
  function noteLoad(observation: CanonicalHostScalarObservation): void {
    if (observation.kind !== "available" || observation.values.cpu.kind !== "supported") return
    lastLoad = { load1: observation.values.cpu.value.loadAverage1m, cores: observation.values.cpu.value.logicalCores }
  }
  const maxOutputBytes = options.maxOutputBytes ?? SYSMON_MAX_OUTPUT_BYTES
  const circuitFailures = options.circuitFailures ?? SYSMON_CIRCUIT_FAILURES
  const circuitOpenMs = options.circuitOpenMs ?? SYSMON_CIRCUIT_OPEN_MS
  const runCommand =
    options.runCommand ??
    ((argv: readonly string[], timeoutMs: number) => runHealthProcessCommand(argv, timeoutMs, maxOutputBytes))

  // Shared across read() and readScalars(): both walk the same state-root.
  let consecutiveHardFailures = 0
  let circuitOpenUntilMs = 0

  function circuitBlocks(): string | null {
    const t = now()
    if (t < circuitOpenUntilMs) {
      return `sysmon circuit open for ${Math.max(0, circuitOpenUntilMs - t)}ms after hard failures (timeout/oversize/settlement)`
    }
    return null
  }

  function noteSuccess(): void {
    consecutiveHardFailures = 0
    circuitOpenUntilMs = 0
  }

  function noteFailure(reason: string): void {
    if (!isCircuitFailure(reason)) return
    consecutiveHardFailures += 1
    if (consecutiveHardFailures >= circuitFailures) {
      circuitOpenUntilMs = now() + circuitOpenMs
      consecutiveHardFailures = 0
    }
  }

  // ONE argv builder for both spawn sites (28657): `read` and `readScalars` differ only by `--kind scalars`. The head
  // is the resolved hab CLI, never a second literal "hab".
  function sysmonArgv(extra: readonly string[]): string[] {
    return [
      habCli.argv0,
      "sysmon",
      "snapshot",
      "--state-root",
      stateRoot,
      ...extra,
      "--max-age-ms",
      String(maxAgeMs),
      "--json",
    ]
  }

  async function invoke(
    argv: readonly string[],
  ): Promise<{ ok: true; result: BoundedProcessCommandResult } | { ok: false; reason: string; detail: string }> {
    const blocked = circuitBlocks()
    if (blocked !== null) return { ok: false, reason: "source-circuit-open", detail: blocked }
    try {
      const result = await runCommand(argv, ceilingMs())
      noteSuccess()
      return { ok: true, result }
    } catch (error) {
      const mapped = mapCommandError(error)
      noteFailure(mapped.reason)
      return { ok: false, ...mapped }
    }
  }

  const missingCliDetail = (missingCli: string): string =>
    `HAB_CLI_BIN names ${missingCli}, which does not exist; the promoted landing's hab was expected there, and no PATH fallback was taken (28657)`

  // One census line to its observation, or undefined when the line is no valid row for this run's exit status.
  // availableOk says whether that status allows an available row: exit 0 for one kind; exit 0 or 1 for --kind both,
  // whose 1 only means one of the two rows is unavailable, and each row says which (#41986).
  function processFromLine(line: string, availableOk: boolean): CanonicalProcessObservation | undefined {
    let parsed: CanonicalProcessObservation | undefined
    try {
      parsed = parseObservation(JSON.parse(line))
    } catch {
      // silent-fallback-allow: parse failure falls through to typed unavailable
      return undefined
    }
    if (parsed === undefined || !(availableOk || parsed.kind === "unavailable")) return undefined
    // diagnostic.location is the --state-root the census used (stateRoot), not the controller session dir. The
    // formatter reprints it as the manual command (@i/1-instruments/24962). hab sysmon ECHOES the RESOLVED journal dir
    // (<stateRoot>/habmod) as its own location, so a census that ran fine against <stateRoot> came back claiming the
    // wrong root and the reprint was unrunnable (one `habmod` too deep) — pin the location to the root WE invoked, the
    // only one the reprint can run (@i/4-supervision/28186).
    // The pin must not LAUNDER a location it did not expect: hab resolves `--state-root X` at X/<session>, so those
    // two are the only honest echoes. Anything else names some OTHER root, and overwriting it with ours would turn a
    // wrong-root observation into a plausible one (@cto on 28186).
    const echoed = parsed.diagnostic.location
    if (echoed !== stateRoot && echoed !== join(stateRoot, HABD_SESSION_NAME)) {
      return unavailable(
        stateRoot,
        "source-protocol-invalid",
        `census reported location ${echoed}, neither ${stateRoot} nor ${join(stateRoot, HABD_SESSION_NAME)}`,
      )
    }
    return { ...parsed, diagnostic: { ...parsed.diagnostic, location: stateRoot } }
  }

  function scalarFromLine(line: string, availableOk: boolean): CanonicalHostScalarObservation | undefined {
    let parsed: CanonicalHostScalarObservation | undefined
    try {
      parsed = parseScalarObservation(JSON.parse(line))
    } catch {
      // silent-fallback-allow: parse failure falls through to typed unavailable
      return undefined
    }
    if (parsed === undefined || !(availableOk || parsed.kind === "unavailable")) return undefined
    noteLoad(parsed)
    return parsed
  }

  function commandFailedDetail(result: BoundedProcessCommandResult): string {
    return `exit=${result.exitCode}${result.stderr.trim() === "" ? "" : ` stderr=${result.stderr.trim()}`}`
  }

  const source: Extract<HealthProcessSource, { kind: "managed" }> = {
    kind: "managed",
    async read() {
      const missingCli = missingInjectedHabCli(habCli)
      if (missingCli !== undefined) return unavailable(stateRoot, "source-cli-missing", missingCliDetail(missingCli))
      const invoked = await invoke(sysmonArgv([]))
      if (!invoked.ok) return unavailable(stateRoot, invoked.reason, invoked.detail)
      const result = invoked.result
      const lines = result.stdout.trim().split("\n").filter(Boolean)
      const line = lines.length === 1 ? lines[0] : undefined
      const observation = line === undefined ? undefined : processFromLine(line, result.exitCode === 0)
      if (observation !== undefined) return observation
      if (result.exitCode !== 0) return unavailable(stateRoot, "source-command-failed", commandFailedDetail(result))
      return unavailable(
        stateRoot,
        "source-protocol-invalid",
        "command did not emit one valid process-observation/1 row",
      )
    },
    async readScalars() {
      const missingCli = missingInjectedHabCli(habCli)
      if (missingCli !== undefined) {
        return scalarUnavailable(controllerSessionDir, "source-cli-missing", missingCliDetail(missingCli))
      }
      const invoked = await invoke(sysmonArgv(["--kind", "scalars"]))
      if (!invoked.ok) return scalarUnavailable(controllerSessionDir, invoked.reason, invoked.detail)
      const result = invoked.result
      const lines = result.stdout.trim().split("\n").filter(Boolean)
      const line = lines.length === 1 ? lines[0] : undefined
      const observation = line === undefined ? undefined : scalarFromLine(line, result.exitCode === 0)
      if (observation !== undefined) return observation
      if (result.exitCode !== 0) {
        return scalarUnavailable(controllerSessionDir, "source-command-failed", commandFailedDetail(result))
      }
      return scalarUnavailable(
        controllerSessionDir,
        "source-protocol-invalid",
        "command did not emit one valid host-scalar-observation/1 row",
      )
    },
    // #41986: the monitor needs both every tick, and two snapshots were two hab starts (~0.8 CPU-s of startup each,
    // 12 a minute). `--kind both` prints the process row, then the scalar row, from one start.
    async readBoth() {
      if (processCensusSkippedFor !== null) {
        const scalars = await source.readScalars()
        return [
          unavailable(
            stateRoot,
            "source-census-skipped",
            `process census skipped until ${processCensusSkippedFor} is cured: it answered process-attribution-unavailable on every call while costing ~1.7 CPU-s`,
          ),
          scalars,
        ] as const
      }
      const missingCli = missingInjectedHabCli(habCli)
      if (missingCli !== undefined) {
        return [
          unavailable(stateRoot, "source-cli-missing", missingCliDetail(missingCli)),
          scalarUnavailable(controllerSessionDir, "source-cli-missing", missingCliDetail(missingCli)),
        ] as const
      }
      const invoked = await invoke(sysmonArgv(["--kind", "both"]))
      if (!invoked.ok) {
        return [
          unavailable(stateRoot, invoked.reason, invoked.detail),
          scalarUnavailable(controllerSessionDir, invoked.reason, invoked.detail),
        ] as const
      }
      const result = invoked.result
      const lines = result.stdout.trim().split("\n").filter(Boolean)
      const statusAllowsAvailable = result.exitCode === 0 || result.exitCode === 1
      const [processLine, scalarLine] = lines.length === 2 ? lines : []
      const processes = processLine === undefined ? undefined : processFromLine(processLine, statusAllowsAvailable)
      const scalars = scalarLine === undefined ? undefined : scalarFromLine(scalarLine, statusAllowsAvailable)
      const failed = (row: string, at: number): { reason: string; detail: string } =>
        statusAllowsAvailable
          ? { reason: "source-protocol-invalid", detail: `command did not emit a valid ${row} row as line ${at} of 2` }
          : { reason: "source-command-failed", detail: commandFailedDetail(result) }
      const processFailure = failed("process-observation/1", 1)
      const scalarFailure = failed("host-scalar-observation/1", 2)
      return [
        processes ?? unavailable(stateRoot, processFailure.reason, processFailure.detail),
        scalars ?? scalarUnavailable(controllerSessionDir, scalarFailure.reason, scalarFailure.detail),
      ] as const
    },
  }
  return source
}

function runHealthProcessCommand(
  argv: readonly string[],
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<BoundedProcessCommandResult> {
  return runBoundedProcessCommand(argv, {
    timeoutMs,
    maxOutputBytes,
    killGraceMs: SYSMON_KILL_GRACE_MS,
    reapGraceMs: SYSMON_REAP_GRACE_MS,
    drainGraceMs: SYSMON_DRAIN_GRACE_MS,
  })
}
