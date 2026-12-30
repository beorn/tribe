/**
 * @failure hh 48603: a memory alert named the five busiest programs. On Dec 29 a reading script held 32 GB at little
 *          CPU, so the warning named everybody but the one that filled the memory.
 * @level l0
 * @consumer vendor/tribe/packages/daemon/src/lib/health-monitor-plugin.ts (evaluateAlerts)
 * @testonly none
 */
import { expect, test } from "vitest"
import {
  createAlertState,
  defaultThresholds,
  deriveProcessMetricsFromCanonical,
  deriveProcessMetricsFromSnapshot,
  evaluateAlerts,
  formatCanonicalHealthAlertForDelivery,
  type HealthMetrics,
} from "../src/lib/health-monitor-plugin.ts"
import type { CanonicalProcessObservation, ProcessObservationRow } from "../src/lib/health-process-source.ts"

const GB = 1024 ** 3
const TOTAL = 121 * GB

function row(pid: number, command: string, cpuPercent: number, rssGB: number, ownerId?: string): ProcessObservationRow {
  return {
    attribution: ownerId === undefined ? { kind: "unowned" } : { kind: "owned", ownerId, via: "env" },
    process: { command, cpuPercent, pgid: pid, pid, ppid: 1, rssBytes: rssGB * GB, startTime: "1" },
  }
}

const busy = [1, 2, 3, 4, 5, 6].map((n) => row(100 + n, `bun busy-${n}.ts`, 90 + n, 0.2, `@dev/${n}`))
const observation: Extract<CanonicalProcessObservation, { kind: "available" }> = {
  diagnostic: { excluded: [], location: "test", query: "test" },
  kind: "available",
  observedAt: 1,
  processes: [
    ...busy,
    row(200, "bun why-left.ts", 0.4, 32, "@dev/31"),
    row(201, "km daemon", 1, 6),
    row(202, "sh", 0, 0.1),
  ],
  schema: "process-observation/1",
  source: { epoch: "e", sequence: 1 },
}

function metrics(usedGB: number, from: Pick<HealthMetrics, "topMemory"> & HealthMetrics["cpu"]): HealthMetrics {
  const usedMB = usedGB * 1024
  return {
    cpu: { topProcesses: from.topProcesses },
    memory: { availableMB: 1, pressurePercent: Math.round((usedGB / 121) * 100), totalMB: 121 * 1024, usedMB },
    ...(from.topMemory === undefined ? {} : { topMemory: from.topMemory }),
    processObservation: { kind: "standalone-os" },
    scalarObservation: { kind: "standalone-os", unavailable: ["disk.bytes", "disk.inodes"] },
    timestamp: 1,
  }
}

test.each([
  ["warning", 108],
  ["critical", 118],
])("a memory %s names the largest programs by memory, with their owner and share", (severity, usedGB) => {
  const derived = deriveProcessMetricsFromCanonical(observation, 1, TOTAL)
  const alerts = evaluateAlerts(metrics(usedGB, derived), defaultThresholds(), createAlertState())
  const alert = alerts.find((one) => one.type === "memory")
  expect(alert).toMatchObject({ severity })
  expect(alert?.topOffenders.map((one) => one.pid)).toEqual([200, 201])

  const said = formatCanonicalHealthAlertForDelivery(alert!, observation)
  expect(said.message).toContain("@dev/31 via=env: pid=200 cpu=0.4% mem=26.4% argv=bun why-left.ts")
  expect([...said.attributedSessions]).toEqual(["@dev/31"])
})

test("the CPU list stays the busiest programs, and ps feeds both lists", () => {
  const derived = deriveProcessMetricsFromCanonical(observation, 1, TOTAL)
  expect(derived.topProcesses.map((one) => one.pid)).toEqual([106, 105, 104, 103, 102])
  const ps = "  10  1  10  95.0  0.1 bun busy.ts\n  11  1  11  0.2  30.0 bun large.ts\n  12  1  12  0.0  0.0 sh"
  const fromPs = deriveProcessMetricsFromSnapshot(ps, 1)
  expect(fromPs.topProcesses.map((one) => one.pid)).toEqual([10])
  expect(fromPs.topMemory.map((one) => one.pid)).toEqual([11])
})
