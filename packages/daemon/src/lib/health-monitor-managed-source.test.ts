/**
 * @failure Periodic health paths diverge, managed mode executes
 *          ps, or exact canonical attribution is discarded before delivery.
 *          Tribe still pages role absence after ownership moves to WATCH,
 *          or the retirement accidentally removes bridge checks.
 * @level   l3
 * @consumer @hab/21960-hab-sysmon S2 routing cutover; #28277 role-alarm retirement
 * @testonly none
 */

import { describe, expect, it, vi } from "vitest"
import type { TribeClientApi } from "./plugin-api.ts"
import type { SingleFlightRunner } from "./single-flight-ticker.ts"
import type {
  CanonicalHostScalarObservation,
  CanonicalProcessObservation,
  HealthProcessSource,
} from "./health-process-source.ts"
import {
  healthMonitorPlugin,
  collectFullMetrics,
  createAlertState,
  defaultThresholds,
  evaluateAlerts,
  formatCanonicalHealthAlertForDelivery,
  ownerForLockHolder,
} from "./health-monitor-plugin.ts"

const sampler = vi.hoisted(() => ({
  source: undefined as HealthProcessSource | undefined,
  runner: undefined as SingleFlightRunner | undefined,
}))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      sampler.source && String(path).includes(".git") ? false : actual.existsSync(path),
  }
})

vi.mock("./health-process-source.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./health-process-source.ts")>()
  return { ...actual, createHealthProcessSource: () => sampler.source ?? actual.createHealthProcessSource() }
})

vi.mock("./single-flight-ticker.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./single-flight-ticker.ts")>()
  return {
    ...actual,
    startSingleFlightTicker: (options: Parameters<typeof actual.startSingleFlightTicker>[0]) => {
      sampler.runner = actual.createSingleFlightRunner(options)
      return sampler.runner
    },
  }
})

function registeredSampler(): SingleFlightRunner | undefined {
  return sampler.runner
}

function observation(kind: "owned" | "unknown" = "owned"): Extract<CanonicalProcessObservation, { kind: "available" }> {
  return {
    diagnostic: {
      excluded: ["standalone-os-resample", "cross-batch-attribution", "implicit-unowned"],
      location: "/hab/session",
      query: "latest exact process census with owner attribution",
    },
    kind: "available",
    observedAt: 1_000,
    processes: [
      {
        attribution:
          kind === "owned"
            ? { kind: "owned", ownerId: "@dev/3", via: "root" }
            : {
                evidence: { ownerCount: 2, ownerIds: ["@a", "@b"], vias: ["root", "tree"] },
                kind: "unknown",
                reason: "owner-evidence-conflict",
              },
        process: {
          command: "bun worker.ts",
          cpuPercent: 91,
          pgid: 10,
          pid: 10,
          ppid: 1,
          rssBytes: 1_024,
          startTime: "linux:boot:10",
        },
      },
    ],
    schema: "process-observation/1",
    source: { epoch: "host-a", sequence: 7 },
  }
}

function managed(
  value: CanonicalProcessObservation,
  scalars: CanonicalHostScalarObservation = scalarObservation(),
): HealthProcessSource {
  const read = vi.fn(async () => value)
  const readScalars = vi.fn(async () => scalars)
  return { kind: "managed", read, readScalars, readBoth: async () => [await read(), await readScalars()] as const }
}

function scalarObservation(): Extract<CanonicalHostScalarObservation, { kind: "available" }> {
  return {
    kind: "available",
    observedAt: 1_500,
    schema: "host-scalar-observation/1",
    source: { epoch: "host-a", sequence: 8 },
    values: {
      cpu: {
        kind: "supported",
        value: { busyPercent: 25, loadAverage1m: 1.25, loadAverage5m: 1, loadAverage15m: 0.75, logicalCores: 8 },
      },
      disk: {
        kind: "supported",
        value: {
          availableBytes: 6 * 1024 ** 3,
          freeBytes: 6 * 1024 ** 3,
          inodes: { kind: "supported", value: { free: 600, total: 1_000, used: 400 } },
          path: "/tmp",
          totalBytes: 10 * 1024 ** 3,
          usedBytes: 4 * 1024 ** 3,
        },
      },
      diskIo: { kind: "supported", value: { readWriteBytesPerSecond: 2 * 1024 ** 2 } },
      kind: "host:scalars",
      memory: {
        kind: "supported",
        value: { availableBytes: 6 * 1024 ** 3, totalBytes: 10 * 1024 ** 3, usedBytes: 4 * 1024 ** 3 },
      },
      sampleBudgetMs: 250,
      sampleDurationMs: 4,
      sampleOverBudget: false,
      swap: {
        kind: "supported",
        value: { freeBytes: 924 * 1024 ** 2, totalBytes: 1024 * 1024 ** 2, usedBytes: 100 * 1024 ** 2 },
      },
    },
  }
}

function stubPeripheralCommands() {
  return vi.spyOn(Bun, "spawn").mockImplementation((argv) => {
    const command = Array.isArray(argv) ? argv[0] : ""
    const stdout =
      command === "git"
        ? "/repo branch\n"
        : command === "sh" && Array.isArray(argv) && String(argv[2]).includes("ulimit")
          ? "1024\n"
          : "0\n"
    return {
      exited: Promise.resolve(0),
      stderr: new Response("").body,
      stdout: new Response(stdout).body,
    } as unknown as ReturnType<typeof Bun.spawn>
  })
}

describe("health monitor managed process source", () => {
  it("leaves role-absence paging to WATCH without removing the third-sample bridge check (#28277)", async () => {
    // The imported ticker boundary controls cadence; its production runner still
    // invokes the actual plugin-start callback and records completed samples.
    vi.useFakeTimers()
    vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    vi.stubEnv("TRIBE_BRIDGE_LOST_OWNERS", "@chief,@cto")
    vi.stubEnv("TRIBE_BRIDGE_LOST_GRACE_SEC", "180")
    vi.stubEnv("HEALTH_REAPER_ENABLED", "0")
    const source = managed({ ...observation(), processes: [] })
    sampler.source = source
    sampler.runner = undefined
    const broadcast = vi.fn()
    const getActiveSessions = vi.fn(() => [{ name: "@cto", pid: 42, role: "member" }])
    const getSeatTransportFacts = vi.fn(() => ({
      missing: [],
      connected: new Set(["@cto"]),
      exited: new Map(),
      unreachable: new Map(),
    }))
    const api = {
      broadcast,
      send: vi.fn(),
      getActiveSessions,
      getUnreadDms: vi.fn(() => ({ count: 20, oldestTs: Date.now() - 33_000 })),
      getSeatTransportFacts,
      getExpectedMemberCount: () => 2,
    } as unknown as TribeClientApi
    // No lock walk or real subprocess can mutate the test runner's checkout.
    vi.spyOn(Bun, "spawn").mockImplementation((argv) => {
      if (!Array.isArray(argv) || argv.join(" ") !== "git worktree list") {
        throw new Error(`Unexpected sampler subprocess: ${JSON.stringify(argv)}`)
      }
      return {
        exited: Promise.resolve(0),
        stdout: new Response("/fixture branch\n").body,
        stderr: new Response("").body,
      } as unknown as ReturnType<typeof Bun.spawn>
    })
    let stop: (() => void) | undefined
    try {
      stop = healthMonitorPlugin.start(api) as () => void
      const runner = registeredSampler()
      expect(runner).toBeDefined()
      if (!runner) throw new Error("health plugin did not register its sample callback")
      for (let sample = 1; sample <= 3; sample++) {
        runner.tick()
        await runner.settled()
        expect(runner.stats()).toMatchObject({ started: sample, completed: sample, failed: 0 })
        expect(getActiveSessions).toHaveBeenCalledTimes(sample)
        expect(getSeatTransportFacts).toHaveBeenCalledTimes(sample === 3 ? 1 : 0)
      }
      if (source.kind !== "managed") throw new Error("fixture must use canonical managed reads")
      expect(source.read).toHaveBeenCalledTimes(3)
      expect(source.readScalars).toHaveBeenCalledTimes(3)
      expect(broadcast.mock.calls.filter(([, type]) => type === "health:chief-absent:critical")).toEqual([])
    } finally {
      stop?.()
      sampler.source = undefined
      sampler.runner = undefined
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      vi.useRealTimers()
    }
  })

  it("keeps the monitor running, with the reaper off and ONE page, when the CPU threshold is refused (#29561 item 4)", async () => {
    // @cto, 2026-10-15: the refusal must not throw out of start(). defaultThresholds() runs inside start(), and the
    // plugin loader DISABLES any plugin whose start throws, so a throw would have taken the disk checks, the
    // bridge-lost paging and the reaper off together, behind one log line nobody reads. Rows: "eighty", "0" and "-5"
    // each keep the plugin running, with the reaper off and one page naming the value; the readable rows live beside
    // this one in health-monitor-canonical-reaper.test.ts.
    for (const raw of ["eighty", "0", "-5"]) {
      // The refusal is deliberately loud (one log.error line BESIDE the page this row asserts), and the shared harness
      // fails any test that prints: capture console.error here rather than suppressing the log in production.
      vi.spyOn(console, "error").mockImplementation(() => {})
      vi.useFakeTimers()
      vi.stubEnv("HEALTH_REAPER_CPU_THRESHOLD", raw)
      const source = managed({ ...observation(), processes: [] })
      sampler.source = source
      sampler.runner = undefined
      const broadcast = vi.fn()
      const api = {
        broadcast,
        send: vi.fn(),
        getActiveSessions: vi.fn(() => [{ name: "@cto", pid: 42, role: "member" }]),
        getUnreadDms: vi.fn(() => ({ count: 0, oldestTs: Date.now() })),
        getSeatTransportFacts: vi.fn(() => ({
          missing: [],
          connected: new Set(["@cto"]),
          exited: new Map(),
          unreachable: new Map(),
        })),
        getExpectedMemberCount: () => 2,
      } as unknown as TribeClientApi
      vi.spyOn(Bun, "spawn").mockImplementation((argv) => {
        if (!Array.isArray(argv) || argv.join(" ") !== "git worktree list") {
          throw new Error(`Unexpected sampler subprocess: ${JSON.stringify(argv)}`)
        }
        return {
          exited: Promise.resolve(0),
          stdout: new Response("/fixture branch\n").body,
          stderr: new Response("").body,
        } as unknown as ReturnType<typeof Bun.spawn>
      })
      let stop: (() => void) | undefined
      try {
        // The plugin STARTS. A throw here is exactly the wider failure this row exists to catch.
        stop = healthMonitorPlugin.start(api) as () => void
        const runner = registeredSampler()
        expect(runner).toBeDefined()
        if (!runner) throw new Error("health plugin did not register its sample callback")
        runner.tick()
        await runner.settled()
        // Every other check still ran its tick, so the monitor is running, not disabled.
        expect(runner.stats()).toMatchObject({ completed: 1, failed: 0 })
        if (source.kind !== "managed") throw new Error("fixture must use canonical managed reads")
        expect(source.read).toHaveBeenCalledTimes(1)
        // ONE page, naming the variable, the value it held, and that the reaper is off - and it is a page (push).
        // 29572 folds this refusal onto the shared threshold page, so the topic is health:thresholds:critical now
        // rather than health:reaper:critical; it is still exactly ONE page and still a push.
        const refusedPages = broadcast.mock.calls.filter(([, topic]) => topic === "health:thresholds:critical")
        expect(refusedPages).toHaveLength(1)
        const [message, , , options] = refusedPages[0] as [string, string, undefined, { delivery?: string }]
        expect(message).toContain("HEALTH_REAPER_CPU_THRESHOLD")
        expect(message).toContain(JSON.stringify(raw))
        expect(message).toContain("process reaper")
        expect(message).toContain("is OFF")
        expect(options).toMatchObject({ delivery: "push" })
      } finally {
        stop?.()
        sampler.source = undefined
        sampler.runner = undefined
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        vi.useRealTimers()
      }
    }
  })

  it("projects the oomKill boot proof onto the scalar observation, disclosed when absent or unavailable (30427)", async () => {
    const spawn = stubPeripheralCommands()
    const base = scalarObservation()
    const proved = await collectFullMetrics(
      managed(observation(), {
        ...base,
        values: { ...base.values, oomKill: { kind: "supported", value: { bootId: "boot-1", count: 2 } } },
      }),
    )
    expect(proved.metrics.scalarObservation).toMatchObject({ boot: { id: "boot-1", kind: "proved" }, unavailable: [] })
    const unavailable = await collectFullMetrics(
      managed(observation(), {
        ...base,
        values: {
          ...base.values,
          oomKill: {
            detail: "no /proc/vmstat",
            kind: "unavailable",
            metric: "oomKill",
            platform: "darwin",
            reason: "unsupported-on-platform",
          },
        },
      }),
    )
    // Disclosed on the boot proof itself; it never joins the metrics-unavailable list that drives other alerts.
    expect(unavailable.metrics.scalarObservation).toMatchObject({
      boot: { kind: "unproved", reason: "unsupported-on-platform: no /proc/vmstat" },
      unavailable: [],
    })
    spawn.mockRestore()
  })

  it("carries CPU pressure from the same host:scalars fact, disclosed when the host has none (34311)", async () => {
    const spawn = stubPeripheralCommands()
    const base = scalarObservation()
    const withPressure = (pressure: unknown) =>
      managed(observation(), { ...base, values: { ...base.values, pressure } } as typeof base)

    const measured = await collectFullMetrics(withPressure({ kind: "supported", value: { cpuSomeAvg60Percent: 2.55 } }))
    expect(measured.metrics.cpu.cpuPressure).toEqual({ kind: "measured", someAvg60Percent: 2.55 })

    const absent = await collectFullMetrics(
      withPressure({
        detail: "/proc/pressure/cpu: ENOENT",
        kind: "unavailable",
        metric: "pressure",
        platform: "linux",
        reason: "not-reported",
      }),
    )
    expect(absent.metrics.cpu.cpuPressure).toEqual({
      kind: "absent",
      detail: "not-reported: /proc/pressure/cpu: ENOENT",
    })

    const unreadable = await collectFullMetrics(
      withPressure({ kind: "unavailable", metric: "pressure", platform: "linux", reason: "access-denied" }),
    )
    expect(unreadable.metrics.cpu.cpuPressure).toEqual({
      kind: "unreadable",
      detail: "host:scalars pressure is unavailable (access-denied)",
    })

    // An older producer that omits the metric is a host with no reading, never a zero and never silence.
    const omitted = await collectFullMetrics(managed(observation(), base))
    expect(omitted.metrics.cpu.cpuPressure).toEqual({
      kind: "absent",
      detail:
        "the host:scalars fact carries no pressure metric (a producer that predates the field, or one that declined it)",
    })
    spawn.mockRestore()
  })

  it("maps canonical host scalars and never invokes standalone OS acquisition", async () => {
    const spawn = stubPeripheralCommands()
    const osSampler = vi.fn(() => {
      throw new Error("standalone OS sampler must not run")
    })

    const result = await collectFullMetrics(managed(observation()), { collectOsMetrics: osSampler })

    expect(osSampler).not.toHaveBeenCalled()
    expect(result.metrics).toMatchObject({
      cpu: { coreCount: 8, loadAvg1m: 1.25, loadAvg5m: 1 },
      disk: {
        availableBytes: 6 * 1024 ** 3,
        freeBytes: 6 * 1024 ** 3,
        inodes: { kind: "supported", value: { free: 600, total: 1_000, used: 400 } },
        path: "/tmp",
        totalBytes: 10 * 1024 ** 3,
        usedBytes: 4 * 1024 ** 3,
      },
      memory: { availableMB: 6_144, pressurePercent: 40, swapUsedMB: 100, totalMB: 10_240, usedMB: 4_096 },
      scalarObservation: {
        boot: { kind: "unproved", reason: "oomKill absent" },
        kind: "canonical-available",
        observedAt: 1_500,
        source: { epoch: "host-a", sequence: 8 },
      },
      timestamp: 1_500,
    })
    expect(
      spawn.mock.calls.some(
        ([argv]) => Array.isArray(argv) && ["df", "iostat", "ps", "sh", "sysctl", "vm_stat"].includes(String(argv[0])),
      ),
    ).toBe(false)
    spawn.mockRestore()
  })

  it("keeps the legacy OS sampler live only for standalone mode", async () => {
    const spawn = stubPeripheralCommands()
    const osSampler = vi.fn(() => ({
      cpu: { coreCount: 4, loadAvg1m: 2, loadAvg5m: 1 },
      memory: { availableMB: 750, pressurePercent: 25, swapUsedMB: 0, totalMB: 1_000, usedMB: 250 },
      timestamp: 9_000,
    }))

    const result = await collectFullMetrics({ kind: "standalone-os" }, { collectOsMetrics: osSampler })

    expect(osSampler).toHaveBeenCalledOnce()
    expect(result.metrics).toMatchObject({
      cpu: { coreCount: 4, loadAvg1m: 2, loadAvg5m: 1 },
      memory: { availableMB: 750, pressurePercent: 25, totalMB: 1_000, usedMB: 250 },
      scalarObservation: { kind: "standalone-os" },
      timestamp: 9_000,
    })
    expect(spawn.mock.calls.some(([argv]) => Array.isArray(argv) && argv[0] === "df")).toBe(false)
    spawn.mockRestore()
  })

  it("names missing inode evidence when replaying a historical byte-only reading", async () => {
    const scalars = structuredClone(scalarObservation())
    if (scalars.values.disk.kind !== "supported") throw new Error("expected supported disk fixture")
    delete (scalars.values.disk.value as { inodes?: unknown }).inodes

    const { metrics } = await collectFullMetrics(managed(observation(), scalars))

    expect(metrics.disk).toMatchObject({ path: "/tmp", usedBytes: 4 * 1024 ** 3 })
    expect(metrics.scalarObservation).toMatchObject({ unavailable: ["disk.inodes"] })
  })

  it("treats 98 percent inodes as critical while bytes are only 62 percent used", async () => {
    const base = scalarObservation()
    if (base.values.disk.kind !== "supported") throw new Error("fixture disk must be supported")
    const scalars: CanonicalHostScalarObservation = {
      ...base,
      values: {
        ...base.values,
        disk: {
          kind: "supported",
          value: {
            ...base.values.disk.value,
            availableBytes: 38,
            freeBytes: 38,
            inodes: { kind: "supported", value: { free: 20, total: 1_000, used: 980 } },
            totalBytes: 100,
            usedBytes: 62,
          },
        },
      },
    }
    const spawn = stubPeripheralCommands()
    const { metrics } = await collectFullMetrics(managed(observation(), scalars))
    const alerts = evaluateAlerts(metrics, defaultThresholds(), createAlertState())

    expect(metrics.disk).toMatchObject({
      inodes: { kind: "supported", value: { used: 980 } },
      path: "/tmp",
      totalBytes: 100,
      usedBytes: 62,
    })
    expect(alerts).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(/\/tmp.*98% inodes.*62% bytes.*root filesystem not covered/i),
        severity: "critical",
        type: "disk",
      }),
    ])
    spawn.mockRestore()
  })

  it("keeps managed scalar unavailability explicit, with disk capacity the ONE narrow OS read", async () => {
    // AMENDED 2026-09-11 (@i/4-supervision/24233). This arm asserted that a
    // managed source with an unavailable scalar lane produced NO metric at
    // all, disk included. That is no longer the contract for disk, and the
    // change was ruled rather than drifted into: the canonical journal is
    // empty on this host, so `metrics.disk` was never populated and the 85%
    // threshold could not fire while a 61G tmpfs filled.
    //
    // The guard this arm exists for is UNCHANGED and still asserted below: the
    // standalone OS sampler must not run, and memory and cpu must stay
    // absent rather than be resampled. What is now permitted is exactly one
    // direct filesystem read for capacity, seamed here, and it dies when the
    // journal starts carrying facts — see `readDiskCapacityDirect`.
    const spawn = stubPeripheralCommands()
    const osSampler = vi.fn(() => {
      throw new Error("standalone OS sampler must not run")
    })
    const directDisk = {
      availableBytes: 1 * 1024 ** 3,
      freeBytes: 1 * 1024 ** 3,
      inodes: { kind: "unavailable" as const, metric: "disk.inodes" as const, platform: "linux", reason: "no-table" },
      path: "/tmp",
      totalBytes: 10 * 1024 ** 3,
      usedBytes: 9 * 1024 ** 3,
    }
    const unavailable: CanonicalHostScalarObservation = {
      detail: "scalar journal stale",
      kind: "unavailable",
      reason: "scalar-fact-stale",
      schema: "host-scalar-observation/1",
    }

    const result = await collectFullMetrics(managed(observation(), unavailable), {
      collectOsMetrics: osSampler,
      readDiskCapacity: () => directDisk,
    })

    expect(osSampler).not.toHaveBeenCalled()
    expect(result.metrics.cpu).toEqual({
      topProcesses: [expect.objectContaining({ command: "bun worker.ts", pid: 10 })],
    })
    expect(result.metrics.memory).toBeUndefined()
    // The narrow exception, and it is narrow: disk only, from the seam only.
    expect(result.metrics.disk).toEqual(directDisk)
    expect(result.metrics.scalarObservation).toEqual({
      detail: "scalar journal stale",
      kind: "canonical-unavailable",
      reason: "scalar-fact-stale",
    })
    expect(
      spawn.mock.calls.some(
        ([argv]) => Array.isArray(argv) && ["df", "iostat", "ps", "sh", "sysctl", "vm_stat"].includes(String(argv[0])),
      ),
    ).toBe(false)
    spawn.mockRestore()
  })

  it("uses one canonical source for ranking/counting and never spawns ps", async () => {
    const spawn = stubPeripheralCommands()
    const source = managed(observation())

    const result = await collectFullMetrics(source)

    expect(result.metrics.cpu.topProcesses).toEqual([
      expect.objectContaining({ command: "bun worker.ts", cpu: 91, pid: 10 }),
    ])
    expect(result.metrics.bunProcesses).toBe(1)
    expect(result.metrics.processObservation).toEqual({
      kind: "canonical-available",
      observedAt: 1_000,
      source: { epoch: "host-a", sequence: 7 },
    })
    expect(spawn.mock.calls.some(([argv]) => Array.isArray(argv) && argv[0] === "ps")).toBe(false)
    spawn.mockRestore()
  })

  it("keeps managed unavailability explicit in the periodic snapshot without ps fallback", async () => {
    const unavailable: CanonicalProcessObservation = {
      diagnostic: {
        detail: "journal unreadable",
        excluded: ["standalone-os-resample", "cross-batch-attribution", "implicit-unowned"],
        location: "/hab/session",
        query: "latest exact process census with owner attribution",
      },
      kind: "unavailable",
      reason: "journal-diagnostic",
      schema: "process-observation/1",
    }
    const source = managed(unavailable)
    const spawn = stubPeripheralCommands()

    const periodic = await collectFullMetrics(source)

    expect(periodic.metrics.processObservation).toMatchObject({
      diagnostic: unavailable.diagnostic,
      kind: "canonical-unavailable",
      reason: "journal-diagnostic",
    })
    expect(periodic.metrics.cpu.topProcesses).toEqual([])
    expect(spawn.mock.calls.some(([argv]) => Array.isArray(argv) && argv[0] === "ps")).toBe(false)
    spawn.mockRestore()
  })

  it("does not relabel a managed observation as standalone when unrelated peripheral probes fail", async () => {
    const spawn = vi.spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("df unavailable")
    })

    const result = await collectFullMetrics(managed(observation()))

    expect(result.processObservation.kind).toBe("available")
    expect(result.metrics.processObservation.kind).toBe("canonical-available")
    expect(result.metrics.cpu.topProcesses).toEqual([expect.objectContaining({ pid: 10 })])
    expect(spawn.mock.calls.some(([argv]) => Array.isArray(argv) && argv[0] === "ps")).toBe(false)
    spawn.mockRestore()
  })

  it("routes owned alerts and renders unknown evidence from that same observation", () => {
    const alert = {
      message: "CPU warning",
      topOffenders: [{ command: "bun worker.ts", cpu: 91, mem: 0, pid: 10 }],
      type: "cpu" as const,
    }
    expect(formatCanonicalHealthAlertForDelivery(alert, observation())).toMatchObject({
      attributedSessions: new Set(["@dev/3"]),
      hasUnattributed: false,
      message: expect.stringContaining("@dev/3 via=root"),
    })

    const unknown = formatCanonicalHealthAlertForDelivery(alert, observation("unknown"))
    expect(unknown.hasUnattributed).toBe(true)
    expect(unknown.message).toContain("owner-evidence-conflict")
    expect(unknown.message).toContain("owners=@a,@b")
    expect(unknown.message).toContain("via=root,tree")
    expect(unknown.message).toContain("/hab/session")
  })

  it("names an excluded census row as excluded, never unowned (hh 25917)", () => {
    const excludedRows = [{ command: "git super merge", detail: "invalid pgid", field: "pgid", pid: 20, value: -1 }]
    const alert = {
      message: "CPU warning",
      topOffenders: [
        { command: "git super merge", cpu: 95, mem: 0, pid: 20 },
        { command: "bun stray.ts", cpu: 90, mem: 0, pid: 30 },
      ],
      type: "cpu" as const,
    }
    const { message } = formatCanonicalHealthAlertForDelivery(alert, { ...observation(), excludedRows })
    expect(message).toContain("excluded (pgid=-1): pid=20")
    expect(message).not.toContain("unowned: pid=20")
    expect(message).toContain("unowned: pid=30")
  })

  it("does not join a freshly observed lock-holder PID to an older canonical incarnation", () => {
    expect(
      ownerForLockHolder(10, observation(), new Map([[10, 1]]), [{ name: "@dev/3", pid: 10, role: "dev" }]),
    ).toBeNull()
  })
})
