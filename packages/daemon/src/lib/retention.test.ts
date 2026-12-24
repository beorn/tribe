/**
 * Journal retention (@cto journal-retention) — see retention.ts's module
 * header for the full design rationale. This file proves:
 *
 *   - config parsing / window math (resolveRetentionConfig)
 *   - archive-move correctness, including across the messages/messages_archive
 *     union queries a ball's content resolves through (@km/tribe/22844)
 *   - archive-delete ships inert by default (no env vars -> zero deletions)
 *   - archive-delete NEVER removes a row an open pending_request still needs
 *   - archive-delete NEVER removes a row a live cursor (mailbox_cursors /
 *     sessions.last_inbox_pull_seq) has not yet passed
 *   - every phase is LIMIT-bounded per tick, never a full-table pass
 */

import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { connect } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { assertSingleStatement } from "@bearly/sqlite"
import { getLogLevel, setLogLevel } from "loggily"
import { createScope } from "tribe-wire"

import { createTribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { sendMessage } from "./messaging.ts"
import { resolveRetentionConfig, runRetentionSweep, type RetentionConfig } from "./retention.ts"
import { handleToolCall, readAttentionProjection, type HandlerOpts } from "./handlers.ts"
import { cleanupOldData, continueCleanupDrain } from "./session.ts"
import { createBaseTribe } from "./compose/base.ts"
import { DEFAULT_RECONNECT_GRACE_MS, withClientRegistry } from "./compose/with-client-registry.ts"
import { withSocketServer } from "./compose/with-socket-server.ts"
import { withRuntime } from "./compose/with-runtime.ts"

const DAY = 24 * 60 * 60 * 1000

describe("resolveRetentionConfig", () => {
  it("defaults to a generous always-on archive window and an off-by-default delete window", () => {
    const config = resolveRetentionConfig({})
    expect(config).toEqual({
      archiveWindowMs: 14 * DAY,
      deleteWindowMs: 90 * DAY,
      deleteEnabled: false,
      batchSize: 500,
      exportDir: undefined,
      liveWindowMs: 7 * DAY,
    })
  })

  it("reads every knob from its own env var", () => {
    const config = resolveRetentionConfig({
      TRIBE_RETENTION_ARCHIVE_WINDOW_MS: String(3 * DAY),
      TRIBE_RETENTION_DELETE_WINDOW_MS: String(30 * DAY),
      TRIBE_RETENTION_DELETE_ENABLED: "1",
      TRIBE_RETENTION_BATCH_SIZE: "50",
      TRIBE_RETENTION_EXPORT_DIR: "/var/exports/tribe",
      TRIBE_RETENTION_LIVE_WINDOW_MS: String(2 * DAY),
    })
    expect(config).toEqual({
      archiveWindowMs: 3 * DAY,
      deleteWindowMs: 30 * DAY,
      deleteEnabled: true,
      batchSize: 50,
      exportDir: "/var/exports/tribe",
      liveWindowMs: 2 * DAY,
    })
  })

  it("fails loud when the live window undercuts the daemon's own cursor-staleness warning (21757)", () => {
    // A seat the cadence facts still call merely late (30 minutes) must never
    // be treated as dormant by retention; the check refuses, never clamps.
    expect(() => resolveRetentionConfig({ TRIBE_RETENTION_LIVE_WINDOW_MS: String(60_000) })).toThrow(
      /TRIBE_RETENTION_LIVE_WINDOW_MS=60000 is shorter than the cursor-staleness warning/u,
    )
    expect(resolveRetentionConfig({ TRIBE_RETENTION_LIVE_WINDOW_MS: String(30 * 60 * 1000) }).liveWindowMs).toBe(
      30 * 60 * 1000,
    )
  })

  it.each(["1", "true", "TRUE", "on", "yes"])("treats %j as delete-enabled", (raw) => {
    expect(resolveRetentionConfig({ TRIBE_RETENTION_DELETE_ENABLED: raw }).deleteEnabled).toBe(true)
  })

  it.each(["0", "false", "off", "no", undefined])("treats %j as delete-disabled", (raw) => {
    const env = raw === undefined ? {} : { TRIBE_RETENTION_DELETE_ENABLED: raw }
    expect(resolveRetentionConfig(env).deleteEnabled).toBe(false)
  })

  it("fails loud on an unparseable window instead of silently coercing to NaN", () => {
    expect(() => resolveRetentionConfig({ TRIBE_RETENTION_ARCHIVE_WINDOW_MS: "not-a-number" })).toThrow(
      /TRIBE_RETENTION_ARCHIVE_WINDOW_MS/,
    )
    expect(() => resolveRetentionConfig({ TRIBE_RETENTION_DELETE_WINDOW_MS: "-5" })).toThrow(
      /TRIBE_RETENTION_DELETE_WINDOW_MS/,
    )
    expect(() => resolveRetentionConfig({ TRIBE_RETENTION_BATCH_SIZE: "0" })).toThrow(/TRIBE_RETENTION_BATCH_SIZE/)
  })

  it("fails loud on an unparseable delete-enabled flag", () => {
    expect(() => resolveRetentionConfig({ TRIBE_RETENTION_DELETE_ENABLED: "maybe" })).toThrow(
      /TRIBE_RETENTION_DELETE_ENABLED/,
    )
  })
})

describe("journal retention sweep", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "retention-"))
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function setup() {
    const db = openDatabase(join(tmpDir, "tribe.db"))
    const stmts = createStatements(db)
    return { db, stmts }
  }

  function makeContext(db: ReturnType<typeof openDatabase>, stmts: TribeStatements, initialName = "@fable/1") {
    return createTribeContext({
      db,
      stmts,
      sessionId: `sess-${initialName.slice(1).replaceAll("/", "-")}`,
      sessionRole: "member",
      initialName,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
  }

  function setMessageTs(db: ReturnType<typeof openDatabase>, id: string, ts: number): void {
    db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(ts, id)
  }

  /** Insert a row directly into messages_archive with full control over
   *  ts/seq/recipient — batch and cursor-floor tests need many precisely
   *  aged, precisely sequenced rows that would be slow and indirect to build
   *  by sending + archiving real messages one at a time. */
  function insertArchived(
    db: ReturnType<typeof openDatabase>,
    o: {
      id: string
      seq: number
      ts: number
      recipient?: string
      sender?: string
      type?: string
      ref?: string
      archivedAt?: number
    },
  ): void {
    db.prepare(
      `INSERT INTO messages_archive
        (seq, id, type, sender, recipient, kind, content, ref, ts, delivery, archived_at)
       VALUES (?, ?, ?, ?, ?, 'direct', 'body', ?, ?, 'push', ?)`,
    ).run(
      o.seq,
      o.id,
      o.type ?? "notify",
      o.sender ?? "@sender",
      o.recipient ?? "@chief",
      o.ref ?? null,
      o.ts,
      o.archivedAt ?? Date.now(),
    )
  }

  function archivedIds(db: ReturnType<typeof openDatabase>): string[] {
    return (db.prepare("SELECT id FROM messages_archive ORDER BY seq ASC").all() as Array<{ id: string }>).map(
      (r) => r.id,
    )
  }

  function liveIds(db: ReturnType<typeof openDatabase>): string[] {
    return (db.prepare("SELECT id FROM messages ORDER BY rowid ASC").all() as Array<{ id: string }>).map((r) => r.id)
  }

  const enabledConfig = (overrides: Partial<RetentionConfig> = {}): RetentionConfig => ({
    archiveWindowMs: 14 * DAY,
    deleteWindowMs: 90 * DAY,
    deleteEnabled: true,
    batchSize: 500,
    liveWindowMs: 7 * DAY,
    ...overrides,
  })

  // @failure Startup retention archives the journal before the socket binds,
  // runs on the fleet's reconnect burst instead of after the startup reconnect
  // grace (33937: a ~6.7 s block at listen), runs twice or after disposal,
  // the initial sweep replaces/duplicates the existing six-hour cadence,
  // startup ignores min(configured batchSize, 500), or a failed bind escapes
  // run() before the daemon's own handler disposes it.
  // @level l2
  // @consumer The daemon's real socket/runtime lifecycle and journal history.
  it.each([
    ["listening", 2, "grace-after-bind"],
    ["listening", 600, "grace-after-bind"],
    ["listening", 600, "grace-before-bind"],
    ["listening", 600, "disposed-in-grace"],
    ["failed", 600, "grace-after-bind"],
  ] as const)(
    "33749/33937: %s startup preserves retention lifecycle and caps startup batch at min(%i, 500) (%s)",
    async (binding, configuredBatchSize, order) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
      const prevArchiveWindow = process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS
      const prevBatchSize = process.env.TRIBE_RETENTION_BATCH_SIZE
      process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS = String(3 * DAY)
      process.env.TRIBE_RETENTION_BATCH_SIZE = String(configuredBatchSize)
      vi.stubEnv("TRIBE_RETENTION_DELETE_ENABLED", "1")
      const { db, stmts } = setup()
      const scope = createScope("retention-after-listen")
      const ctx = makeContext(db, stmts)
      const seed = () => {
        const sent = sendMessage(ctx, "@chief", "retained startup history", "notify")
        setMessageTs(db, sent.id, Date.now() - 20 * DAY)
        return sent.id
      }
      const initial = seed()
      // Seed 1,120 rows aged 5d: younger than cleanupOldData's 7d window (so
      // cleanupOldData leaves them in messages) and older than retention's 3d
      // archiveWindowMs (so only runRetentionSweep's batchSize moves them).
      const retentionOnlyTotal = 1_120
      const retentionOnlyTs = Date.now() - 5 * DAY
      db.transaction(() => {
        const insert = db.prepare(
          `INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery)
           VALUES (?, 'notify', '@fable/1', '@chief', 'direct', 'retention-batch-row', ?, 'push')`,
        )
        for (let i = 0; i < retentionOnlyTotal; i += 1) {
          insert.run(`retention-only-${i}`, retentionOnlyTs + i)
        }
      })()
      const countRetentionOnlyLive = (): number =>
        (
          db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id LIKE 'retention-only-%'").get() as {
            n: number
          }
        ).n
      const countRetentionOnlyArchived = (): number =>
        (
          db.prepare("SELECT COUNT(*) AS n FROM messages_archive WHERE id LIKE 'retention-only-%'").get() as {
            n: number
          }
        ).n
      // The sweep now runs after the drain's first real event-loop turn (33937
      // @cto ordering), so counts after a timer advance need one immediate.
      const flushYield = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))

      let runSettled: Promise<"resolved" | "rejected"> | undefined
      let secondRun: Promise<"resolved" | "rejected"> | undefined
      try {
        const registryShape = withClientRegistry()(createBaseTribe({ scope }))
        const socketShape = withSocketServer()({
          ...registryShape,
          config: {
            socketPath: binding === "failed" ? join(tmpDir, "missing", "runtime.sock") : join(tmpDir, "runtime.sock"),
            inheritFd: null,
          },
          broadcast: { log: () => {} },
        } as never)
        const subject = withRuntime({
          plugins: [],
          buildPluginApi: () => ({}) as never,
          publishActivePluginNames: () => {},
          publishStopPlugins: () => {},
          publishShutdown: () => {},
        })({ ...socketShape, db, stmts, daemonCtx: ctx } as never)
        runSettled = subject.run().then(
          () => "resolved" as const,
          () => "rejected" as const,
        )
        // A repeated run() must not run startup retention twice (the batch counts below prove once).
        secondRun = subject.run().then(
          () => "resolved" as const,
          () => "rejected" as const,
        )
        // The grace timer may fire before the listen callback: retention must still wait for listen.
        if (order === "grace-before-bind") vi.advanceTimersByTime(DEFAULT_RECONNECT_GRACE_MS)

        if (binding === "failed") {
          // The real socket fails with ENOENT; daemon-run owns its diagnostic,
          // root-scope disposal and exit. Runtime must not race that handler.
          await expect(socketShape.socket.binding).rejects.toMatchObject({ code: "ENOENT" })
          expect(await runSettled).toBe("resolved")
          vi.advanceTimersByTime(DEFAULT_RECONNECT_GRACE_MS)
          expect(liveIds(db)).toContain(initial)
          expect(archivedIds(db)).not.toContain(initial)
          expect(countRetentionOnlyLive()).toBe(retentionOnlyTotal)
          expect(countRetentionOnlyArchived()).toBe(0)
          return
        }

        // The real listen callback has not run in this synchronous turn.
        expect(liveIds(db)).toContain(initial)
        await expect(socketShape.socket.binding).resolves.toBe("listening")
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (order !== "grace-before-bind") {
          // Inside the reconnect grace the socket accepts a real client while retention has not run.
          const client = connect(join(tmpDir, "runtime.sock"))
          await new Promise<void>((resolve, reject) => {
            client.once("connect", resolve)
            client.once("error", reject)
          })
          client.destroy()
          expect(liveIds(db)).toContain(initial)
          expect(countRetentionOnlyArchived()).toBe(0)
          if (order === "disposed-in-grace") {
            await scope[Symbol.asyncDispose]()
            vi.advanceTimersByTime(DEFAULT_RECONNECT_GRACE_MS)
            expect(liveIds(db)).toContain(initial)
            expect(countRetentionOnlyArchived()).toBe(0)
            return
          }
          vi.advanceTimersByTime(DEFAULT_RECONNECT_GRACE_MS - 1_000)
          expect(liveIds(db)).toContain(initial)
          vi.advanceTimersByTime(1_000)
        }
        expect(liveIds(db)).not.toContain(initial)
        expect(archivedIds(db)).toContain(initial)
        expect(vi.getTimerCount()).toBe(1)

        if (order === "grace-after-bind") {
          // 33937 (@cto dba4bdab): the seven-day batch above committed in the
          // timer callback's synchronous turn, but the expensive retention
          // sweep has NOT run yet — it sits behind the drain's first yield to
          // the event loop, so socket I/O gets its turn first.
          expect(countRetentionOnlyArchived()).toBe(0)
          expect(countRetentionOnlyLive()).toBe(retentionOnlyTotal)
        }
        await flushYield()

        // Startup caps batchSize at min(configuredBatchSize, 500).
        const expectedStartupBatch = Math.min(configuredBatchSize, 500)
        expect(countRetentionOnlyArchived()).toBe(expectedStartupBatch)
        expect(countRetentionOnlyLive()).toBe(retentionOnlyTotal - expectedStartupBatch)

        const later = seed()
        const eightDays = db.prepare(
          `INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery)
           VALUES (?, 'notify', '@fable/1', '@chief', 'direct', 'seven-day-row', ?, 'push')`,
        )
        for (let i = 0; i < 600; i += 1) eightDays.run(`eight-days-${i}`, Date.now() - 8 * DAY + i)
        // The six-hour cadence counts from composition; the grace already advanced is part of it.
        vi.advanceTimersByTime(6 * 60 * 60 * 1000 - DEFAULT_RECONNECT_GRACE_MS - 1)
        expect(liveIds(db)).toContain(later)
        vi.advanceTimersByTime(1)
        expect(liveIds(db)).not.toContain(later)
        expect(archivedIds(db)).toContain(later)
        expect(
          archivedIds(db).filter((id) => id === later || id.startsWith("eight-days-")),
          "the tick's seven-day move takes the capped step",
        ).toHaveLength(expectedStartupBatch)
        db.run("DELETE FROM messages WHERE id LIKE 'eight-days-%'")
        await flushYield()
        expect(countRetentionOnlyArchived(), "the sweep yields after one capped step").toBe(expectedStartupBatch * 2)
        await flushYield()
        // The periodic tick uses the full declared configuredBatchSize.
        const expectedAfterTick = expectedStartupBatch + configuredBatchSize
        expect(countRetentionOnlyArchived()).toBe(expectedAfterTick)
        expect(countRetentionOnlyLive()).toBe(retentionOnlyTotal - expectedAfterTick)

        for (let i = 0; i < 700; i += 1)
          insertArchived(db, { id: `old-${i}`, seq: 9_000 + i, ts: Date.now() - 100 * DAY })
        await flushYield()
        vi.advanceTimersByTime(6 * 60 * 60 * 1000)
        await flushYield()
        await flushYield()
        expect(
          archivedIds(db).filter((id) => id.startsWith("old-")),
          "a full delete step alone keeps the sweep going",
        ).toHaveLength(700 - configuredBatchSize)
      } finally {
        vi.unstubAllEnvs()
        if (prevArchiveWindow === undefined) delete process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS
        else process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS = prevArchiveWindow
        if (prevBatchSize === undefined) delete process.env.TRIBE_RETENTION_BATCH_SIZE
        else process.env.TRIBE_RETENTION_BATCH_SIZE = prevBatchSize
        await scope[Symbol.asyncDispose]()
        await runSettled
        await secondRun
        db.close()
        vi.useRealTimers()
      }
    },
  )

  // @failure The retention sweep runs in the same synchronous turn as the
  // seven-day batch (starving socket I/O at the fleet reconnect burst), a
  // periodic tick stacks another sweep while the startup drain is still
  // in flight, or a shutdown that lands during the drain's yield still lets
  // the sweep or one more seven-day batch run.
  // @level l2
  // @consumer The daemon's real socket/runtime lifecycle and journal history.
  // 42308 (2026-12-08 07:48 PST, the Tribe daemon stalled 20-30 s reading ~1.5 GB): the archive-delete candidates
  // were ordered by seq, so the read walked idx_messages_archive_seq testing ts on every table row and, whenever fewer
  // rows were eligible than the LIMIT, went to the end of the index: every archived row. Ordered by ts, the read is the
  // idx_messages_archive_ts range below the cutoff and nothing past it.
  it("42308: the archive-delete candidates are read over the ts index, oldest first, never walking the newer rows", () => {
    const { db, stmts } = setup()
    const now = Date.now()
    const cutoff = now - 90 * DAY
    // The old rows' seqs interleave newer ones, as an archive-move backlog leaves them; most rows are recent.
    insertArchived(db, { id: "old-b", seq: 50, ts: cutoff - 2 * DAY })
    insertArchived(db, { id: "old-a", seq: 900, ts: cutoff - 3 * DAY })
    insertArchived(db, { id: "old-c", seq: 10, ts: cutoff - 1 * DAY })
    for (let seq = 100; seq < 400; seq += 1) insertArchived(db, { id: `new-${String(seq)}`, seq, ts: now - DAY })
    const params = { $cutoff: cutoff, $cursor_floor: Number.MAX_SAFE_INTEGER, $limit: 500 }
    for (const statement of [stmts.selectArchiveRowsForExport, stmts.selectArchiveDeleteBatch]) {
      const plan = (
        db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${statement.toString()}`)).all(params as never) as Array<{
          parent: number
          detail: string
        }>
      )
        .filter((row) => row.parent === 0)
        .map((row) => row.detail)
      expect(plan[0], "the outer read is the ts range below the cutoff").toBe(
        "SEARCH a USING INDEX idx_messages_archive_ts (ts<?)",
      )
      expect(plan.join("\n")).not.toMatch(/idx_messages_archive_seq|SCAN a\b/)
      const ids = (statement.all(params as never) as Array<{ id: string }>).map((row) => row.id)
      expect(ids, "fewer eligible than the limit: exactly the old rows, oldest first").toEqual([
        "old-a",
        "old-b",
        "old-c",
      ])
    }
    db.close()
  })

  it("33937: the sweep waits for a yield and a mid-drain tick is skipped", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
    const prevArchiveWindow = process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS
    const prevBatchSize = process.env.TRIBE_RETENTION_BATCH_SIZE
    process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS = String(3 * DAY)
    process.env.TRIBE_RETENTION_BATCH_SIZE = "500"
    const { db, stmts } = setup()
    const scope = createScope("retention-sweep-ordering")
    const ctx = makeContext(db, stmts)
    const flushYield = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))
    const retentionOnlyTotal = 1_120
    const retentionOnlyTs = Date.now() - 5 * DAY
    db.transaction(() => {
      const insert = db.prepare(
        `INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery)
         VALUES (?, 'notify', '@fable/1', '@chief', 'direct', 'retention-batch-row', ?, 'push')`,
      )
      for (let i = 0; i < retentionOnlyTotal; i += 1) insert.run(`ordering-${i}`, retentionOnlyTs + i)
    })()
    const countArchived = (): number =>
      (
        db.prepare("SELECT COUNT(*) AS n FROM messages_archive WHERE id LIKE 'ordering-%'").get() as {
          n: number
        }
      ).n
    let runSettled: Promise<"resolved" | "rejected"> | undefined
    try {
      const registryShape = withClientRegistry()(createBaseTribe({ scope }))
      const socketShape = withSocketServer()({
        ...registryShape,
        config: { socketPath: join(tmpDir, "runtime.sock"), inheritFd: null },
        broadcast: { log: () => {} },
      } as never)
      const subject = withRuntime({
        plugins: [],
        buildPluginApi: () => ({}) as never,
        publishActivePluginNames: () => {},
        publishStopPlugins: () => {},
        publishShutdown: () => {},
      })({ ...socketShape, db, stmts, daemonCtx: ctx } as never)
      runSettled = subject.run().then(
        () => "resolved" as const,
        () => "rejected" as const,
      )
      await expect(socketShape.socket.binding).resolves.toBe("listening")
      await flushYield()

      // The grace elapsed: the startup seven-day batch commits in the timer
      // callback's synchronous turn, the sweep does not.
      vi.advanceTimersByTime(DEFAULT_RECONNECT_GRACE_MS)
      expect(countArchived()).toBe(0)
      // A six-hour tick fires while the drain still holds the one-in-flight
      // guard: skipped outright, not stacked behind the startup sweep.
      vi.advanceTimersByTime(6 * 60 * 60 * 1000 - DEFAULT_RECONNECT_GRACE_MS - 1)
      expect(countArchived()).toBe(0)
      vi.advanceTimersByTime(1)
      expect(countArchived()).toBe(0)
      // One yield: only the startup sweep runs (startup cap = min(500, 500)).
      await flushYield()
      expect(countArchived()).toBe(500)
    } finally {
      if (prevArchiveWindow === undefined) delete process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS
      else process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS = prevArchiveWindow
      if (prevBatchSize === undefined) delete process.env.TRIBE_RETENTION_BATCH_SIZE
      else process.env.TRIBE_RETENTION_BATCH_SIZE = prevBatchSize
      await scope[Symbol.asyncDispose]()
      await runSettled
      db.close()
      vi.useRealTimers()
    }
  })

  it("33937: a shutdown that lands in the drain's yield skips the sweep", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
    const prevArchiveWindow = process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS
    const prevBatchSize = process.env.TRIBE_RETENTION_BATCH_SIZE
    process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS = String(3 * DAY)
    process.env.TRIBE_RETENTION_BATCH_SIZE = "500"
    const { db, stmts } = setup()
    const scope = createScope("retention-sweep-shutdown")
    const ctx = makeContext(db, stmts)
    const flushYield = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))
    // The real composition disposes async resources (socket close, db close)
    // before the scope's abort defer runs (LIFO). Model one, so this proves the
    // synchronous shutdown latch — not a same-tick abort — is what stops the sweep.
    scope.defer(() => new Promise<void>((resolve) => setImmediate(resolve)))
    db.transaction(() => {
      const insert = db.prepare(
        `INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery)
         VALUES (?, 'notify', '@fable/1', '@chief', 'direct', 'retention-batch-row', ?, 'push')`,
      )
      for (let i = 0; i < 1_120; i += 1) insert.run(`ordering-${i}`, Date.now() - 5 * DAY + i)
    })()
    const countArchived = (): number =>
      (
        db.prepare("SELECT COUNT(*) AS n FROM messages_archive WHERE id LIKE 'ordering-%'").get() as {
          n: number
        }
      ).n
    let runSettled2: Promise<"resolved" | "rejected"> | undefined
    try {
      const registryShape = withClientRegistry()(createBaseTribe({ scope }))
      const socketShape = withSocketServer()({
        ...registryShape,
        config: { socketPath: join(tmpDir, "runtime2.sock"), inheritFd: null },
        broadcast: { log: () => {} },
      } as never)
      const subject2 = withRuntime({
        plugins: [],
        buildPluginApi: () => ({}) as never,
        publishActivePluginNames: () => {},
        publishStopPlugins: () => {},
        publishShutdown: () => {},
      })({
        ...socketShape,
        db,
        stmts,
        daemonCtx: ctx,
        idleQuit: { stop: () => {} },
        dispatcher: { shutdown: () => {}, beginShutdown: () => {} },
      } as never)
      runSettled2 = subject2.run().then(
        () => "resolved" as const,
        () => "rejected" as const,
      )
      await expect(socketShape.socket.binding).resolves.toBe("listening")
      await flushYield()
      vi.advanceTimersByTime(DEFAULT_RECONNECT_GRACE_MS)
      expect(countArchived()).toBe(0)
      subject2.runtime.shutdown()
      await flushYield()
      expect(countArchived()).toBe(0)
    } finally {
      if (prevArchiveWindow === undefined) delete process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS
      else process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS = prevArchiveWindow
      if (prevBatchSize === undefined) delete process.env.TRIBE_RETENTION_BATCH_SIZE
      else process.env.TRIBE_RETENTION_BATCH_SIZE = prevBatchSize
      await scope[Symbol.asyncDispose]()
      await runSettled2
      db.close()
      vi.useRealTimers()
    }
  })

  it("33937: a stop during the seven-day continuation's yield stops before the next batch", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
    const prevArchiveWindow = process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS
    const prevBatchSize = process.env.TRIBE_RETENTION_BATCH_SIZE
    // A 14-day sweep window makes runRetention inert for eight-day rows, so the
    // only batches here are cleanupOldData's seven-day move and its continuation.
    process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS = String(14 * DAY)
    process.env.TRIBE_RETENTION_BATCH_SIZE = "500"
    const { db, stmts } = setup()
    const scope = createScope("retention-continuation-stop")
    const ctx = makeContext(db, stmts)
    const flushYield = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))
    // Park scope abort behind an async disposer (as real socket/db teardown
    // does), so the drain must see the synchronous stop latch, not the signal.
    let releaseDisposer!: () => void
    const disposing = new Promise<void>((resolve) => {
      releaseDisposer = resolve
    })
    scope.defer(() => disposing)
    db.transaction(() => {
      const insert = db.prepare(
        `INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery)
         VALUES (?, 'notify', '@fable/1', '@chief', 'direct', 'retention-batch-row', ?, 'push')`,
      )
      for (let i = 0; i < 1_120; i += 1) insert.run(`ordering-${i}`, Date.now() - 8 * DAY + i)
    })()
    const countArchived = (): number =>
      (
        db.prepare("SELECT COUNT(*) AS n FROM messages_archive WHERE id LIKE 'ordering-%'").get() as {
          n: number
        }
      ).n
    let runSettled: Promise<"resolved" | "rejected"> | undefined
    try {
      const registryShape = withClientRegistry()(createBaseTribe({ scope }))
      const socketShape = withSocketServer()({
        ...registryShape,
        config: { socketPath: join(tmpDir, "runtime3.sock"), inheritFd: null },
        broadcast: { log: () => {} },
      } as never)
      const subject = withRuntime({
        plugins: [],
        buildPluginApi: () => ({}) as never,
        publishActivePluginNames: () => {},
        publishStopPlugins: () => {},
        publishShutdown: () => {},
      })({
        ...socketShape,
        db,
        stmts,
        daemonCtx: ctx,
        idleQuit: { stop: () => {} },
        dispatcher: { shutdown: () => {}, beginShutdown: () => {} },
      } as never)
      runSettled = subject.run().then(
        () => "resolved" as const,
        () => "rejected" as const,
      )
      await expect(socketShape.socket.binding).resolves.toBe("listening")
      await flushYield()
      vi.advanceTimersByTime(DEFAULT_RECONNECT_GRACE_MS)
      // The capped seven-day first batch committed synchronously; 620 rows remain.
      expect(countArchived()).toBe(500)
      // The drain's own yield, then continueCleanupDrain's pre-batch yield.
      await flushYield()
      expect(countArchived()).toBe(500)
      subject.runtime.shutdown()
      // Abort is still parked behind the async disposer.
      expect(scope.signal.aborted).toBe(false)
      await flushYield()
      // The continuation stops at its yield: no second batch after the stop began.
      expect(countArchived()).toBe(500)
    } finally {
      releaseDisposer()
      if (prevArchiveWindow === undefined) delete process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS
      else process.env.TRIBE_RETENTION_ARCHIVE_WINDOW_MS = prevArchiveWindow
      if (prevBatchSize === undefined) delete process.env.TRIBE_RETENTION_BATCH_SIZE
      else process.env.TRIBE_RETENTION_BATCH_SIZE = prevBatchSize
      await scope[Symbol.asyncDispose]()
      await runSettled
      db.close()
      vi.useRealTimers()
    }
  })

  // -------------------------------------------------------------------
  // Archive-move phase
  // -------------------------------------------------------------------

  describe("archive-move phase", () => {
    /**
     * @failure Archiving silently turns a claimed sender into the daemon's
     *          voice or drops incident identity and other message facts.
     * @level l1
     * @consumer Tribe journal history and incident recipients after retention
     *
     * 26936 requires every message column through both existing movers. The
     * selected-field tests miss retention's omitted sender_authority column.
     */
    it.each(["prepared", "bounded"] as const)("%s archive preserves the complete message row", (mover) => {
      const { db, stmts } = setup()
      const now = 2_000_000_000_000
      try {
        db.prepare(`INSERT INTO messages
          (id, type, sender, recipient, kind, content, bead_id, ref, ts, delivery,
            topic, room_id, request, reply, correlated_reply_requester, summary,
            session_id, attention_required, wakes_owner, sender_authority)
          VALUES ('complete-row', 'request', '@sender', '@chief', 'direct', 'body',
            'bead', 'reference', ?, 'pull', 'topic', 'room', 'request-id', 'reply-id',
            '@requester', 'condition', 'sender-session', 1, 1, 'claimed')`).run(now - 20 * DAY)
        const liveColumns = (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map(
          (column) => column.name,
        )
        if (liveColumns.includes("is_incident")) {
          db.prepare("UPDATE messages SET is_incident=1 WHERE id='complete-row'").run()
        }
        const before = db.prepare("SELECT * FROM messages WHERE id='complete-row'").get() as Record<string, unknown>
        const archiveColumns = (db.prepare("PRAGMA table_info(messages_archive)").all() as Array<{ name: string }>).map(
          (column) => column.name,
        )
        expect(
          archiveColumns
            .filter((column) => column !== "archived_at")
            .map((column) => (column === "seq" ? "rowid" : column))
            .sort(),
        ).toEqual([...liveColumns].sort())

        if (mover === "prepared") {
          stmts.archiveExpiredMessages.run({ $cutoff: now - 14 * DAY, $archived_at: now, $live_cutoff: now - 7 * DAY })
        } else {
          const result = runRetentionSweep(db, stmts, enabledConfig({ deleteEnabled: false }), now)
          expect(result.archiveMove.moved).toBe(1)
          expect(liveIds(db)).toEqual([])
        }
        const archived = db.prepare("SELECT * FROM messages_archive WHERE id='complete-row'").get() as Record<
          string,
          unknown
        >
        const { rowid, ...payload } = before
        expect(archived).toEqual({ ...payload, seq: rowid, archived_at: now })
        expect(archived.is_incident).toBe(1)
      } finally {
        db.close()
      }
    })

    it("moves a live message older than the archive window into messages_archive", () => {
      const { db, stmts } = setup()
      try {
        const ctx = makeContext(db, stmts)
        const sent = sendMessage(ctx, "@chief", "old enough to archive", "notify")
        setMessageTs(db, sent.id, Date.now() - 20 * DAY)

        const result = runRetentionSweep(db, stmts, enabledConfig({ archiveWindowMs: 14 * DAY }))

        expect(result.archiveMove.moved).toBe(1)
        expect(liveIds(db)).toEqual([])
        expect(archivedIds(db)).toEqual([sent.id])
        const archived = db
          .prepare("SELECT content, sender, recipient FROM messages_archive WHERE id = ?")
          .get(sent.id) as { content: string; sender: string; recipient: string }
        expect(archived).toMatchObject({ content: "old enough to archive", sender: "@fable/1", recipient: "@chief" })
      } finally {
        db.close()
      }
    })

    it("preserves provenance and explicit attention for an archived tracked broadcast", () => {
      const { db, stmts } = setup()
      try {
        const ctx = makeContext(db, stmts)
        const sent = sendMessage(
          ctx,
          "*",
          "archived attention broadcast",
          "notify",
          undefined,
          undefined,
          "broadcast",
          { summary: "archived attention broadcast", attentionRequired: true },
          { request: "archived-attention-broadcast", owners: ["@chief"], fanout: "all" },
        )
        setMessageTs(db, sent.id, Date.now() - 20 * DAY)

        const result = runRetentionSweep(db, stmts, enabledConfig({ archiveWindowMs: 14 * DAY }))

        expect(result.archiveMove.moved).toBe(1)
        expect(
          db.prepare("SELECT attention_required, session_id FROM messages_archive WHERE id = ?").get(sent.id),
        ).toEqual({ attention_required: 1, session_id: "sess-fable-1" })
        expect(stmts.selectAttention.all({ $name: "@chief" })).toEqual([
          expect.objectContaining({ id: sent.id, content: "archived attention broadcast", attention_required: 1 }),
        ])
      } finally {
        db.close()
      }
    })

    it("an archived legacy incident row keeps its wakes_owner stamp (25662 P4)", () => {
      const { db, stmts } = setup()
      try {
        const ctx = makeContext(db, stmts, "daemon")
        const oldTs = Date.now() - 20 * DAY
        const opened = sendMessage(ctx, "@chief", "@dev/3's tribe bridge is lost (body)", "health:bridge-lost")
        const repeat = sendMessage(ctx, "@chief", "@dev/3's tribe bridge is lost (body)", "health:bridge-lost")
        db.prepare("UPDATE messages SET ts = ?, is_incident = 1, wakes_owner = 1 WHERE id = ?").run(oldTs, opened.id)
        db.prepare("UPDATE messages SET ts = ?, is_incident = 1, wakes_owner = 0 WHERE id = ?").run(oldTs, repeat.id)

        const result = runRetentionSweep(db, stmts, enabledConfig({ archiveWindowMs: 14 * DAY }))

        expect(result.archiveMove.moved).toBe(2)
        const archived = (id: string) => db.prepare("SELECT wakes_owner FROM messages_archive WHERE id = ?").get(id)
        expect(archived(opened.id)).toEqual({ wakes_owner: 1 })
        expect(archived(repeat.id)).toEqual({ wakes_owner: 0 })
      } finally {
        db.close()
      }
    })

    it("leaves a message younger than the archive window in the live table", () => {
      const { db, stmts } = setup()
      try {
        const ctx = makeContext(db, stmts)
        const sent = sendMessage(ctx, "@chief", "fresh", "notify")
        setMessageTs(db, sent.id, Date.now() - 2 * DAY)

        const result = runRetentionSweep(db, stmts, enabledConfig({ archiveWindowMs: 14 * DAY }))

        expect(result.archiveMove.moved).toBe(0)
        expect(liveIds(db)).toEqual([sent.id])
        expect(archivedIds(db)).toEqual([])
      } finally {
        db.close()
      }
    })

    it("preserves a ball's question body across the union query after a batched archive-move (@km/tribe/22844)", () => {
      const { db, stmts } = setup()
      try {
        const sender = makeContext(db, stmts, "@fable/1")
        const body = "Archived-by-retention question whose ball is still active."
        sendMessage(
          sender,
          "@chief",
          body,
          "request",
          undefined,
          undefined,
          "direct",
          { summary: "archived active question" },
          { request: "archived-active-question" },
        )
        const msgRow = db.prepare("SELECT ts, id FROM messages WHERE request = 'archived-active-question'").get() as {
          ts: number
          id: string
        }
        setMessageTs(db, msgRow.id, Date.now() - 20 * DAY)

        runRetentionSweep(db, stmts, enabledConfig({ archiveWindowMs: 14 * DAY }))
        expect(archivedIds(db)).toContain(msgRow.id)

        const pending = stmts.selectAllPendingRequestsWithContent.all() as Array<{
          request_id: string
          content: string | null
        }>
        expect(pending).toEqual([expect.objectContaining({ request_id: "archived-active-question", content: body })])
      } finally {
        db.close()
      }
    })

    it("bounds one sweep tick to batchSize and drains the rest on the next tick", () => {
      const { db, stmts } = setup()
      try {
        const now = Date.now()
        const ctx = makeContext(db, stmts)
        const officer = makeContext(db, stmts, "@officer")
        // Seed a live recipient's protected unread actionable at the oldest timestamp
        // so it sits at the head of idx_messages_ts (ts < cutoff) and must be skipped
        // on every tick while eligible rows behind it drain.
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at)
           VALUES ('@live', 0, ?, ?)`,
        ).run(now - 1 * DAY, now - 1 * DAY)
        const protectedVerdict = sendMessage(officer, "@live", "protected unread verdict", "verdict")
        setMessageTs(db, protectedVerdict.id, now - 40 * DAY)

        // 12 eligible rows with out-of-order timestamps relative to insertion (rowid)
        // order and equal-time ties: higher rowids have older timestamps (30d) than
        // lower rowids (20d), and four rows tie at 25d (tie-broken by rowid ASC).
        const relativeAgesDays = [20, 22, 25, 25, 18, 30, 25, 16, 28, 25, 32, 19]
        const seeded: Array<{ id: string; rowid: number; ts: number }> = []
        for (let i = 0; i < relativeAgesDays.length; i += 1) {
          const sent = sendMessage(ctx, "@chief", `msg-${i}`, "notify")
          const ts = now - (relativeAgesDays[i] ?? 20) * DAY
          setMessageTs(db, sent.id, ts)
          const row = db.prepare("SELECT rowid FROM messages WHERE id = ?").get(sent.id) as { rowid: number }
          seeded.push({ id: sent.id, rowid: row.rowid, ts })
        }
        const expectedAgeOrderIds = [...seeded].sort((a, b) => a.ts - b.ts || a.rowid - b.rowid).map((r) => r.id)

        const config = enabledConfig({ archiveWindowMs: 14 * DAY, batchSize: 5, deleteEnabled: false })
        const first = runRetentionSweep(db, stmts, config, now)
        expect(first.archiveMove.candidates).toBe(5)
        expect(first.archiveMove.moved).toBe(5)
        expect(liveIds(db)).toHaveLength(1 + 7)
        expect(liveIds(db)).toContain(protectedVerdict.id)
        expect(archivedIds(db).sort()).toEqual(expectedAgeOrderIds.slice(0, 5).sort())

        const second = runRetentionSweep(db, stmts, config, now)
        expect(second.archiveMove.moved).toBe(5)
        expect(liveIds(db)).toHaveLength(1 + 2)
        expect(liveIds(db)).toContain(protectedVerdict.id)
        expect(archivedIds(db).sort()).toEqual(expectedAgeOrderIds.slice(0, 10).sort())

        const third = runRetentionSweep(db, stmts, config, now)
        expect(third.archiveMove.moved).toBe(2)
        expect(liveIds(db)).toEqual([protectedVerdict.id])
        expect(archivedIds(db)).toHaveLength(12)
        expect(archivedIds(db).sort()).toEqual(expectedAgeOrderIds.sort())
        // Selecting by (ts ASC, rowid ASC) must not alter stored seq in messages_archive:
        // archiveMoveBatch preserves each message's original rowid as messages_archive.seq.
        const archivedSeqById = new Map(
          (db.prepare("SELECT id, seq FROM messages_archive").all() as Array<{ id: string; seq: number }>).map((r) => [
            r.id,
            r.seq,
          ]),
        )
        for (const row of seeded) {
          expect(archivedSeqById.get(row.id)).toBe(row.rowid)
        }
      } finally {
        db.close()
      }
    })

    it("coexists with the existing session.ts cleanupOldData archive-move without duplication or error", () => {
      const { db, stmts } = setup()
      try {
        const ctx = makeContext(db, stmts)
        const sent = sendMessage(ctx, "@chief", "already archived by the existing mechanism", "notify")
        setMessageTs(db, sent.id, Date.now() - 20 * DAY)

        // Simulate the existing unbounded cleanupOldData archive-move having
        // already moved this row (session.ts, untouched by this change).
        const cutoff = Date.now() - 7 * DAY
        const liveCutoff = Date.now() - 7 * DAY
        stmts.archiveExpiredMessages.run({ $cutoff: cutoff, $archived_at: Date.now(), $live_cutoff: liveCutoff })
        stmts.deleteExpiredMessages.run({ $cutoff: cutoff, $live_cutoff: liveCutoff })
        expect(archivedIds(db)).toEqual([sent.id])
        expect(liveIds(db)).toEqual([])

        // This module's own batched archive-move must find nothing to do
        // (idempotent INSERT OR IGNORE, and the row is already gone from the
        // live table it selects candidates from) and must not error.
        const result = runRetentionSweep(db, stmts, enabledConfig({ archiveWindowMs: 14 * DAY }))
        expect(result.archiveMove.moved).toBe(0)
        expect(archivedIds(db)).toEqual([sent.id])
      } finally {
        db.close()
      }
    })
  })

  // -------------------------------------------------------------------
  // Archive-delete phase — default-off proof
  // -------------------------------------------------------------------

  describe("archive-delete phase — default-off", () => {
    it("deletes nothing when deleteEnabled is false, even for clearly-eligible rows", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "ancient-1", seq: 1, ts: Date.now() - 200 * DAY })
        insertArchived(db, { id: "ancient-2", seq: 2, ts: Date.now() - 200 * DAY })

        const config = resolveRetentionConfig({}) // real defaults: deleteEnabled=false
        const result = runRetentionSweep(db, stmts, config)

        expect(result.archiveDelete).toMatchObject({ enabled: false, deleted: 0 })
        expect(archivedIds(db).sort()).toEqual(["ancient-1", "ancient-2"])
      } finally {
        db.close()
      }
    })

    it("still reports enabled:false when explicitly configured off", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "ancient", seq: 1, ts: Date.now() - 200 * DAY })
        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteEnabled: false }))
        expect(result.archiveDelete.enabled).toBe(false)
        expect(result.archiveDelete.deleted).toBe(0)
        expect(archivedIds(db)).toEqual(["ancient"])
      } finally {
        db.close()
      }
    })
  })

  // -------------------------------------------------------------------
  // Archive-delete phase — open-ball exclusion (explicitly required)
  // -------------------------------------------------------------------

  describe("archive-delete phase — open-ball exclusion", () => {
    it("an old-but-open pending request's archived row survives a sweep that deletes its unreferenced peer", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "owed-msg", seq: 1, ts: Date.now() - 200 * DAY })
        insertArchived(db, { id: "unreferenced-msg", seq: 2, ts: Date.now() - 200 * DAY })
        stmts.openPendingRequest.run({
          $request_id: "still-open",
          $recipient: "@chief",
          $sender: "@fable/1",
          $opened_at: Date.now() - 200 * DAY,
          $expires_at: null,
          $message_id: "owed-msg",
          $fanout: "first",
        })
        const config = enabledConfig({ deleteWindowMs: 90 * DAY })
        const result = runRetentionSweep(db, stmts, config)

        expect(archivedIds(db)).toEqual(["owed-msg"])
        expect(result.archiveDelete.deleted).toBe(1)
        expect(result.archiveDelete.excludedByPending).toBe(1)
        // The ball itself is untouched — still open, still resolvable.
        const pending = stmts.selectPendingForRecipientWithContent.all({ $recipient: "@chief" }) as Array<{
          request_id: string
          content: string | null
        }>
        expect(pending).toEqual([expect.objectContaining({ request_id: "still-open", content: "body" })])
      } finally {
        db.close()
      }
    })

    it("deletes the previously-protected row once its ball closes", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "owed-msg", seq: 1, ts: Date.now() - 200 * DAY })
        stmts.openPendingRequest.run({
          $request_id: "closing-soon",
          $recipient: "@chief",
          $sender: "@fable/1",
          $opened_at: Date.now() - 200 * DAY,
          $expires_at: null,
          $message_id: "owed-msg",
          $fanout: "first",
        })
        const config = enabledConfig({ deleteWindowMs: 90 * DAY })

        const first = runRetentionSweep(db, stmts, config)
        expect(first.archiveDelete.deleted).toBe(0)
        expect(archivedIds(db)).toEqual(["owed-msg"])

        stmts.closePendingRequest.run({ $request_id: "closing-soon", $recipient: "@chief" })
        const second = runRetentionSweep(db, stmts, config)
        expect(second.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db)).toEqual([])
      } finally {
        db.close()
      }
    })
  })

  // -------------------------------------------------------------------
  // Archive-delete phase — live-cursor exclusion
  // -------------------------------------------------------------------

  describe("archive-delete phase — live-cursor exclusion", () => {
    it("protects a row a recipient's actionable mailbox cursor has not passed yet", () => {
      const { db, stmts } = setup()
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      try {
        insertArchived(db, { id: "unread-msg", seq: 100, ts: Date.now() - 200 * DAY, recipient: "@chief" })
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at)
           VALUES ('@chief', 50, ?)
           ON CONFLICT(recipient) DO UPDATE SET last_actionable_seq = 50`,
        ).run(Date.now())

        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

        expect(result.archiveDelete.deleted).toBe(0)
        expect(result.archiveDelete.excludedByCursor).toBe(1)
        expect(result.archiveDelete.cursorFloor).toBe(50)
        expect(archivedIds(db)).toEqual(["unread-msg"])
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.stringContaining("cursor floor 50 is set by the mailbox cursor of @chief"),
        )
      } finally {
        warnSpy.mockRestore()
        db.close()
      }
    })

    it("allows deletion once the mailbox cursor advances past the row's seq", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "now-read-msg", seq: 100, ts: Date.now() - 200 * DAY, recipient: "@chief" })
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at) VALUES ('@chief', 150, ?)`,
        ).run(Date.now())

        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

        expect(result.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db)).toEqual([])
      } finally {
        db.close()
      }
    })

    it("protects a row via the ambient sessions.last_inbox_pull_seq floor", () => {
      const { db, stmts } = setup()
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      try {
        insertArchived(db, { id: "broadcast-msg", seq: 100, ts: Date.now() - 200 * DAY, recipient: "*" })
        db.prepare(
          `INSERT INTO sessions (id, name, role, domains, pid, started_at, updated_at, last_inbox_pull_seq)
           VALUES ('sess-lagging', '@agent/lagging', 'member', '[]', 1, ?, ?, 10)`,
        ).run(Date.now(), Date.now())

        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

        expect(result.archiveDelete.deleted).toBe(0)
        expect(result.archiveDelete.excludedByCursor).toBe(1)
        expect(result.archiveDelete.cursorFloor).toBe(10)
        expect(archivedIds(db)).toEqual(["broadcast-msg"])
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.stringContaining("cursor floor 10 is set by the session cursor of @agent/lagging"),
        )
      } finally {
        warnSpy.mockRestore()
        db.close()
      }
    })

    it("imposes no cursor constraint at all on a database with no cursor rows", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "no-cursors-anywhere", seq: 1, ts: Date.now() - 200 * DAY })

        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

        expect(result.archiveDelete.cursorFloor).toBe(Number.MAX_SAFE_INTEGER)
        expect(result.archiveDelete.deleted).toBe(1)
      } finally {
        db.close()
      }
    })

    // F3 (@cto 2026-10-11): a cursor that has NEVER advanced is not a
    // position. 0 means the reader has acknowledged nothing, and `seq <= 0`
    // admits no archived row, so one such LIVE reader used to pin the
    // fleet-wide floor at 0 and void retention forever.

    it("ignores a LIVE mailbox cursor that has never advanced (a 0 is not a position)", () => {
      const { db, stmts } = setup()
      const prevLevel = getLogLevel()
      setLogLevel("info")
      const infoSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        insertArchived(db, { id: "probe-row", seq: 100, ts: Date.now() - 200 * DAY, recipient: "@probe/28571" })
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at)
           VALUES ('@probe/28571', 0, ?, ?)`,
        ).run(Date.now(), Date.now())

        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

        expect(result.archiveDelete.cursorFloor).toBe(Number.MAX_SAFE_INTEGER)
        expect(result.archiveDelete.excludedByCursor).toBe(0)
        expect(result.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db)).toEqual([])
        const ignoredLines = infoSpy.mock.calls
          .map((call) => call.map((arg) => String(arg)).join(" "))
          .filter((line) => line.includes("never-advanced"))
        expect(ignoredLines).toHaveLength(1)
        expect(ignoredLines[0]).toContain("ignored 1 never-advanced (0) cursor(s): mailbox:@probe/28571")
      } finally {
        infoSpy.mockRestore()
        setLogLevel(prevLevel)
        db.close()
      }
    })

    // F3 (@cto 2026-10-11), the second diagnostic: the floor must say WHAT it
    // set aside. Ignoring a 0 cursor is only safe if the exclusion is
    // attributable from the log — otherwise a fleet whose cursors all sit at
    // 0 is indistinguishable from a fleet that has no zero cursors.
    it("names the never-advanced cursors the floor ignored, with the count", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "probe-row-2", seq: 100, ts: Date.now() - 200 * DAY, recipient: "@probe/28571" })
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at)
           VALUES ('@probe/28571', 0, ?, ?)`,
        ).run(Date.now(), Date.now())
        db.prepare(
          `INSERT INTO sessions (id, name, role, domains, pid, started_at, updated_at, last_inbox_pull_seq)
           VALUES ('sess-zero', '@agent/zero', 'member', '[]', 1, ?, ?, 0)`,
        ).run(Date.now(), Date.now())

        const prevLevel = getLogLevel()
        setLogLevel("info")
        const infoSpy = vi.spyOn(console, "error").mockImplementation(() => {})
        const ignoredLines = () =>
          infoSpy.mock.calls
            .map((call) => call.map((arg) => String(arg)).join(" "))
            .filter((line) => line.includes("never-advanced"))
        try {
          const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

          // Both zero cursors set no floor, so nothing is held back...
          expect(result.archiveDelete.cursorFloor).toBe(Number.MAX_SAFE_INTEGER)
          expect(result.archiveDelete.deleted).toBe(1)

          // ...and the line names both families with the count.
          expect(ignoredLines()).toHaveLength(1)
          expect(ignoredLines()[0]).toContain("2 never-advanced")
          expect(ignoredLines()[0]).toContain("mailbox:@probe/28571")
          expect(ignoredLines()[0]).toContain("session:@agent/zero")
        } finally {
          infoSpy.mockRestore()
          setLogLevel(prevLevel)
        }
      } finally {
        db.close()
      }
    })

    it("still pins rows at or above a LIVE reader stuck at a low NONZERO cursor, and names it once", () => {
      const { db, stmts } = setup()
      try {
        // seq 5 is at the floor (deletable); seq 6 is above it (protected).
        insertArchived(db, { id: "at-floor", seq: 5, ts: Date.now() - 200 * DAY, recipient: "@chief" })
        insertArchived(db, { id: "above-floor", seq: 6, ts: Date.now() - 200 * DAY, recipient: "@chief" })
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at)
           VALUES ('@dev/stuck', 5, ?, ?)`,
        ).run(Date.now(), Date.now())

        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
        const floorLines = () =>
          warnSpy.mock.calls
            .map((call) => call.map((arg) => String(arg)).join(" "))
            .filter((line) => line.includes("cursor floor"))
        try {
          const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))
          expect(result.archiveDelete.cursorFloor).toBe(5)
          expect(result.archiveDelete.excludedByCursor).toBe(1)
          expect(result.archiveDelete.deleted).toBe(1)
          expect(archivedIds(db)).toEqual(["above-floor"])

          // The setter is named, with its cursor value and last read.
          expect(floorLines()).toHaveLength(1)
          expect(floorLines()[0]).toContain("@dev/stuck")
          expect(floorLines()[0]).toContain("5")

          // Rate-limited: the same stuck setter does not log again next tick.
          runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))
          expect(floorLines()).toHaveLength(1)
        } finally {
          warnSpy.mockRestore()
        }
      } finally {
        db.close()
      }
    })

    it("leaves DORMANT readers unchanged: an old cursor holds nothing, zero or not", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "dormant-protected", seq: 100, ts: Date.now() - 200 * DAY, recipient: "@chief" })
        const longAgo = Date.now() - 30 * DAY
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at)
           VALUES ('@dormant/zero', 0, ?, ?), ('@dormant/low', 5, ?, ?)`,
        ).run(longAgo, longAgo, longAgo, longAgo)

        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

        expect(result.archiveDelete.cursorFloor).toBe(Number.MAX_SAFE_INTEGER)
        expect(result.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db)).toEqual([])
      } finally {
        db.close()
      }
    })

    it("applies the never-advanced rule to the sessions inbox-pull family too", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "broadcast-6", seq: 6, ts: Date.now() - 200 * DAY, recipient: "*" })
        const now = Date.now()
        db.prepare(
          `INSERT INTO sessions (id, name, role, domains, pid, started_at, updated_at, last_inbox_pull_seq)
           VALUES ('sess-zero', '@agent/zero', 'member', '[]', 1, ?, ?, 0),
                  ('sess-stuck', '@agent/stuck', 'member', '[]', 1, ?, ?, 5)`,
        ).run(now, now, now, now)

        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
        try {
          const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

          // The 0 session does not pin; the one stuck at 5 does, and is named.
          expect(result.archiveDelete.cursorFloor).toBe(5)
          expect(result.archiveDelete.deleted).toBe(0)
          expect(archivedIds(db)).toEqual(["broadcast-6"])
          const floorLines = warnSpy.mock.calls
            .map((call) => call.map((arg) => String(arg)).join(" "))
            .filter((line) => line.includes("cursor floor"))
          expect(floorLines.some((line) => line.includes("@agent/stuck"))).toBe(true)
        } finally {
          warnSpy.mockRestore()
        }
      } finally {
        db.close()
      }
    })
  })

  // -------------------------------------------------------------------
  // Archive-delete phase — batch bounding
  // -------------------------------------------------------------------

  describe("archive-delete phase — batch bounding", () => {
    it("deletes at most batchSize rows per tick and reports the true eligible total", () => {
      const { db, stmts } = setup()
      try {
        for (let i = 0; i < 9; i += 1) {
          insertArchived(db, { id: `bulk-${i}`, seq: i + 1, ts: Date.now() - 200 * DAY })
        }
        const config = enabledConfig({ deleteWindowMs: 90 * DAY, batchSize: 4 })

        const first = runRetentionSweep(db, stmts, config)
        expect(first.archiveDelete.deleted).toBe(4)
        expect(first.archiveDelete.eligibleByAge).toBe(9) // not batch-capped — the true count
        expect(archivedIds(db)).toHaveLength(5)

        const second = runRetentionSweep(db, stmts, config)
        expect(second.archiveDelete.deleted).toBe(4)
        expect(archivedIds(db)).toHaveLength(1)

        const third = runRetentionSweep(db, stmts, config)
        expect(third.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db)).toHaveLength(0)
      } finally {
        db.close()
      }
    })
  })

  // -------------------------------------------------------------------
  // Archive-delete phase — diagnostics accounting (backs the debug/info logs)
  // -------------------------------------------------------------------

  describe("archive-delete phase — diagnostics accounting", () => {
    it("counts eligible/excluded/deleted correctly across a mixed batch", () => {
      const { db, stmts } = setup()
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      try {
        // Deletable: old, unreferenced, below the cursor floor.
        insertArchived(db, { id: "deletable", seq: 10, ts: Date.now() - 200 * DAY, recipient: "@chief" })
        // Pending-excluded: old, but an open ball still points at it.
        insertArchived(db, { id: "pending-protected", seq: 20, ts: Date.now() - 200 * DAY, recipient: "@chief" })
        stmts.openPendingRequest.run({
          $request_id: "req-1",
          $recipient: "@chief",
          $sender: "@fable/1",
          $opened_at: Date.now() - 200 * DAY,
          $expires_at: null,
          $message_id: "pending-protected",
          $fanout: "first",
        })
        // A TAKING receipt is durable attention state while the ball remains
        // open. Deleting it would make an indefinite assignment actionable
        // again after the archive window.
        insertArchived(db, {
          id: "taking-protected",
          seq: 21,
          ts: Date.now() - 200 * DAY,
          sender: "@chief",
          recipient: "@fable/1",
          type: "status",
          ref: "req-1",
        })
        // Cursor-excluded: old, unreferenced, but past the mailbox cursor.
        insertArchived(db, { id: "cursor-protected", seq: 30, ts: Date.now() - 200 * DAY, recipient: "@chief" })
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at) VALUES ('@chief', 25, ?)`,
        ).run(Date.now())
        // Too fresh to be eligible by age at all — must not appear in any count.
        insertArchived(db, { id: "too-fresh", seq: 40, ts: Date.now() - 1 * DAY, recipient: "@chief" })

        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteWindowMs: 90 * DAY }))

        expect(result.archiveDelete.eligibleByAge).toBe(4) // excludes too-fresh
        expect(result.archiveDelete.excludedByPending).toBe(2)
        expect(result.archiveDelete.excludedByCursor).toBe(1)
        expect(result.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db).sort()).toEqual(
          ["cursor-protected", "pending-protected", "taking-protected", "too-fresh"].sort(),
        )
        expect(stmts.selectUntakenPendingForRecipient.all({ $recipient: "@chief" })).toEqual([])
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.stringContaining("cursor floor 25 is set by the mailbox cursor of @chief"),
        )
      } finally {
        warnSpy.mockRestore()
        db.close()
      }
    })
  })

  // -------------------------------------------------------------------
  // Archive-delete phase — cold export before delete (27889)
  // -------------------------------------------------------------------

  describe("archive-delete phase — cold export", () => {
    const exportDir = () => join(tmpDir, "archive-export")
    const dayKey = (ts: number) => new Date(ts).toISOString().slice(0, 10)
    const dayFile = (day: string) => join(exportDir(), `messages-archive-${day}.jsonl.gz`)
    const manifestFile = (day: string) => join(exportDir(), `messages-archive-${day}.manifest.json`)

    function readLines(day: string): Array<Record<string, unknown>> {
      return gunzipSync(readFileSync(dayFile(day)))
        .toString("utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    }

    /** The single exported row for `day` — these tests write exactly one. */
    function firstLine(day: string): Record<string, unknown> {
      const [row] = readLines(day)
      if (row === undefined) throw new Error(`no exported row for ${day}`)
      return row
    }

    function readManifest(day: string): {
      day: string
      rows: number
      bytes: number
      sha256: string
      ids: string[]
    } {
      return JSON.parse(readFileSync(manifestFile(day), "utf8")) as {
        day: string
        rows: number
        bytes: number
        sha256: string
        ids: string[]
      }
    }

    it("writes the FULL row and a matching manifest, and only then deletes it", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        insertArchived(db, { id: "cited-1", seq: 7, ts: oldTs, recipient: "@chief", ref: "req-9" })

        const result = runRetentionSweep(db, stmts, enabledConfig())

        expect(result.export.status).toBe("ok")
        expect(result.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db)).toEqual([])

        const day = dayKey(oldTs)
        const lines = readLines(day)
        expect(lines).toHaveLength(1)
        expect(lines[0]).toMatchObject({
          id: "cited-1",
          seq: 7,
          ts: oldTs,
          recipient: "@chief",
          ref: "req-9",
          content: "body",
          archived_at: expect.any(Number),
        })

        const manifest = readManifest(day)
        const raw = readFileSync(dayFile(day))
        expect(manifest).toMatchObject({ day, rows: 1, ids: ["cited-1"] })
        expect(manifest.bytes).toBe(raw.length)
        expect(manifest.sha256).toBe(createHash("sha256").update(raw).digest("hex"))
      } finally {
        db.close()
      }
    })

    it("a tick after a crash between export and delete appends nothing and deletes the id exactly once", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        insertArchived(db, { id: "cited-2", seq: 3, ts: oldTs })
        const first = runRetentionSweep(db, stmts, enabledConfig())
        expect(first.export).toMatchObject({ status: "ok", rows: 1 })
        expect(first.archiveDelete.deleted).toBe(1)

        // The delete transaction never committed: put the row back, exactly as
        // a crash before it would have left it — same archived_at the export
        // recorded, which is what the completeness check compares against.
        const exported = firstLine(dayKey(oldTs))
        insertArchived(db, { id: "cited-2", seq: 3, ts: oldTs, archivedAt: exported.archived_at as number })
        const second = runRetentionSweep(db, stmts, enabledConfig())

        expect(second.export).toMatchObject({ status: "ok", rows: 0 })
        expect(second.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db)).toEqual([])
        expect(readLines(dayKey(oldTs)).map((row) => row.id)).toEqual(["cited-2"])
      } finally {
        db.close()
      }
    })

    it("refuses the delete when the manifest names a row the day file does not hold (manifest-only edit)", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        const day = dayKey(oldTs)
        insertArchived(db, { id: "exported-A", seq: 1, ts: oldTs })
        expect(runRetentionSweep(db, stmts, enabledConfig()).archiveDelete.deleted).toBe(1)

        // A DIFFERENT row on the same day: present in the archive, never
        // exported. It is the positive-control shape of @dev/2's NO-GO
        // (7915d994) — the delete must not discard it.
        insertArchived(db, { id: "unexported-B", seq: 2, ts: oldTs })

        // A manifest-only edit: swap the recorded ids for B, leaving the gzip
        // bytes, rows, bytes and checksum exactly as the export wrote them.
        // Nothing in the manifest's checksum binds its id list to the file.
        const manifest = readManifest(day)
        writeFileSync(manifestFile(day), JSON.stringify({ ...manifest, ids: ["unexported-B"] }))

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
        try {
          const next = runRetentionSweep(db, stmts, enabledConfig())
          expect(next.export.status).toBe("failed")
          expect(next.archiveDelete.deleted).toBe(0)
          expect(archivedIds(db)).toEqual(["unexported-B"])
          expect(errorSpy).toHaveBeenCalledWith(
            expect.any(String),
            expect.stringContaining("committed prefix holds no such row"),
          )
        } finally {
          errorSpy.mockRestore()
        }

        // B was never written to the day file, and the day file is untouched.
        expect(readLines(day).map((row) => row.id)).toEqual(["exported-A"])
      } finally {
        db.close()
      }
    })

    it("refuses the delete when a recorded candidate's stored row differs from the row being deleted", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        const day = dayKey(oldTs)
        insertArchived(db, { id: "changed-1", seq: 1, ts: oldTs })
        expect(runRetentionSweep(db, stmts, enabledConfig()).archiveDelete.deleted).toBe(1)

        // The same id comes back (as after a crash before the delete), but its
        // archived row no longer equals the exported copy — the shape a future
        // messages_archive UPDATE path would produce.
        const exported = firstLine(day)
        insertArchived(db, { id: "changed-1", seq: 1, ts: oldTs, archivedAt: exported.archived_at as number })
        db.prepare("UPDATE messages_archive SET content = ? WHERE id = ?").run("rewritten body", "changed-1")

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
        try {
          const next = runRetentionSweep(db, stmts, enabledConfig())
          expect(next.export.status).toBe("failed")
          expect(next.archiveDelete.deleted).toBe(0)
          expect(archivedIds(db)).toEqual(["changed-1"])
          expect(errorSpy).toHaveBeenCalledWith(
            expect.any(String),
            expect.stringContaining("does not match the row being deleted"),
          )
        } finally {
          errorSpy.mockRestore()
        }
      } finally {
        db.close()
      }
    })

    it("truncates an unrecorded tail past the manifest's commit point instead of double-counting it", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        const day = dayKey(oldTs)
        insertArchived(db, { id: "committed", seq: 1, ts: oldTs })
        expect(runRetentionSweep(db, stmts, enabledConfig()).archiveDelete.deleted).toBe(1)

        // A crash between append and manifest: the file gained a member the
        // manifest never recorded (and the rows were never deleted).
        const recorded = readManifest(day).bytes
        appendFileSync(dayFile(day), gzipSync(Buffer.from(`${JSON.stringify({ id: "unrecorded" })}\n`)))
        expect(readManifest(day).bytes).toBe(recorded)

        const exported = firstLine(day)
        insertArchived(db, { id: "committed", seq: 1, ts: oldTs, archivedAt: exported.archived_at as number })
        const next = runRetentionSweep(db, stmts, enabledConfig())

        expect(next.export.status).toBe("ok")
        expect(next.archiveDelete.deleted).toBe(1)
        expect(readLines(day).map((row) => row.id)).toEqual(["committed"])
      } finally {
        db.close()
      }
    })

    it("keeps the row and refuses the delete when the committed day file was altered under the recorded length", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        const day = dayKey(oldTs)
        insertArchived(db, { id: "corrupt-1", seq: 1, ts: oldTs })
        expect(runRetentionSweep(db, stmts, enabledConfig()).archiveDelete.deleted).toBe(1)

        // A still-valid gzip with the same id but changed contents: the commit
        // point's bytes no longer hash to the manifest, so the manifest must not
        // be rewritten over them — that would bless the corruption and let the
        // delete drop the only good copy of the row.
        const before = firstLine(day)
        const manifestBefore = readManifest(day)
        writeFileSync(dayFile(day), gzipSync(Buffer.from(`${JSON.stringify({ ...before, content: "TAMPERED" })}\n`)))

        // The delete never committed: the original row is back.
        insertArchived(db, { id: "corrupt-1", seq: 1, ts: oldTs, archivedAt: before.archived_at as number })
        expect(archivedIds(db)).toEqual(["corrupt-1"])

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
        try {
          const next = runRetentionSweep(db, stmts, enabledConfig())
          expect(next.export.status).toBe("failed")
          expect(next.archiveDelete.deleted).toBe(0)
          expect(archivedIds(db)).toEqual(["corrupt-1"])
          expect(errorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("REFUSING to delete"))
        } finally {
          errorSpy.mockRestore()
        }

        // The integrity proof was NOT replaced with the corruption's checksum.
        expect(readManifest(day)).toEqual(manifestBefore)
      } finally {
        db.close()
      }
    })

    // F3 (2026-10-11, @cto): the test that lived here
    // ("a matching-checksum manifest backs only an id-only row") is RETIRED by
    // ruling, not by oversight. It rewrote an already-committed day file to an
    // id-only member AND rewrote the manifest to describe it consistently, then
    // expected the next tick to catch it by re-decoding the committed prefix.
    // That whole-day re-decode is what F3 removes from the NORMAL tick: the
    // prefix is proven by its sha256 and never re-decoded there, and the
    // read-back that catches an id-only / truncated / content-changed member
    // runs against the APPENDED member only, so it is bounded by the batch.
    //
    // STATED RESIDUAL (@cto 2026-10-11, ruling 2b): a CONSISTENT rewrite of
    // BOTH the day file and its manifest has no anchor — neither shape can
    // detect it, because the old re-decode trusted the same manifest. A
    // MANIFEST-ONLY edit IS caught: a candidate the manifest already records is
    // proven against the committed prefix on the recorded-candidate path
    // (retention.ts step 2b), the only thing that binds the manifest's id list
    // to the file's bytes. That decode runs on that path alone, so the normal
    // tick stays O(batch) — do not re-add it to the normal path. A change to
    // the committed bytes alone is still refused (see "refuses the delete when
    // the committed day file was altered under the recorded length", kept).

    it("keeps the row and refuses the delete when the manifest's own count or ids are invalid", () => {
      type Manifest = ReturnType<typeof readManifest>
      // F3 (2026-10-11, @cto): the old "count disagrees with the file" and
      // "ids disagree with the file" scenarios are dropped with the
      // NORMAL-tick committed-prefix decode they relied on; what remains here
      // is the manifest's OWN structural validity, which readExportManifest
      // still refuses in full. (2026-10-11, @cto ruling 2b: the earlier claim
      // that those scenarios "were never a delete-safety failure" was wrong — a
      // manifest id with no row in the file DOES delete an unexported row. That
      // case is caught on the recorded-candidate path and has its own test,
      // "refuses the delete when the manifest names a row the day file does not
      // hold".)
      const cases: Array<{ name: string; manifest: (base: Manifest, id: string) => Record<string, unknown> }> = [
        {
          name: "rows omitted",
          manifest: (base) => ({ day: base.day, bytes: base.bytes, sha256: base.sha256, ids: base.ids }),
        },
        { name: "rows coerced from a string", manifest: (base) => ({ ...base, rows: "1" }) },
        { name: "duplicate ids", manifest: (base, id) => ({ ...base, rows: 2, ids: [id, id] }) },
      ]
      for (const scenario of cases) {
        // A fresh tmpDir per scenario: the shared one would otherwise carry the
        // previous scenario's restored row and day file into the next iteration.
        rmSync(tmpDir, { recursive: true, force: true })
        tmpDir = mkdtempSync(join(tmpdir(), "retention-"))
        const { db, stmts } = setup()
        try {
          const oldTs = Date.now() - 200 * DAY
          const day = dayKey(oldTs)
          insertArchived(db, { id: "malformed-1", seq: 1, ts: oldTs })
          expect(runRetentionSweep(db, stmts, enabledConfig()).archiveDelete.deleted).toBe(1)

          const before = firstLine(day)
          writeFileSync(manifestFile(day), JSON.stringify(scenario.manifest(readManifest(day), "malformed-1")))

          // The delete never committed: the original row is back.
          insertArchived(db, { id: "malformed-1", seq: 1, ts: oldTs, archivedAt: before.archived_at as number })

          const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
          try {
            const next = runRetentionSweep(db, stmts, enabledConfig())
            expect(next.export.status, scenario.name).toBe("failed")
            expect(next.archiveDelete.deleted, scenario.name).toBe(0)
            expect(archivedIds(db), scenario.name).toEqual(["malformed-1"])
          } finally {
            errorSpy.mockRestore()
          }
        } finally {
          db.close()
        }
      }
    })

    it("refuses to truncate a committed day file whose manifest was lost, and deletes nothing", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        const day = dayKey(oldTs)
        insertArchived(db, { id: "lost-manifest", seq: 1, ts: oldTs })
        expect(runRetentionSweep(db, stmts, enabledConfig()).archiveDelete.deleted).toBe(1)

        const committed = readFileSync(dayFile(day))
        expect(committed.length).toBeGreaterThan(0)

        // The manifest is lost; the day file still holds the committed row,
        // which is now the only copy of a row the DB no longer has.
        rmSync(manifestFile(day))
        // The delete never committed: the original row is back.
        insertArchived(db, { id: "lost-manifest", seq: 1, ts: oldTs, archivedAt: firstLine(day).archived_at as number })

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
        try {
          const next = runRetentionSweep(db, stmts, enabledConfig())
          expect(next.export.status).toBe("failed")
          expect(next.archiveDelete.deleted).toBe(0)
          expect(archivedIds(db)).toEqual(["lost-manifest"])
          expect(errorSpy).toHaveBeenCalledWith(
            expect.any(String),
            expect.stringContaining("is non-empty but its manifest"),
          )
        } finally {
          errorSpy.mockRestore()
        }

        // NOT truncated to zero: the committed bytes are byte-for-byte intact.
        expect(readFileSync(dayFile(day)).equals(committed)).toBe(true)
      } finally {
        db.close()
      }
    })

    it("creates the export directory 0o700 and its files 0o600, never by umask", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        const day = dayKey(oldTs)
        insertArchived(db, { id: "modes-1", seq: 1, ts: oldTs })
        expect(runRetentionSweep(db, stmts, enabledConfig()).archiveDelete.deleted).toBe(1)
        expect(statSync(exportDir()).mode & 0o777).toBe(0o700)
        expect(statSync(dayFile(day)).mode & 0o777).toBe(0o600)
        expect(statSync(manifestFile(day)).mode & 0o777).toBe(0o600)
      } finally {
        db.close()
      }
    })

    it("refuses the delete and names the failure when the export cannot be written", () => {
      const { db, stmts } = setup()
      try {
        const blocked = join(tmpDir, "blocked")
        writeFileSync(blocked, "a file where the export directory should be")
        insertArchived(db, { id: "survivor", seq: 1, ts: Date.now() - 200 * DAY })

        // The failure is loud by design; capture the error line (the vitest
        // harness fails a test that leaks unexpected console output) and
        // assert it names the path and the cause.
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
        try {
          const result = runRetentionSweep(db, stmts, enabledConfig({ exportDir: blocked }))

          expect(result.export.status).toBe("failed")
          expect(result.export.error).toBeTruthy()
          expect(result.archiveDelete.deleted).toBe(0)
          expect(archivedIds(db)).toEqual(["survivor"])
          expect(errorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(`exportDir=${blocked}`))
          expect(errorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("REFUSING to delete"))
        } finally {
          errorSpy.mockRestore()
        }
      } finally {
        db.close()
      }
    })

    it("exports nothing and deletes nothing when deleteEnabled is false", () => {
      const { db, stmts } = setup()
      try {
        insertArchived(db, { id: "ancient-3", seq: 1, ts: Date.now() - 200 * DAY })
        const result = runRetentionSweep(db, stmts, enabledConfig({ deleteEnabled: false }))
        expect(result.export.status).toBe("skipped")
        expect(archivedIds(db)).toEqual(["ancient-3"])
        expect(existsSync(exportDir())).toBe(false)
      } finally {
        db.close()
      }
    })

    it("neither exports nor deletes a pending-ball row or a row above the cursor floor", () => {
      const { db, stmts } = setup()
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      try {
        const oldTs = Date.now() - 200 * DAY
        insertArchived(db, { id: "pending-protected-2", seq: 20, ts: oldTs, recipient: "@chief" })
        stmts.openPendingRequest.run({
          $request_id: "req-export",
          $recipient: "@chief",
          $sender: "@fable/1",
          $opened_at: oldTs,
          $expires_at: null,
          $message_id: "pending-protected-2",
          $fanout: "first",
        })
        insertArchived(db, { id: "cursor-protected-2", seq: 30, ts: oldTs, recipient: "@chief" })
        db.prepare(
          `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at) VALUES ('@chief', 25, ?)`,
        ).run(Date.now())
        insertArchived(db, { id: "exportable", seq: 10, ts: oldTs, recipient: "@chief" })

        const result = runRetentionSweep(db, stmts, enabledConfig())

        expect(result.archiveDelete.deleted).toBe(1)
        expect(archivedIds(db).sort()).toEqual(["cursor-protected-2", "pending-protected-2"])
        expect(readLines(dayKey(oldTs)).map((row) => row.id)).toEqual(["exportable"])
        expect(readManifest(dayKey(oldTs)).ids).toEqual(["exportable"])
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.stringContaining("cursor floor 25 is set by the mailbox cursor of @chief"),
        )
      } finally {
        warnSpy.mockRestore()
        db.close()
      }
    })

    it("bounds one tick's export and delete to batchSize", () => {
      const { db, stmts } = setup()
      try {
        const oldTs = Date.now() - 200 * DAY
        for (let i = 0; i < 5; i += 1) insertArchived(db, { id: `bulk-export-${i}`, seq: i + 1, ts: oldTs })

        const first = runRetentionSweep(db, stmts, enabledConfig({ batchSize: 2 }))
        expect(first.export.rows).toBe(2)
        expect(first.archiveDelete.deleted).toBe(2)
        expect(readLines(dayKey(oldTs))).toHaveLength(2)
        expect(archivedIds(db)).toHaveLength(3)

        runRetentionSweep(db, stmts, enabledConfig({ batchSize: 2 }))
        runRetentionSweep(db, stmts, enabledConfig({ batchSize: 2 }))
        expect(archivedIds(db)).toEqual([])
        expect(readLines(dayKey(oldTs))).toHaveLength(5)
      } finally {
        db.close()
      }
    })
  })

  // -------------------------------------------------------------------
  // Whole-sweep smoke test
  // -------------------------------------------------------------------

  it("runs both phases in one call and returns a complete, consistent result", () => {
    const { db, stmts } = setup()
    try {
      const ctx = makeContext(db, stmts)
      const toArchive = sendMessage(ctx, "@chief", "will be archived this tick", "notify")
      setMessageTs(db, toArchive.id, Date.now() - 20 * DAY)
      insertArchived(db, { id: "will-be-deleted", seq: 1, ts: Date.now() - 200 * DAY })

      const result = runRetentionSweep(
        db,
        stmts,
        enabledConfig({ archiveWindowMs: 14 * DAY, deleteWindowMs: 90 * DAY }),
      )

      expect(result.archiveMove.moved).toBe(1)
      expect(result.archiveDelete.deleted).toBe(1)
      expect(liveIds(db)).toEqual([])
      expect(archivedIds(db)).toEqual([toArchive.id])
    } finally {
      db.close()
    }
  })
})

// ---------------------------------------------------------------------------
// 21757 — the retention live window: unread direct actionables of a live
// recipient are never archived (selectAttention's untracked branch reads
// `messages` only, so archiving one hides it from attention without a read —
// the defect class 21757 closes); a dormant recipient's are archived by age
// with a prune notice it is told about on its next canonical read; and the
// fleet-wide delete floor is taken over live recipients only.
// ---------------------------------------------------------------------------

describe("21757 — retention live window, unread protection, prune notice", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "retention-21757-"))
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function setup() {
    const db = openDatabase(join(tmpDir, "tribe.db"))
    const stmts = createStatements(db)
    return { db, stmts }
  }

  function makeContext(db: ReturnType<typeof openDatabase>, stmts: TribeStatements, initialName: string) {
    return createTribeContext({
      db,
      stmts,
      sessionId: `sess-${initialName.slice(1).replaceAll("/", "-")}`,
      sessionRole: "member",
      initialName,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
  }

  function makeOpts(db: ReturnType<typeof openDatabase>, activeIds: () => Set<string>): HandlerOpts {
    return {
      cleanup: () => {},
      userRenamed: false,
      setUserRenamed: () => {},
      getActiveSessionIds: activeIds,
      hasActiveTransport: (sessionId) => activeIds().has(sessionId),
      isReconnectGraceProtected: () => false,
      getActiveSessionInfo: () =>
        [...activeIds()].flatMap((id) => {
          const row = db.prepare("SELECT name FROM sessions WHERE id = ?").get(id) as { name: string } | null
          return row === null
            ? []
            : [
                {
                  id,
                  name: row.name,
                  pid: process.pid,
                  cwd: "/repo",
                  role: "member",
                  claudeSessionId: null,
                  registeredAt: Date.now(),
                  launchId: null,
                  launchParentPid: null,
                  transportPids: [process.pid],
                  pushTransportPids: [],
                },
              ]
        }),
    }
  }

  /** A recipient's mailbox row with its last canonical read at `readAt`. */
  function setLastRead(db: ReturnType<typeof openDatabase>, recipient: string, readAt: number): void {
    db.prepare(
      `INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at)
       VALUES (?, 0, ?, ?)
       ON CONFLICT(recipient) DO UPDATE SET updated_at = excluded.updated_at, last_attention_read_at = excluded.last_attention_read_at`,
    ).run(recipient, readAt, readAt)
  }

  function setMessageTs(db: ReturnType<typeof openDatabase>, id: string, ts: number): void {
    db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(ts, id)
  }

  function liveIds(db: ReturnType<typeof openDatabase>): string[] {
    return (db.prepare("SELECT id FROM messages ORDER BY rowid ASC").all() as Array<{ id: string }>).map((r) => r.id)
  }

  function archivedIds(db: ReturnType<typeof openDatabase>): string[] {
    return (db.prepare("SELECT id FROM messages_archive ORDER BY seq ASC").all() as Array<{ id: string }>).map(
      (r) => r.id,
    )
  }

  function pruneRow(db: ReturnType<typeof openDatabase>, recipient: string) {
    return db.prepare("SELECT pruned_count, pruned_before FROM mailbox_prunes WHERE recipient = ?").get(recipient) as {
      pruned_count: number
      pruned_before: number
    } | null
  }

  const config = (overrides: Partial<RetentionConfig> = {}): RetentionConfig => ({
    archiveWindowMs: 14 * DAY,
    deleteWindowMs: 90 * DAY,
    deleteEnabled: false,
    batchSize: 500,
    liveWindowMs: 7 * DAY,
    ...overrides,
  })

  it("the delete floor is taken over live recipients only: a dormant seat's cursor no longer holds it down", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      // @dormant last read 8 days ago with a low cursor; @live read today past the row.
      db.prepare(
        "INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at) VALUES ('@dormant', 10, ?, ?)",
      ).run(now - 8 * DAY, now - 8 * DAY)
      db.prepare(
        "INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at) VALUES ('@live', 1000, ?, ?)",
      ).run(now, now)
      db.prepare(
        `INSERT INTO messages_archive (seq, id, type, sender, recipient, kind, content, ts, delivery, archived_at)
         VALUES (100, 'old-notify', 'notify', '@sender', '@someone', 'direct', 'body', ?, 'push', ?)`,
      ).run(now - 200 * DAY, now)

      const result = runRetentionSweep(db, stmts, config({ deleteEnabled: true }))

      // Before 21757 the floor was MIN over every row = 10, and the row at seq
      // 100 survived for a seat that had not read in over a week.
      expect(result.archiveDelete.cursorFloor).toBe(1000)
      expect(result.archiveDelete.deleted).toBe(1)
      expect(archivedIds(db)).toEqual([])
    } finally {
      db.close()
    }
  })

  it("the archive-move never takes an unread direct actionable away from a live recipient, and still moves its ambient peer", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const sender = makeContext(db, stmts, "@officer")
      // A watcher, not a named seat: a named seat's direct notify is attention (P0 row 3).
      const watcher = makeContext(db, stmts, "wait-watch")
      const verdict = sendMessage(sender, "@live", "a verdict the seat has not read", "verdict")
      const ambient = sendMessage(watcher, "@live", "an old status line", "notify")
      setMessageTs(db, verdict.id, now - 20 * DAY)
      setMessageTs(db, ambient.id, now - 20 * DAY)
      setLastRead(db, "@live", now - 1 * DAY)

      const result = runRetentionSweep(db, stmts, config())

      expect(result.archiveMove.moved).toBe(1)
      expect(result.archiveMove.attentionLoss).toEqual([])
      expect(liveIds(db)).toEqual([verdict.id])
      expect(archivedIds(db)).toEqual([ambient.id])
      const projection = readAttentionProjection(makeContext(db, stmts, "@live"), "@live", now)
      expect(projection.attention.actionable_unread.map((e) => e.id)).toEqual([verdict.id])
      expect(projection.attention.pruned).toBeUndefined()
      expect(pruneRow(db, "@live")).toBeNull()
    } finally {
      db.close()
    }
  })

  it("a dormant recipient's unread actionable is archived by age and the loss is recorded as a prune notice", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const sender = makeContext(db, stmts, "@officer")
      const verdict = sendMessage(sender, "@dormant", "a verdict nobody read", "verdict")
      const stopOrder = sendMessage(sender, "@dormant", "a stop order nobody read", "verdict")
      setMessageTs(db, verdict.id, now - 20 * DAY)
      setMessageTs(db, stopOrder.id, now - 19 * DAY)
      setLastRead(db, "@dormant", now - 8 * DAY)

      const result = runRetentionSweep(db, stmts, config())

      expect(result.archiveMove.moved).toBe(2)
      expect(result.archiveMove.attentionLoss).toEqual([{ recipient: "@dormant", lost: 2, before_ts: now - 19 * DAY }])
      expect(liveIds(db)).toEqual([])
      expect(pruneRow(db, "@dormant")).toEqual({ pruned_count: 2, pruned_before: now - 19 * DAY })
      const projection = readAttentionProjection(makeContext(db, stmts, "@dormant"), "@dormant", now)
      expect(projection.attention.actionable_unread).toEqual([])
      expect(projection.attention.pruned).toEqual({
        count: 2,
        before: new Date(now - 19 * DAY).toISOString(),
        recorded_at: expect.any(String),
      })
    } finally {
      db.close()
    }
  })

  it("48317: a step's loss count looks its rows up by id, never walking every direct message", () => {
    const { db, stmts } = setup()
    const ids = Array.from({ length: 500 }, (_, i) => `id-${i}`)
    const sql = stmts.selectArchiveMoveAttentionLossSql(ids.map(() => "?").join(","))
    const plan = db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${sql}`)).all(...ids) as Array<{ detail: string }>
    expect(plan[0]?.detail).toMatch(/^SEARCH m USING INDEX \S+ \(id=\?\)$/)
    db.close()
  })

  it("a second batch accumulates the notice instead of replacing it", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const sender = makeContext(db, stmts, "@officer")
      const first = sendMessage(sender, "@dormant", "first", "verdict")
      const second = sendMessage(sender, "@dormant", "second", "verdict")
      setMessageTs(db, first.id, now - 20 * DAY)
      setMessageTs(db, second.id, now - 18 * DAY)
      setLastRead(db, "@dormant", now - 8 * DAY)

      runRetentionSweep(db, stmts, config({ batchSize: 1 }))
      expect(pruneRow(db, "@dormant")).toEqual({ pruned_count: 1, pruned_before: now - 20 * DAY })
      runRetentionSweep(db, stmts, config({ batchSize: 1 }))
      expect(pruneRow(db, "@dormant")).toEqual({ pruned_count: 2, pruned_before: now - 18 * DAY })
    } finally {
      db.close()
    }
  })

  it("cleanupOldData's bounded mover applies the same protection and records the same notice", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const sender = makeContext(db, stmts, "@officer")
      // A watcher, not a named seat: a named seat's direct notify is attention (P0 row 3).
      const watcher = makeContext(db, stmts, "wait-watch")
      const liveVerdict = sendMessage(sender, "@live", "unread, live seat", "verdict")
      const dormantVerdict = sendMessage(sender, "@dormant", "unread, dormant seat", "verdict")
      const ambient = sendMessage(watcher, "@live", "old ambient", "notify")
      for (const m of [liveVerdict, dormantVerdict, ambient]) setMessageTs(db, m.id, now - 10 * DAY)
      setLastRead(db, "@live", now - 1 * DAY)
      setLastRead(db, "@dormant", now - 8 * DAY)

      cleanupOldData(makeContext(db, stmts, "@daemon"), { liveWindowMs: 7 * DAY })

      // The live seat's unread verdict stays in `messages` where attention
      // reads it; its ambient peer and the dormant seat's verdict are archived.
      expect(liveIds(db)).toEqual([liveVerdict.id])
      expect(archivedIds(db).toSorted()).toEqual([ambient.id, dormantVerdict.id].toSorted())
      expect(pruneRow(db, "@live")).toBeNull()
      expect(pruneRow(db, "@dormant")).toEqual({ pruned_count: 1, pruned_before: now - 10 * DAY })
    } finally {
      db.close()
    }
  })

  // @failure 33937 — cleanupOldData's seven-day move is one synchronous
  //          unbounded pass: a large hot-log backlog blocks the daemon's event
  //          loop past the 10 s client deadline, and a crash between the loss
  //          accounting and the archive move can double the loss notice or
  //          remove a hot row whose archive copy did not land.
  // @level l1
  // @consumer Tribe daemon socket latency and journal/archive integrity.
  it("33937: one call moves exactly one bounded batch and reports the remaining backlog", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const recipient = "@dormant/batch"
      const total = 1_200
      db.transaction(() => {
        const insert = db.prepare(
          `INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery)
           VALUES (?, 'notify', 'wait-watch', ?, 'direct', 'ambient', ?, 'push')`,
        )
        for (let i = 0; i < total; i += 1) insert.run(`batch-bulk-${i}`, recipient, now - 10 * DAY + i)
      })()

      const first = cleanupOldData(makeContext(db, stmts, "@daemon"), { liveWindowMs: 7 * DAY, batchSize: 500 })
      expect(first.more).toBe(true)
      expect(first.batches).toBe(1)
      expect(first.archived).toBe(500)
      expect(first.deleted).toBe(500)
      expect(liveIds(db)).toHaveLength(total - 500)
      expect(archivedIds(db)).toHaveLength(500)
    } finally {
      db.close()
    }
  })

  it("33937: the cooperative drain finishes a multi-batch backlog and yields between batches", async () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const recipient = "@dormant/drain"
      const total = 1_200
      db.transaction(() => {
        const insert = db.prepare(
          `INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery)
           VALUES (?, 'notify', 'wait-watch', ?, 'direct', 'ambient', ?, 'push')`,
        )
        for (let i = 0; i < total; i += 1) insert.run(`drain-bulk-${i}`, recipient, now - 10 * DAY + i)
      })()
      const ctx = makeContext(db, stmts, "@daemon")
      const first = cleanupOldData(ctx, { liveWindowMs: 7 * DAY, batchSize: 500 })
      let yields = 0
      const done = await continueCleanupDrain(ctx, first, {
        yieldToLoop: async () => {
          yields += 1
        },
      })
      expect(done.more).toBe(false)
      expect(done.batches).toBe(3)
      expect(done.archived).toBe(total)
      expect(done.deleted).toBe(total)
      expect(yields).toBe(2)
      expect(liveIds(db)).toHaveLength(0)
      expect(
        db
          .prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT seq) AS d FROM messages_archive WHERE id LIKE 'drain-bulk-%'")
          .get(),
      ).toEqual({ n: total, d: total })
    } finally {
      db.close()
    }
  })

  it("33937: interruption between batches neither doubles the loss notice nor loses a row", async () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const recipient = "@dormant/loss"
      const total = 1_200
      const oldest = now - 10 * DAY
      db.transaction(() => {
        const insert = db.prepare(
          `INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery)
           VALUES (?, 'verdict', '@officer', ?, 'direct', 'lost verdict', ?, 'push')`,
        )
        for (let i = 0; i < total; i += 1) insert.run(`loss-bulk-${i}`, recipient, oldest + i)
      })()
      setLastRead(db, recipient, now - 8 * DAY)
      const ctx = makeContext(db, stmts, "@daemon")
      const first = cleanupOldData(ctx, { liveWindowMs: 7 * DAY, batchSize: 500 })
      expect(first.attentionLoss).toEqual([{ recipient, lost: 500, before_ts: oldest + 499 }])
      expect(pruneRow(db, recipient)).toEqual({ pruned_count: 500, pruned_before: oldest + 499 })

      const paused = await continueCleanupDrain(ctx, first, { shouldStop: () => true })
      expect(paused.stoppedEarly).toBe(true)
      expect(paused.more).toBe(true)
      expect(pruneRow(db, recipient)).toEqual({ pruned_count: 500, pruned_before: oldest + 499 })

      const resumed = await continueCleanupDrain(ctx, paused, {})
      expect(resumed.more).toBe(false)
      expect(resumed.batches).toBe(3)
      expect(resumed.archived).toBe(total)
      expect(pruneRow(db, recipient)).toEqual({ pruned_count: total, pruned_before: oldest + total - 1 })
      expect(liveIds(db)).toHaveLength(0)
      expect(archivedIds(db)).toHaveLength(total)
    } finally {
      db.close()
    }
  })

  it("33937: a failure inside the batch rolls back archive, delete and loss together", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const recipient = "@dormant/atomic"
      const msg = sendMessage(makeContext(db, stmts, "@officer"), recipient, "lost verdict", "verdict")
      setMessageTs(db, msg.id, now - 10 * DAY)
      setLastRead(db, recipient, now - 8 * DAY)
      // A literal body, not an interpolated WHEN: the no-silent-fallbacks SQL gate refuses template-built statements,
      // and this fixture keeps exactly one live message, so every DELETE on messages is the one it means to abort.
      db.prepare(
        "CREATE TRIGGER fail_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'injected'); END",
      ).run()

      expect(() => cleanupOldData(makeContext(db, stmts, "@daemon"), { liveWindowMs: 7 * DAY })).toThrow(/injected/)
      expect(liveIds(db)).toEqual([msg.id])
      expect(archivedIds(db)).toEqual([])
      expect(pruneRow(db, recipient)).toBeNull()

      db.prepare("DROP TRIGGER fail_delete").run()
      const after = cleanupOldData(makeContext(db, stmts, "@daemon"), { liveWindowMs: 7 * DAY })
      expect(after.archived).toBe(1)
      expect(archivedIds(db)).toEqual([msg.id])
      expect(pruneRow(db, recipient)).toEqual({ pruned_count: 1, pruned_before: now - 10 * DAY })
    } finally {
      db.close()
    }
  })

  it("a canonical fetch delivers the prune notice once and clears it", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const sender = makeContext(db, stmts, "@officer")
      const verdict = sendMessage(sender, "@dormant", "lost verdict", "verdict")
      setMessageTs(db, verdict.id, now - 20 * DAY)
      setLastRead(db, "@dormant", now - 8 * DAY)
      runRetentionSweep(db, stmts, config())
      expect(pruneRow(db, "@dormant")).not.toBeNull()

      // A real connect registers the session and claims the name (the
      // recovery suite's connectAs idiom); the notice must ride that seat's
      // canonical reads, not a raw projection call.
      const dormant = makeContext(db, stmts, "boot-dormant")
      const active = new Set([dormant.sessionId])
      const opts = makeOpts(db, () => active)
      const parse = (result: ReturnType<typeof handleToolCall>) =>
        JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}") as {
          attention?: { pruned?: { count: number } }
        }
      parse(handleToolCall(dormant, "tribe.join", { name: "@dormant" }, opts))

      const first = parse(handleToolCall(dormant, "tribe.fetch", { limit: 50 }, opts))
      expect(first.attention?.pruned).toEqual({ count: 1, before: expect.any(String), recorded_at: expect.any(String) })
      expect(pruneRow(db, "@dormant")).toBeNull()

      const second = parse(handleToolCall(dormant, "tribe.fetch", { limit: 50 }, opts))
      expect(second.attention?.pruned).toBeUndefined()
    } finally {
      db.close()
    }
  })
})
