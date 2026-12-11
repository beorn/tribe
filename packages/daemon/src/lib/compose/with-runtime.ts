/**
 * withRuntime — the apply-and-emit loop. Owns plugin lifecycle, the
 * shutdown() entry point, the cleanup tick, and `tribe.run()`.
 *
 * The factory takes:
 *
 *   - `buildPluginApi(t)` — derive the TribeClientApi from the daemon value.
 *     The default api uses the daemon's daemonCtx + registry; tests may
 *     swap a stub.
 *   - `plugins` — observer plugins to load. Filtered by available(); each
 *     active plugin's stop() is collected and called on shutdown.
 *   - `cleanupIntervalMs` (default 6h) — how often `cleanupOldData` runs.
 *
 * Hooks that other phases need to call into the runtime:
 *
 *   - `publishActivePluginNames(names)` — let withDispatcher's cli_status see
 *     the loaded plugin names.
 *   - `publishPluginStatus(handles)` — the same surface, but including plugins
 *     that were skipped or FAILED, so a disabled plugin is a named state in
 *     `tribe status` rather than a silent absence from the names list.
 *   - `publishStopPlugins(fn)` — let withHotReload's re-exec call stop() so
 *     plugin cursors flush.
 *   - `publishShutdown(fn)` — let withSignals + withIdleQuit + withHotReload
 *     trigger graceful shutdown.
 *
 * The `tribe.run()` method exposed in the value resolves when the daemon's
 * scope.signal aborts (shutdown / SIGINT / hot-reload / idle-quit / fatal).
 */

import { createLogger } from "loggily"
import { logSessionLeft, sendMessage } from "../messaging.ts"
import { cleanupOldData, continueCleanupDrain, reapStaleTransportRows, activeLaunchIds } from "../session.ts"
import { judgeLaunchParentSafely } from "../session-transport-state.ts"
import { resolveRetentionConfig, runRetentionSweep, type RetentionConfig } from "../retention.ts"
import { loadPlugins } from "../plugin-loader.ts"
import { createHostRequests } from "../host-requests.ts"
import type { TribeClientApi, TribePluginApi, TribePluginHandle } from "../plugin-api.ts"
import type { BaseTribe } from "./base.ts"
import type { WithBroadcast } from "./with-broadcast.ts"
import { DEFAULT_RECONNECT_GRACE_MS, type WithClientRegistry } from "./with-client-registry.ts"
import type { WithConfig } from "./with-config.ts"
import type { WithDaemonContext } from "./with-daemon-context.ts"
import type { WithDispatcher } from "./with-dispatcher.ts"
import type { WithDatabase } from "./with-database.ts"
import type { WithIdleQuit } from "./with-idle-quit.ts"
import type { WithRecall } from "./with-recall.ts"
import type { WithSocketServer } from "./with-socket-server.ts"

const log = createLogger("tribe:runtime")

type RuntimeShape = BaseTribe &
  WithConfig &
  WithDatabase &
  WithDaemonContext &
  WithDispatcher &
  WithIdleQuit &
  WithRecall &
  WithClientRegistry &
  WithBroadcast &
  WithSocketServer

export interface RuntimeOpts<T extends RuntimeShape> {
  /** Build the TribeClientApi the plugins see. Defaults to the canonical impl. */
  buildPluginApi?: (t: T) => TribeClientApi
  /** The declared roster size for plugins that size a bound to the fleet (27825). Undefined when the daemon has none. */
  expectedMemberCount?: () => number | undefined
  /** Plugins to load. Filtered by `available()`. */
  plugins: TribePluginApi[]
  /** Cleanup interval (data retention). Default 6h. */
  cleanupIntervalMs?: number
  /** Bridges to other factories — see file header. */
  publishActivePluginNames: (names: string[]) => void
  /**
   * Full per-plugin outcome, including the ones that failed to load and WHY.
   * Optional so test harnesses composing withRuntime need not care.
   */
  publishPluginStatus?: (handles: TribePluginHandle[]) => void
  publishStopPlugins: (fn: () => void) => void
  publishShutdown: (fn: () => void) => void
}

export interface Runtime {
  /** Resolves when the daemon's scope aborts. */
  run(): Promise<void>
  /** Synchronous shutdown — closes plugins, aborts scope, exits. */
  shutdown(): void
}

export interface WithRuntime {
  readonly runtime: Runtime
  /** Re-exposes `tribe.run()` at the value level for ergonomics. */
  run(): Promise<void>
}

function defaultBuildPluginApi<T extends RuntimeShape>(t: T, opts: RuntimeOpts<T>): TribeClientApi {
  const { stmts, daemonCtx, daemonSessionId, registry } = t
  const { clients } = registry
  return {
    send(recipient, content, type, beadId, classification) {
      sendMessage(
        daemonCtx,
        recipient,
        content,
        type,
        beadId,
        undefined,
        recipient === "*" ? "broadcast" : "direct",
        classification ?? {},
        {},
      )
    },
    broadcast(content, type, beadId, classification) {
      sendMessage(daemonCtx, "*", content, type, beadId, undefined, "broadcast", classification ?? {})
    },
    claimDedup(key) {
      const result = stmts.claimDedup.run({ $key: key, $session_id: daemonSessionId, $ts: Date.now() })
      return result.changes > 0
    },
    hasRecentMessage(contentPrefix) {
      const since = Date.now() - 300_000
      return !!stmts.hasRecentMessage.get({ $prefix: contentPrefix, $since: since })
    },
    getActiveSessions() {
      return Array.from(clients.values())
        .filter((c) => c.role !== "watch" && c.role !== "pending")
        .map((c) => ({ name: c.name, pid: c.pid, role: c.role }))
    },
    getSessionNames() {
      return Array.from(clients.values())
        .filter((c) => c.role !== "watch" && c.role !== "pending")
        .map((c) => c.name)
    },
    getExpectedMemberCount() {
      return opts.expectedMemberCount?.()
    },
    getUnreadDms(sessionName) {
      const params = { $name: sessionName }
      const attention = stmts.getUnreadDms.get(params) as { count: number; oldest_ts: number } | undefined
      return {
        count: attention?.count ?? 0,
        oldestTs: attention?.oldest_ts ?? 0,
      }
    },
    getSeatTransportFacts() {
      return t.dispatcher.seatTransportFacts()
    },
    hostRequests: createHostRequests(daemonCtx),
  }
}

export function withRuntime<T extends RuntimeShape>(opts: RuntimeOpts<T>): (t: T) => T & WithRuntime {
  return (t) => {
    const buildPluginApi = opts.buildPluginApi ?? ((shape: T) => defaultBuildPluginApi(shape, opts))
    const cleanupIntervalMs = opts.cleanupIntervalMs ?? 6 * 60 * 60 * 1000

    // Build the api the plugins see, then load.
    const tribeClientApi = buildPluginApi(t)
    const loadedPlugins = loadPlugins(opts.plugins, tribeClientApi)
    const activePluginNames = loadedPlugins.active.filter((p) => p.active).map((p) => p.name)
    const stopPlugins = loadedPlugins.stop

    opts.publishActivePluginNames(activePluginNames)
    opts.publishPluginStatus?.(loadedPlugins.active)
    opts.publishStopPlugins(stopPlugins)

    const reapStaleTransports = (onlySessionIds?: ReadonlySet<string>) => {
      const nowMs = Date.now()
      const report = reapStaleTransportRows(t.db, {
        nowMs,
        hasActiveTransport: (sessionId) => t.registry.hasActiveTransport(sessionId),
        isReconnectGraceProtected: (sessionId) => t.registry.isReconnectGraceProtected(sessionId, nowMs),
        getActiveLaunchIds: () => activeLaunchIds(t.registry.getActiveSessionInfo()),
        // 21669 — a durable row whose launch parent is provably gone is litter,
        // not a wedge: the launch ended, and no transport is ever coming back.
        // `judgeLaunchParentSafely` never throws: an unreadable process is
        // counted as unjudged and the row is preserved.
        judgeLaunchParent: judgeLaunchParentSafely,
        // Its loss is attributed, exactly as registration's own parent-gone
        // delete attributes it — never "found as 0 stored".
        onOwnerGoneReap: (row) =>
          logSessionLeft(t.daemonCtx, {
            memberId: row.memberId,
            name: row.name,
            role: row.role,
            domains: row.domains,
            launchId: row.launchId,
            launchParentPid: row.launchParentPid,
            reason: "reaped-parent-gone",
            launchParentComparison: row.comparison,
          }),
        onlySessionIds,
      })
      const reapedIds = report.reaped_sessions.map((session) => session.member_id)
      t.registry.forgetTransportSessions(reapedIds)
      if (report.reaped > 0) {
        const ownerGone = report.reason_counts.reaped_owner_gone
        const unjudged = report.reason_counts.launch_parent_unjudged
        log.info?.(
          `cleanup: reaped ${report.reaped} disconnected session row(s)` +
            (ownerGone > 0 ? ` (${ownerGone} whose launch parent is gone)` : "") +
            (unjudged > 0 ? `; ${unjudged} durable row(s) skipped, launch parent unreadable` : ""),
        )
      }
      return report
    }

    // A registration is retired by the lifecycle that created it. Waiting for
    // the six-hour sweep below meant a register/die cycle left its row behind
    // for up to six hours, and only a later registration claiming the SAME
    // NAME evicted it — so anonymous churn, which never collides, accumulated
    // rows unboundedly and every full-table read paid for all of them.
    //
    // Collection is deferred to the end of the reconnect grace rather than run
    // at disconnect: a pull-delivery seat has no socket between polls, and
    // `isReconnectGraceProtected` deliberately protects it. Re-running the one
    // reap policy after the grace expires means a seat that came back is
    // simply still connected and its row is preserved by the existing
    // `hasActiveTransport` fence — no second eviction rule, no new race.
    //
    // Departures are batched behind a SINGLE timer so a churn storm costs one
    // scoped reap rather than one timer and one scan per dead connection. Each
    // pending session keeps its OWN disconnect time, because each one's grace
    // ends at its own expiry, not at the first departure's: batching on one
    // timer armed by the first disconnect and then clearing the whole queue
    // reaps that one session and silently forgets every session that was still
    // inside its own grace when the timer fired — they fall through to the
    // six-hour sweep, which is the behaviour this code exists to replace.
    //
    // So the timer fires, reaps only what has actually expired, leaves the
    // rest queued, and re-arms for the earliest remaining expiry. An empty
    // queue disarms. Later disconnects always expire later than earlier ones,
    // so an armed timer never needs to be moved earlier.
    const REAP_SLACK_MS = 1_000
    const pendingReapAt = new Map<string, number>()
    let reapTimer: ReturnType<typeof setTimeout> | null = null

    const graceExpiryFor = (disconnectedAtMs: number): number =>
      disconnectedAtMs + DEFAULT_RECONNECT_GRACE_MS + REAP_SLACK_MS

    function armReapTimer(nowMs: number): void {
      if (reapTimer !== null || pendingReapAt.size === 0) return
      let earliest = Number.POSITIVE_INFINITY
      for (const disconnectedAt of pendingReapAt.values()) {
        earliest = Math.min(earliest, graceExpiryFor(disconnectedAt))
      }
      reapTimer = setTimeout(collectExpiredRegistrations, Math.max(0, earliest - nowMs))
      ;(reapTimer as { unref?: () => void }).unref?.()
    }

    function collectExpiredRegistrations(): void {
      reapTimer = null
      const nowMs = Date.now()
      const due = new Set<string>()
      for (const [sessionId, disconnectedAt] of pendingReapAt) {
        if (graceExpiryFor(disconnectedAt) <= nowMs) {
          due.add(sessionId)
          pendingReapAt.delete(sessionId)
        }
      }
      if (due.size > 0) reapStaleTransports(due)
      // Whatever is still inside its own grace stays queued and re-arms here,
      // so no departure is ever dropped between fires.
      armReapTimer(Date.now())
    }

    t.registry.onTransportDisconnected((sessionId, nowMs) => {
      pendingReapAt.set(sessionId, nowMs)
      armReapTimer(nowMs)
    })
    t.scope.defer(() => {
      if (reapTimer !== null) clearTimeout(reapTimer)
    })

    // Cleanup tick — registers on root scope so disposal stops it. The initial
    // data-retention cleanup waits for socket listen AND daemon startup reconnect
    // grace (33937); stale transports wait for that grace, then share this existing six-hour cadence as
    // the backstop for anything the disconnect-driven collection above missed
    // (a daemon that died before its timer fired, rows from an older build).
    //
    // Journal retention (@cto journal-retention) shares this same tick rather
    // than owning a second timer: it is independently LIMIT-bounded and
    // idempotent per call, so riding the existing cadence is strictly less
    // moving-parts than a parallel interval. See retention.ts for the full
    // archive-then-prune mechanism, its config surface (env-var only, no
    // TribeConfig changes), and why the delete half ships default-off.
    const retentionConfig = resolveRetentionConfig()
    const startupRetentionConfig = {
      ...retentionConfig,
      batchSize: Math.min(retentionConfig.batchSize, resolveRetentionConfig({}).batchSize),
    }
    // 27889 — the sweep's cold export is a safety gate, not a detail: when it
    // fails the batch is kept, and the tick says so at error level here rather
    // than letting a silently-not-deleted backlog look like a no-op.
    const runRetention = (config = retentionConfig): void => {
      const sweep = runRetentionSweep(t.db, t.stmts, config)
      if (sweep.export.status === "failed") {
        log.error?.(
          `journal retention: cold export FAILED; this tick deleted ${sweep.archiveDelete.deleted} row(s) and kept the refused batch — every row stays readable in messages_archive. reason: ${sweep.export.error ?? "unnamed"}`,
        )
      }
    }
    // 33937 — one cooperative drain in flight. cleanupOldData commits ONE
    // bounded atomic batch plus the small age-based tail; if that batch filled
    // its cap, continueCleanupDrain finishes the backlog with a yield to socket
    // I/O between committed batches. The startup call after listen + reconnect
    // grace and the recurring tick share this guard, so a tick that fires
    // mid-drain is skipped rather than stacked.
    let cleanupDrain: Promise<void> | null = null
    const yieldToLoop = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))
    // The synchronous stop latch is set at the very top of shutdown(), before
    // any teardown awaits. Scope abort trails async disposers (socket close,
    // db close), so every drain check — admission, each shouldStop and the
    // post-yield gate — reads this latch as well as the signal.
    let exited = false
    const stopped = (): boolean => exited || t.scope.signal.aborted
    const runCleanup = (config: RetentionConfig, batchSize: number): void => {
      if (cleanupDrain !== null || stopped()) return
      const first = cleanupOldData(t.daemonCtx, {
        liveWindowMs: config.liveWindowMs,
        batchSize,
        shouldStop: stopped,
      })
      reapStaleTransports()
      // 33937 (@cto dba4bdab): the seven-day first batch above is committed,
      // but the expensive retention sweep (14-day archive-move + cold
      // export/delete) must not run ahead of the first socket-I/O yield. Enter
      // the drain chain, yield once, re-check shutdown under the one-in-flight
      // guard, run the sweep, then finish the seven-day backlog (which yields
      // again before its own first batch).
      cleanupDrain = (async () => {
        try {
          await yieldToLoop()
          if (stopped()) return
          runRetention(config)
          if (first.more) {
            await continueCleanupDrain(t.daemonCtx, first, { shouldStop: stopped })
          }
        } catch (error) {
          log.error?.(`cleanup drain failed: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
          cleanupDrain = null
        }
      })()
    }
    const cleanupInterval = setInterval(() => {
      runCleanup(retentionConfig, retentionConfig.batchSize)
    }, cleanupIntervalMs) as unknown as {
      unref?: () => void
    }
    cleanupInterval.unref?.()
    t.scope.defer(() => clearInterval(cleanupInterval as unknown as ReturnType<typeof setInterval>))
    // 33937: startup data retention used to be one uncapped cleanupOldData pass
    // (~6.7 s measured) exactly on the fleet's reconnect burst. It now waits for
    // BOTH a successful listen and the existing startup reconnect grace, and the
    // seven-day move itself is a bounded atomic batch whose backlog continues
    // cooperatively. It runs once and never after the scope is disposed.
    let socketListening = false
    let startupGraceElapsed = false
    let startupRetentionRan = false
    const runStartupRetentionOnce = (): void => {
      if (startupRetentionRan || !socketListening || !startupGraceElapsed || t.scope.signal.aborted) return
      startupRetentionRan = true
      runCleanup(startupRetentionConfig, startupRetentionConfig.batchSize)
    }
    const startupReapDelayMs = t.registry.startupReconnectGraceRemainingMs(Date.now())
    const startupReapTimer = setTimeout(() => {
      startupGraceElapsed = true
      reapStaleTransports()
      runStartupRetentionOnce()
    }, startupReapDelayMs) as unknown as {
      unref?: () => void
    }
    startupReapTimer.unref?.()
    t.scope.defer(() => clearTimeout(startupReapTimer as unknown as ReturnType<typeof setTimeout>))

    function shutdown(): void {
      if (exited) return
      exited = true
      log.info?.("Shutting down...")
      // Latch idle-census accounting off FIRST, before anything below can
      // yield to the event loop. A client socket's "close" event fires
      // asynchronously (it does not resolve in the same turn as the .end()
      // call further down), and reaches markIdle() through the dispatcher's
      // onIdle hook — racing with-database's scope-deferred db.close() and
      // throwing `RangeError: Cannot use a closed database` out of
      // countDurableSessions() if the census ran after the db closed. Setting
      // the latch here, synchronously before any of shutdown()'s own I/O
      // starts, guarantees no later close event can observe it unset.
      // #43790 — close the dispatcher's request gate in the same synchronous window, before sockets end and the
      // scope-deferred db.close() runs, so a request racing shutdown is refused at the gate (or, if already in flight,
      // classified as the expected shutdown race) instead of throwing `RangeError: Cannot use a closed database`.
      t.dispatcher.beginShutdown()
      t.idleQuit.stop()
      // GOAWAY before socket teardown lets long-poll clients redial
      // deliberately instead of discovering shutdown through EOF.
      t.dispatcher.shutdown()
      stopPlugins()
      // Close recall explicitly for ordering (the scope.defer in withRecall would
      // catch it too, but we want it before sockets so the focus poller and
      // summarizer don't keep writing as the db closes).
      void t.recall?.close()
      // Close all client sockets cleanly.
      for (const [, client] of t.registry.clients) {
        try {
          client.socket.end()
        } catch {
          /* ignore */
        }
      }
      t.registry.clearTransports()
      // Cascade everything else through scope.dispose. Server.close + socket
      // file unlink + db close + watcher close all live in scope-deferred
      // disposers registered by their factories.
      void t.scope[Symbol.asyncDispose]().catch(() => {})
      // Force-exit hammer WILL fire after 250ms regardless
      // of what scope dispose is doing. The previous `.unref()` here was a
      // bug — an unref'd timer doesn't keep the event loop alive long enough
      // to fire its own callback if every other handle is also unref'd or if
      // a sync-heavy task starves the loop. The donor-daemon zombie pattern
      // tracked at @km/bearly/hot-reload-zombie-exit-not-forced (96% CPU
      // ghost daemon after SIGHUP handoff) traces here: the exit hammer
      // never landed. The 250ms cost vs. previous "maybe sub-250ms" is a
      // worthwhile trade for guaranteed termination.
      const exitCode = process.exitCode ?? 0
      setTimeout(() => process.exit(exitCode), 250)
    }

    opts.publishShutdown(shutdown)

    async function run(): Promise<void> {
      // daemon-run owns bind-error reporting, scope disposal and exit. Do not
      // reject its top-level run() while that handler is still disposing.
      const binding = await t.socket.binding.catch(() => "failed" as const)
      if (binding !== "listening" || t.scope.signal.aborted) return
      socketListening = true
      runStartupRetentionOnce()
      return new Promise((resolve) => {
        if (t.scope.signal.aborted) {
          resolve()
          return
        }
        t.scope.signal.addEventListener("abort", () => resolve(), { once: true })
      })
    }

    return {
      ...t,
      runtime: { run, shutdown },
      run,
    }
  }
}
