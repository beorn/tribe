/**
 * @failure Prompt hook runs over budget or is killed without being detected or paged
 * @level   l2
 * @consumer @ag/tribe/25304-nothing-reads-the-prompt-hooks-latency-log-so-a-30-s-kill-is-found-by-the-operator
 * @testonly none
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

let stdoutSpy: ReturnType<typeof vi.spyOn> | undefined
beforeEach(() => {
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
})
afterEach(() => {
  stdoutSpy?.mockRestore()
  stdoutSpy = undefined
})
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import {
  clearHookLatencyIncident,
  DEFAULT_HOOK_LATENCY_OWNER,
  formatHookLatencyReport,
  HOOK_LATENCY_EMITTER,
  HOOK_LATENCY_SUBJECT,
  nearestRank,
  pageHookLatency,
  readHookLatencyStats,
  shouldPageHookLatency,
} from "./hook-latency-reader.ts"
import {
  createHookLatencySampler,
  hookLatencyPlugin,
  parseStrictPositiveInt,
  resolveHookLogPathDetails,
} from "./hook-latency-plugin.ts"
import type { TribeClientApi } from "./plugin-api.ts"
import { openDatabase, createStatements } from "./database.ts"
import { createTribeContext } from "./context.ts"
import { sendMessage } from "./messaging.ts"
import { incidentKey } from "tribe-wire"
import { RECORD_PREVIOUS_SEGMENT_SUFFIX } from "tribe-injection-envelope"

describe("Prompt hook latency reader & paging (25304)", () => {
  let tempDir: string
  let logPath: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "hook-latency-test-"))
    logPath = join(tempDir, "injection.jsonl")
  })

  afterEach(() => {
    safeRemoveSync(tempDir, { within: tmpdir() })
  })

  test("nearestRank computes accurate percentiles", () => {
    expect(nearestRank([], 0.9)).toBeNull()
    expect(nearestRank([100], 0.9)).toBe(100)
    // 10 values: 10, 20, 30, 40, 50, 60, 70, 80, 90, 100 -> p90 is 90
    const vals = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
    expect(nearestRank(vals, 0.9)).toBe(90)
    expect(nearestRank(vals, 0.5)).toBe(50)
  })

  test("Acceptance 1 & 2: A killed hook run appears as started and never finished with session and time, and reports hourly p90, max and kill count", () => {
    const baseTime = new Date("2026-09-25T12:00:00.000Z").getTime()

    // 1. Completed run 1: 200ms
    const r1Start = JSON.stringify({
      ts: new Date(baseTime).toISOString(),
      pid: 101,
      namespace: "recall:hook:prompt",
      level: "info",
      msg: "start",
      session: "sess-completed-1",
      start_time: baseTime,
    })
    const r1End = JSON.stringify({
      ts: new Date(baseTime + 200).toISOString(),
      pid: 101,
      namespace: "recall:hook:prompt",
      level: "info",
      msg: "library ok",
      session: "sess-completed-1",
      elapsed_ms: 200,
      steps: { stdin: 5, recall: 195 },
    })

    // 2. Completed run 2: 400ms
    const r2Start = JSON.stringify({
      ts: new Date(baseTime + 1000).toISOString(),
      pid: 102,
      namespace: "recall:hook:prompt",
      level: "info",
      msg: "start",
      session: "sess-completed-2",
      start_time: baseTime + 1000,
    })
    const r2End = JSON.stringify({
      ts: new Date(baseTime + 1400).toISOString(),
      pid: 102,
      namespace: "recall:hook:prompt",
      level: "info",
      msg: "daemon ok",
      session: "sess-completed-2",
      elapsed_ms: 400,
      steps: { stdin: 5, daemon: 395 },
    })

    // 3. Killed run: started at 12:05:00, NEVER finished
    const rKilledStart = JSON.stringify({
      ts: "2026-09-25T12:05:00.000Z",
      pid: 103,
      namespace: "recall:hook:prompt",
      level: "info",
      msg: "start",
      session: "sess-killed-at-30s",
      start_time: new Date("2026-09-25T12:05:00.000Z").getTime(),
    })

    writeFileSync(logPath, [r1Start, r1End, r2Start, r2End, rKilledStart].join("\n") + "\n", "utf8")

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: new Date("2026-09-25T12:00:00.000Z").getTime(),
      windowEndMs: new Date("2026-09-25T13:00:00.000Z").getTime(),
      budgetMs: 1500,
      timeoutMs: 30_000,
    })

    // Acceptance 1: Killed hook run appears as started and never finished, with its session and time
    expect(stats.killCount).toBe(1)
    expect(stats.killedRuns).toHaveLength(1)
    expect(stats.killedRuns[0]!.session).toBe("sess-killed-at-30s")
    expect(stats.killedRuns[0]!.ts).toBe("2026-09-25T12:05:00.000Z")
    expect(stats.killedRuns[0]!.startTime).toBe(new Date("2026-09-25T12:05:00.000Z").getTime())

    // Acceptance 2 metrics: hourly p90, max, and kill count
    expect(stats.completedRuns).toBe(2)
    expect(stats.totalRuns).toBe(3)
    expect(stats.maxMs).toBe(400)
    expect(stats.p90Ms).toBe(400)

    const report = formatHookLatencyReport(stats)
    expect(report).toContain("p90=400ms")
    expect(report).toContain("max=400ms")
    expect(report).toContain("kills=1")
    expect(report).toContain("runs=3")

    // Pages the owner because killCount > 0
    expect(shouldPageHookLatency(stats, 1500)).toBe(true)

    const sent: any[] = []
    const api = {
      send: (
        recipient: string,
        content: string,
        type: string,
        beadId?: string,
        classification?: any,
        incident?: any,
      ) => {
        sent.push({ recipient, content, type, beadId, classification, incident })
      },
    } as unknown as TribeClientApi

    const observations: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
      return true
    })
    const result = pageHookLatency(api, stats, { owner: "@dev/11", budgetMs: 1500 })
    expect(result.paged).toBe(true)
    expect(sent).toHaveLength(0)
    expect(observations).toEqual([
      expect.objectContaining({
        emitter: HOOK_LATENCY_EMITTER,
        subject: HOOK_LATENCY_SUBJECT,
        condition: "hook-kill",
        state: "firing",
        owner: "@dev/11",
        summary: expect.stringContaining("kill"),
      }),
    ])
  })

  test("Acceptance 3: A seeded 10 s recall stall in a fixture produces exactly one page naming the step", () => {
    const baseTime = new Date("2026-09-25T14:00:00.000Z").getTime()

    // Normal run: 150ms
    const rNormal = [
      JSON.stringify({
        ts: new Date(baseTime).toISOString(),
        pid: 201,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "start",
        session: "sess-normal",
        start_time: baseTime,
      }),
      JSON.stringify({
        ts: new Date(baseTime + 150).toISOString(),
        pid: 201,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "library ok",
        session: "sess-normal",
        elapsed_ms: 150,
        steps: { stdin: 5, recall: 145 },
      }),
    ]

    // Seeded 10 s recall stall: 10,000ms where recall step took 9,990ms
    const rStall = [
      JSON.stringify({
        ts: new Date(baseTime + 10_000).toISOString(),
        pid: 202,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "start",
        session: "sess-stalled-recall",
        start_time: baseTime + 10_000,
      }),
      JSON.stringify({
        ts: new Date(baseTime + 20_000).toISOString(),
        pid: 202,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "library ok",
        session: "sess-stalled-recall",
        elapsed_ms: 10_000,
        steps: { stdin: 10, recall: 9_990 },
      }),
    ]

    writeFileSync(logPath, [...rNormal, ...rStall].join("\n") + "\n", "utf8")

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: baseTime,
      windowEndMs: baseTime + 3600_000,
      budgetMs: 1500, // Stated budget is 1500ms
    })

    expect(stats.completedRuns).toBe(2)
    expect(stats.killCount).toBe(0)
    expect(stats.maxMs).toBe(10_000)
    expect(stats.p90Ms).toBe(10_000)
    expect(stats.slowestStepOverall).toBe("recall")

    const sent: any[] = []
    const api = {
      send: (
        recipient: string,
        content: string,
        type: string,
        beadId?: string,
        classification?: any,
        incident?: any,
      ) => {
        sent.push({ recipient, content, type, beadId, classification, incident })
      },
    } as unknown as TribeClientApi

    const observations: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
      return true
    })
    // Execute paging
    const result = pageHookLatency(api, stats, { owner: "@dev/11", budgetMs: 1500 })

    expect(result.paged).toBe(true)
    expect(sent).toHaveLength(0)
    expect(observations).toEqual([
      expect.objectContaining({
        emitter: HOOK_LATENCY_EMITTER,
        subject: HOOK_LATENCY_SUBJECT,
        condition: "hook-budget-exceeded",
        state: "firing",
        owner: "@dev/11",
        summary: expect.stringContaining("recall"),
      }),
    ])
  })

  test("runs within budget produce no page", () => {
    const baseTime = Date.now() - 1000_000
    const lines = [
      JSON.stringify({
        ts: new Date(baseTime).toISOString(),
        pid: 301,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "start",
        session: "s1",
        start_time: baseTime,
      }),
      JSON.stringify({
        ts: new Date(baseTime + 200).toISOString(),
        pid: 301,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "library ok",
        session: "s1",
        elapsed_ms: 200,
        steps: { stdin: 5, recall: 195 },
      }),
    ]
    writeFileSync(logPath, lines.join("\n") + "\n", "utf8")

    const stats = readHookLatencyStats(logPath, { budgetMs: 1500 })
    expect(stats.p90Ms).toBe(200)
    expect(stats.killCount).toBe(0)
    expect(shouldPageHookLatency(stats, 1500)).toBe(false)

    const sent: any[] = []
    const api = {
      send: (
        recipient: string,
        content: string,
        type: string,
        beadId?: string,
        classification?: any,
        incident?: any,
      ) => {
        sent.push({ recipient, content, type, beadId, classification, incident })
      },
    } as unknown as TribeClientApi

    const result = pageHookLatency(api, stats, { owner: "@dev/11", budgetMs: 1500 })
    expect(result.paged).toBe(false)
    expect(sent).toHaveLength(0)
  })

  test("hookLatencyPlugin lifecycle and periodic tick integration", async () => {
    const baseTime = Date.now() - 500_000
    // Write 10s stall to logPath
    process.env.INJECTION_DEBUG_LOG = logPath
    const lines = [
      JSON.stringify({
        ts: new Date(baseTime).toISOString(),
        pid: 401,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "start",
        session: "s-plugin-stall",
        start_time: baseTime,
      }),
      JSON.stringify({
        ts: new Date(baseTime + 10_000).toISOString(),
        pid: 401,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "library ok",
        session: "s-plugin-stall",
        elapsed_ms: 10_000,
        steps: { stdin: 10, recall: 9_990 },
      }),
    ]
    writeFileSync(logPath, lines.join("\n") + "\n", "utf8")

    const sent: any[] = []
    const api = {
      send: (
        recipient: string,
        content: string,
        type: string,
        beadId?: string,
        classification?: any,
        incident?: any,
      ) => {
        sent.push({ recipient, content, type, beadId, classification, incident })
      },
    } as unknown as TribeClientApi

    expect(hookLatencyPlugin.name).toBe("hook-latency")
    expect(hookLatencyPlugin.available()).toBe(true)

    // Run tick directly
    const stop = hookLatencyPlugin.start(api)
    expect(typeof stop).toBe("function")

    // Dispose
    if (stop) stop()
    delete process.env.INJECTION_DEBUG_LOG
  })

  test("P3 Criteria 2 & 3: Default owner routing to @chief and subject keyed on recall:hook:prompt", () => {
    const stats: any = {
      killCount: 1,
      killedRuns: [{ session: "s1", ts: "2026-09-25T12:00:00.000Z", startTime: 1000 }],
      totalRuns: 1,
      completedRuns: 0,
      p90Ms: null,
      maxMs: null,
      budgetMs: 1500,
    }
    const sent: any[] = []
    const api = {
      send: (
        recipient: string,
        content: string,
        type: string,
        beadId?: string,
        classification?: any,
        incident?: any,
      ) => {
        sent.push({ recipient, content, type, beadId, classification, incident })
      },
    } as unknown as TribeClientApi

    const observations: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
      return true
    })

    // pageHookLatency without explicit owner/subject
    const res = pageHookLatency(api, stats)
    expect(res.paged).toBe(true)
    expect(sent).toHaveLength(0)
    expect(observations[0]).toMatchObject({
      emitter: HOOK_LATENCY_EMITTER,
      subject: HOOK_LATENCY_SUBJECT,
      condition: "hook-kill",
      state: "firing",
      owner: DEFAULT_HOOK_LATENCY_OWNER,
    })

    // clearHookLatencyIncident without explicit owner/subject
    clearHookLatencyIncident(api, "hook-kill")
    expect(sent).toHaveLength(0)
    expect(observations[1]).toMatchObject({
      emitter: HOOK_LATENCY_EMITTER,
      subject: HOOK_LATENCY_SUBJECT,
      condition: "hook-kill",
      state: "resolved",
      owner: DEFAULT_HOOK_LATENCY_OWNER,
    })
  })

  test("P3 Criteria 5: parseStrictPositiveInt validates positive integers and refuses malformed strings by name", () => {
    expect(parseStrictPositiveInt("PARAM", undefined)).toBeUndefined()
    expect(parseStrictPositiveInt("PARAM", "")).toBeUndefined()
    expect(parseStrictPositiveInt("PARAM", "   ")).toBeUndefined()

    expect(parseStrictPositiveInt("PARAM", "1")).toBe(1)
    expect(parseStrictPositiveInt("PARAM", "1500")).toBe(1500)
    expect(parseStrictPositiveInt("PARAM", "3600000")).toBe(3600000)

    // Non-positive or malformed values throw with the variable name
    expect(() => parseStrictPositiveInt("HOOK_BUDGET_MS", "0")).toThrow(/Invalid HOOK_BUDGET_MS/)
    expect(() => parseStrictPositiveInt("HOOK_BUDGET_MS", "-5")).toThrow(/Invalid HOOK_BUDGET_MS/)
    expect(() => parseStrictPositiveInt("HOOK_LATENCY_POLL_INTERVAL_MS", "abc")).toThrow(
      /Invalid HOOK_LATENCY_POLL_INTERVAL_MS.*not a positive integer/,
    )
    expect(() => parseStrictPositiveInt("HOOK_LATENCY_POLL_INTERVAL_SEC", "12.3")).toThrow(
      /Invalid HOOK_LATENCY_POLL_INTERVAL_SEC.*not a positive integer/,
    )
    expect(() => parseStrictPositiveInt("HOOK_LATENCY_POLL_INTERVAL_MS", "20 minutes")).toThrow(
      /Invalid HOOK_LATENCY_POLL_INTERVAL_MS.*not a positive integer/,
    )
  })

  test("P3 Criteria 5: hookLatencyPlugin.start refuses invalid env vars by name", () => {
    const api = {} as TribeClientApi

    process.env.HOOK_LATENCY_POLL_INTERVAL_MS = "invalid-ms"
    expect(() => hookLatencyPlugin.start(api)).toThrow(/Invalid HOOK_LATENCY_POLL_INTERVAL_MS/)
    delete process.env.HOOK_LATENCY_POLL_INTERVAL_MS

    process.env.HOOK_LATENCY_POLL_INTERVAL_SEC = "invalid-sec"
    expect(() => hookLatencyPlugin.start(api)).toThrow(/Invalid HOOK_LATENCY_POLL_INTERVAL_SEC/)
    delete process.env.HOOK_LATENCY_POLL_INTERVAL_SEC

    process.env.HOOK_BUDGET_MS = "-1"
    expect(() => hookLatencyPlugin.start(api)).toThrow(/Invalid HOOK_BUDGET_MS/)
    delete process.env.HOOK_BUDGET_MS
  })

  test("P3 Criteria 4: Missing log names path and 3 sources considered, and broadcasts health row", async () => {
    const missingPath = join(tempDir, "non-existent-log.jsonl")
    process.env.INJECTION_DEBUG_LOG = missingPath
    // The missing log is also said on the operator's console; capture it so the row can read it.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

    const details = resolveHookLogPathDetails()
    expect(details.path).toBe(missingPath)
    expect(details.sources.injectionDebugLog).toBe(missingPath)

    const broadcasts: any[] = []
    const dedupClaims = new Set<string>()
    const api = {
      claimDedup: (key: string) => {
        if (dedupClaims.has(key)) return false
        dedupClaims.add(key)
        return true
      },
      broadcast: (content: string, type: string, beadId?: string, classification?: any) => {
        broadcasts.push({ content, type, beadId, classification })
      },
    } as unknown as TribeClientApi

    const sampler = createHookLatencySampler(api)
    sampler.sample()

    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]!.type).toBe("health")
    expect(broadcasts[0]!.classification).toMatchObject({
      delivery: "pull",
      topic: "health:hook-latency:missing-log",
      summary: `Prompt hook latency log missing: ${missingPath}`,
    })
    expect(broadcasts[0]!.content).toContain(missingPath)
    expect(broadcasts[0]!.content).toContain("INJECTION_DEBUG_LOG")
    expect(broadcasts[0]!.content).toContain("LOGGILY_FILE")
    expect(broadcasts[0]!.content).toContain("default")

    expect(warn.mock.calls.flat().join(" ")).toContain(missingPath)

    // Second sample should dedup via claimDedup
    sampler.sample()
    expect(broadcasts).toHaveLength(1)
    warn.mockRestore()

    delete process.env.INJECTION_DEBUG_LOG
  })

  test("P3 Criteria 1 & 6 Witness test: Bad hour opens incident ball (active: true), good hour clears it (active: false)", async () => {
    process.env.INJECTION_DEBUG_LOG = logPath
    const sent: any[] = []
    const api = {
      send: (
        recipient: string,
        content: string,
        type: string,
        beadId?: string,
        classification?: any,
        incident?: any,
      ) => {
        sent.push({ recipient, content, type, beadId, classification, incident })
      },
      claimDedup: () => true,
      broadcast: () => {},
    } as unknown as TribeClientApi

    const sampler = createHookLatencySampler(api, {
      pollIntervalMs: 3600_000,
      budgetMs: 1500,
      owner: "@chief",
      subject: HOOK_LATENCY_SUBJECT,
    })

    // --- HOUR 1: BAD HOUR (10s stall, exceeds 1500ms budget) ---
    const hour1Base = Date.now() - 3000_000
    const hour1Lines = [
      JSON.stringify({
        ts: new Date(hour1Base).toISOString(),
        pid: 501,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "start",
        session: "sess-hour1-stall",
        start_time: hour1Base,
      }),
      JSON.stringify({
        ts: new Date(hour1Base + 10_000).toISOString(),
        pid: 501,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "library ok",
        session: "sess-hour1-stall",
        elapsed_ms: 10_000,
        steps: { stdin: 10, recall: 9_990 },
      }),
    ]
    writeFileSync(logPath, hour1Lines.join("\n") + "\n", "utf8")

    const observations: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
      return true
    })

    sampler.sample()

    // Witness: Bad hour emits firing observation for hook-budget-exceeded (plus one absent->resolved for healthy hook-kill)
    expect(sent).toHaveLength(0)
    expect(observations.filter((o) => o.condition === "hook-budget-exceeded")).toEqual([
      expect.objectContaining({
        emitter: HOOK_LATENCY_EMITTER,
        subject: HOOK_LATENCY_SUBJECT,
        condition: "hook-budget-exceeded",
        state: "firing",
        owner: "@chief",
      }),
    ])
    expect(sampler.activeConditions.has("hook-budget-exceeded")).toBe(true)

    // --- HOUR 2: GOOD HOUR (normal run, 150ms elapsed, well within 1500ms budget, 0 kills) ---
    const hour2Base = Date.now() - 500_000
    const hour2Lines = [
      JSON.stringify({
        ts: new Date(hour2Base).toISOString(),
        pid: 502,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "start",
        session: "sess-hour2-ok",
        start_time: hour2Base,
      }),
      JSON.stringify({
        ts: new Date(hour2Base + 150).toISOString(),
        pid: 502,
        namespace: "recall:hook:prompt",
        level: "info",
        msg: "library ok",
        session: "sess-hour2-ok",
        elapsed_ms: 150,
        steps: { stdin: 5, recall: 145 },
      }),
    ]
    // Overwrite with only hour 2 rows (representing the new hour's window)
    writeFileSync(logPath, hour2Lines.join("\n") + "\n", "utf8")

    sampler.sample()

    // Witness: Good hour emits resolved observation for hook-budget-exceeded
    expect(sent).toHaveLength(0)
    expect(observations.filter((o) => o.condition === "hook-budget-exceeded").map((o) => o.state)).toEqual([
      "firing",
      "resolved",
    ])
    expect(sampler.activeConditions.has("hook-budget-exceeded")).toBe(false)

    // --- HOUR 3: ANOTHER GOOD HOUR ---
    // Nothing changed, so no new observations emitted
    const countBeforeHour3 = observations.length
    sampler.sample()
    expect(observations).toHaveLength(countBeforeHour3)

    delete process.env.INJECTION_DEBUG_LOG
  })

  test("Edge-only observation lifecycle across bad -> bad -> restart -> good hours with zero SQLite incident balls", async () => {
    process.env.INJECTION_DEBUG_LOG = logPath
    const observations: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      observations.push(JSON.parse(String(chunk)) as Record<string, unknown>)
      return true
    })
    const db = openDatabase(join(tempDir, "tribe-incident.db"))
    const stmts = createStatements(db)
    const ctx = createTribeContext({
      db,
      stmts,
      sessionId: "sess-hook-latency",
      sessionRole: "watch",
      initialName: "hook-latency",
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })

    const expectedIncident = {
      emitter: HOOK_LATENCY_EMITTER,
      subject: HOOK_LATENCY_SUBJECT,
      condition: "hook-budget-exceeded",
    }
    const expectedKey = incidentKey(expectedIncident)

    const api = {
      send: (
        recipient: string,
        content: string,
        type: string,
        beadId?: string,
        classification?: any,
        incident?: any,
      ) => {
        sendMessage(ctx, recipient, content, type, beadId, undefined, "direct", classification ?? {}, { incident })
      },
      claimDedup: () => true,
      broadcast: () => {},
    } as unknown as TribeClientApi

    const sampler = createHookLatencySampler(api, {
      pollIntervalMs: 3600_000,
      budgetMs: 1500,
      owner: "@chief",
      subject: HOOK_LATENCY_SUBJECT,
    })

    // Bad hour: Seeded 10s stall (two samples -> 1 firing line for hook-budget-exceeded, 0 SQLite incident balls)
    const hour1Base = Date.now() - 3000_000
    writeFileSync(
      logPath,
      [
        JSON.stringify({
          ts: new Date(hour1Base).toISOString(),
          pid: 601,
          namespace: "recall:hook:prompt",
          level: "info",
          msg: "start",
          session: "sess-stall",
          start_time: hour1Base,
        }),
        JSON.stringify({
          ts: new Date(hour1Base + 10_000).toISOString(),
          pid: 601,
          namespace: "recall:hook:prompt",
          level: "info",
          msg: "library ok",
          session: "sess-stall",
          elapsed_ms: 10_000,
          steps: { stdin: 10, recall: 9_990 },
        }),
      ].join("\n") + "\n",
      "utf8",
    )

    sampler.sample()
    sampler.sample()
    expect(stmts.selectPendingSettlementsForRequest.all({ $request_id: expectedKey })).toHaveLength(0)
    expect(observations.filter((o) => o.condition === "hook-budget-exceeded")).toEqual([
      expect.objectContaining({ state: "firing", owner: "@chief" }),
    ])

    // Restart (brand-new sampler) + Good hour: 150ms run -> emits exactly 1 resolved line for hook-budget-exceeded,
    // then 0 on a repeat healthy sample (@cto 20262bc3).
    const restartedSampler = createHookLatencySampler(api, {
      pollIntervalMs: 3600_000,
      budgetMs: 1500,
      owner: "@chief",
      subject: HOOK_LATENCY_SUBJECT,
    })
    const hour2Base = Date.now() - 500_000
    writeFileSync(
      logPath,
      [
        JSON.stringify({
          ts: new Date(hour2Base).toISOString(),
          pid: 602,
          namespace: "recall:hook:prompt",
          level: "info",
          msg: "start",
          session: "sess-ok",
          start_time: hour2Base,
        }),
        JSON.stringify({
          ts: new Date(hour2Base + 150).toISOString(),
          pid: 602,
          namespace: "recall:hook:prompt",
          level: "info",
          msg: "library ok",
          session: "sess-ok",
          elapsed_ms: 150,
          steps: { stdin: 5, recall: 145 },
        }),
      ].join("\n") + "\n",
      "utf8",
    )

    restartedSampler.sample()
    restartedSampler.sample()
    expect(observations.filter((o) => o.condition === "hook-budget-exceeded").map((o) => o.state)).toEqual([
      "firing",
      "resolved",
    ])
    expect(stmts.selectPendingSettlementsForRequest.all({ $request_id: expectedKey })).toHaveLength(0)

    delete process.env.INJECTION_DEBUG_LOG
    db.close()
  })
})

/**
 * 27712: the hourly reading admits ONE population — a recognized terminal matched to its start — and nothing else.
 *
 * @failure A non-terminal warning is counted as a run, an unrecognized producer outcome is silently dropped (so a
 *   rename turns completions into kills), a terminal just past the hour boundary creates a false kill, an orphan
 *   timing fabricates a zero, and out-of-window steps (the 29,638 ms September specimen) contaminate the hour.
 * @level   l2 — the reader's own admission rules over real producer row shapes.
 * @consumer @ag/tribe/27712-prompt-hook-recall-fallback-over-budget-again
 */
describe("27712 terminal cohort, window boundaries and exclusions", () => {
  let tempDir: string
  let logPath: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "hook-latency-27712-"))
    logPath = join(tempDir, "injection.jsonl")
  })

  afterEach(() => {
    safeRemoveSync(tempDir, { within: tmpdir() })
    vi.restoreAllMocks()
  })

  const hookRow = (fields: Record<string, unknown>): string =>
    JSON.stringify({ namespace: "recall:hook:prompt", level: "info", ...fields })

  const startRow = (pid: number, session: string, at: number): string =>
    hookRow({ pid, session, msg: "start", start_time: at, ts: new Date(at).toISOString() })

  const terminalRow = (
    pid: number,
    session: string,
    at: number,
    msg: string,
    extra: Record<string, unknown> = {},
  ): string => hookRow({ pid, session, msg, elapsed_ms: at, ts: new Date(at).toISOString(), ...extra })

  const warnSpy = (): string[] => {
    const lines: string[] = []
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => String(a)).join(" "))
    })
    return lines
  }

  test("a terminal just after the hour boundary closes its start: no kill in H, one completion with its true elapsed in H+1", () => {
    const boundary = new Date("2026-10-05T10:00:00.000Z").getTime()
    writeFileSync(
      logPath,
      [
        startRow(401, "sess-boundary", boundary - 500),
        terminalRow(401, "sess-boundary", boundary + 400, "library ok", { elapsed_ms: 900 }),
      ].join("\n") + "\n",
      "utf8",
    )

    const thisHour = readHookLatencyStats(logPath, {
      windowStartMs: boundary - 3600_000,
      windowEndMs: boundary,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })
    expect(thisHour.killCount, "a late terminal must not read as a boundary kill").toBe(0)
    expect(thisHour.completedRuns).toBe(0)

    const nextHour = readHookLatencyStats(logPath, {
      windowStartMs: boundary,
      windowEndMs: boundary + 3600_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })
    expect(nextHour.completedRuns).toBe(1)
    expect(nextHour.maxMs, "the completion keeps the run's true elapsed, not the row delta").toBe(900)
  })

  test("a warning never closes a start, never creates a completion and never feeds the step maxima", () => {
    const t0 = new Date("2026-10-05T12:00:00.000Z").getTime()
    writeFileSync(
      logPath,
      [
        startRow(402, "sess-warned", t0),
        hookRow({ msg: "step skipped rather than waited on", elapsed_ms: 100, steps: { recall: 90 } }),
        hookRow({ msg: "index writer busy — recall enrichment skipped", elapsed_ms: 120, steps: { index: 110 } }),
      ].join("\n") + "\n",
      "utf8",
    )

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: t0 - 60_000,
      windowEndMs: t0 + 60_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })
    expect(stats.completedRuns, "warnings are inert, never a run").toBe(0)
    expect(stats.killCount, "the start stays open and times out").toBe(1)
    expect(stats.stepMaxMs, "an incidental row's steps cannot join the hour").toEqual({})
    expect(stats.slowestStepOverall).toBeNull()
  })

  test("a terminal-shaped row with an unrecognized outcome is logged by name and never admitted as a completion", () => {
    const t0 = new Date("2026-10-05T13:00:00.000Z").getTime()
    const warnings = warnSpy()
    writeFileSync(
      logPath,
      [
        startRow(403, "sess-unknown", t0),
        terminalRow(403, "sess-unknown", t0 + 800, "library degraded", { elapsed_ms: 800 }),
      ].join("\n") + "\n",
      "utf8",
    )

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: t0 - 60_000,
      windowEndMs: t0 + 60_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })
    expect(stats.completedRuns).toBe(0)
    expect(warnings.join("\n"), "a new producer terminal must be visible, not a silent kill").toContain(
      "library degraded",
    )
  })

  test("an orphan terminal without elapsed is excluded and named with path, PID and session — never a fabricated zero", () => {
    const t0 = new Date("2026-10-05T14:00:00.000Z").getTime()
    const warnings = warnSpy()
    writeFileSync(
      logPath,
      [hookRow({ pid: 404, session: "sess-orphan", msg: "library ok", ts: new Date(t0 + 100).toISOString() })].join(
        "\n",
      ) + "\n",
      "utf8",
    )

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: t0 - 60_000,
      windowEndMs: t0 + 60_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })
    expect(stats.completedRuns, "an excluded row does not silently shrink n by being counted").toBe(0)
    expect(stats.totalRuns).toBe(0)
    expect(stats.maxMs).toBeNull()
    expect(stats.avgMs).toBeNull()
    const logged = warnings.join("\n")
    expect(logged).toContain(logPath)
    expect(logged).toContain("404")
    expect(logged).toContain("sess-orphan")
  })

  test("step maxima derive only from the completed cohort: an out-of-window terminal's steps cannot contaminate the hour", () => {
    const t0 = new Date("2026-10-05T15:00:00.000Z").getTime()
    writeFileSync(
      logPath,
      [
        // The September 23 shape: a real terminal with a 29,638 ms step, far outside this hour.
        terminalRow(405, "sess-september", t0 - 24 * 3600_000, "library ok", {
          elapsed_ms: 29_638,
          steps: { recall: 29_638 },
        }),
        startRow(406, "sess-current", t0),
        terminalRow(406, "sess-current", t0 + 450, "library ok", { elapsed_ms: 450, steps: { stdin: 5, recall: 445 } }),
      ].join("\n") + "\n",
      "utf8",
    )

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: t0 - 60_000,
      windowEndMs: t0 + 60_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })
    expect(stats.completedRuns).toBe(1)
    expect(stats.stepMaxMs).toEqual({ stdin: 5, recall: 445 })
    expect(stats.slowestStepOverall).toBe("recall")
    expect(stats.maxMs).toBe(450)
  })

  test("a matched terminal without elapsed_ms uses the start-to-terminal timestamp delta", () => {
    const t0 = new Date("2026-10-05T16:00:00.000Z").getTime()
    writeFileSync(
      logPath,
      [
        startRow(407, "sess-delta", t0),
        hookRow({ pid: 407, session: "sess-delta", msg: "library ok", ts: new Date(t0 + 700).toISOString() }),
      ].join("\n") + "\n",
      "utf8",
    )

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: t0 - 60_000,
      windowEndMs: t0 + 60_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })
    expect(stats.completedRuns).toBe(1)
    expect(stats.maxMs).toBe(700)
  })
})

/**
 * 29681: the writer keeps the live record plus one previous segment (`<path>.1`, tribe-injection-envelope
 * src/debug.ts), so a rotation that lands inside the reader's window must not hide the older side of it.
 *
 * @failure A rotation moves every row into `<path>.1` while the reader reads only the live path: the hour before a
 *   cut reports no runs at all, and a start in the previous segment whose terminal is in the live one is either
 *   excluded as an orphan terminal or reported as a kill the run never was.
 * @level   l2 — the reader's window and admission rules over the two segments the writer actually produces.
 * @consumer @ag/hab/29681-every-log-writer-goes-through/bound-the-tribe-injection-record
 */
describe("29681 the record is segmented: the reader reads the previous segment with the live one", () => {
  let tempDir: string
  let logPath: string
  let previousPath: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "hook-latency-29681-segments-"))
    logPath = join(tempDir, "injection.jsonl")
    previousPath = logPath + RECORD_PREVIOUS_SEGMENT_SUFFIX
  })

  afterEach(() => {
    safeRemoveSync(tempDir, { within: tmpdir() })
    vi.restoreAllMocks()
  })

  const hookRow = (fields: Record<string, unknown>): string =>
    JSON.stringify({ namespace: "recall:hook:prompt", level: "info", ...fields })

  const startRow = (pid: number, session: string, at: number): string =>
    hookRow({ pid, session, msg: "start", start_time: at, ts: new Date(at).toISOString() })

  const terminalRow = (
    pid: number,
    session: string,
    at: number,
    msg: string,
    extra: Record<string, unknown> = {},
  ): string => hookRow({ pid, session, msg, elapsed_ms: at, ts: new Date(at).toISOString(), ...extra })

  const warnSpy = (): string[] => {
    const lines: string[] = []
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => String(a)).join(" "))
    })
    return lines
  }

  test("a window that spans a rotation reads both segments: the previous segment's completions are not lost", () => {
    const t0 = new Date("2026-10-05T18:00:00.000Z").getTime()
    // Rows the writer had already rotated out of the live file, before the cut.
    writeFileSync(
      previousPath,
      [
        startRow(501, "sess-before-the-cut", t0),
        terminalRow(501, "sess-before-the-cut", t0 + 300, "library ok", { elapsed_ms: 300 }),
      ].join("\n") + "\n",
      "utf8",
    )
    // Rows written after the cut, in the new live segment.
    writeFileSync(
      logPath,
      [
        startRow(502, "sess-after-the-cut", t0 + 1000),
        terminalRow(502, "sess-after-the-cut", t0 + 1400, "library ok", { elapsed_ms: 400 }),
      ].join("\n") + "\n",
      "utf8",
    )

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: t0 - 60_000,
      windowEndMs: t0 + 60_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })

    expect(stats.completedRuns, "one hour's two runs, split by the cut, are still two runs").toBe(2)
    expect(stats.killCount, "neither run was killed; the cut is not a kill").toBe(0)
    expect(stats.maxMs).toBe(400)
    expect(stats.stepMaxMs).toEqual({})
  })

  test("a start in the previous segment closed by a terminal in the live one is a completion, never an orphan", () => {
    const t0 = new Date("2026-10-05T19:00:00.000Z").getTime()
    const warnings = warnSpy()
    writeFileSync(previousPath, startRow(503, "sess-across-the-seam", t0) + "\n", "utf8")
    writeFileSync(
      logPath,
      terminalRow(503, "sess-across-the-seam", t0 + 900, "library ok", { elapsed_ms: 900 }) + "\n",
      "utf8",
    )

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: t0 - 60_000,
      windowEndMs: t0 + 60_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })

    expect(stats.completedRuns, "the run finishes across the seam and is one completion").toBe(1)
    expect(stats.killCount, "its start is closed, so it is never a timeout kill").toBe(0)
    expect(stats.maxMs).toBe(900)
    expect(warnings.join("\n"), "a seam the reader covers is not an excluded orphan").not.toContain(
      "excluded terminal with no matching start",
    )
  })

  test("a previous segment that cannot be read is named, and the live segment still answers the window", () => {
    const t0 = new Date("2026-10-05T20:00:00.000Z").getTime()
    const warnings = warnSpy()
    // A readable live segment, and a previous segment that exists but cannot be read as a record at all.
    mkdirSync(previousPath)
    writeFileSync(
      logPath,
      [
        startRow(504, "sess-live-only", t0),
        terminalRow(504, "sess-live-only", t0 + 250, "library ok", { elapsed_ms: 250 }),
      ].join("\n") + "\n",
      "utf8",
    )

    const stats = readHookLatencyStats(logPath, {
      windowStartMs: t0 - 60_000,
      windowEndMs: t0 + 60_000,
      budgetMs: 1500,
      timeoutMs: 30_000,
    })

    expect(stats.completedRuns, "an unreadable segment must not zero the segment that did read").toBe(1)
    expect(warnings.join("\n"), "an unreadable segment is named, never silently read as empty").toContain(previousPath)
  })
})
