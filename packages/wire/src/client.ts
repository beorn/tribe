/**
 * Daemon client — connect to a Unix-socket JSON-RPC daemon, send requests
 * and notifications, receive responses and pushed notifications.
 *
 * Three layers, lowest to highest:
 *
 *  1. `connectToDaemon(socketPath, opts?)` — plain connect; rejects on
 *     ECONNREFUSED / ENOENT / connect deadline. Per-call timeout configurable.
 *  2. `connectOrStart(socketPath, opts)` — connect; if no daemon, start one
 *     through a stable standalone lifecycle owner and retry with exponential
 *     backoff.
 *  3. `createReconnectingClient(opts)` — proxy that wraps a current client
 *     and transparently reconnects (via connectOrStart) on socket close,
 *     replaying registered notification handlers.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs"
import { createConnection, type Socket } from "node:net"
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createLogger } from "loggily"
import { createLineParser } from "./parser.ts"
import {
  evaluateHabLaunchedClient,
  evaluateSocketOwnerForSocket,
  evaluateSpawnSourceForScript,
  socketOwnerForBinder,
} from "./lib/spawn-pin-gate.ts"
import { isNotification, isResponse, makeNotification, makeRequest, type JsonRpcRequest } from "./rpc.ts"
import { sanitizeStandaloneDaemonEnvironment } from "./daemon-environment.ts"
import { createTimers } from "./timers.ts"
import { readIoReadBytes, readPeerPid, sampleConnectedDaemon, type StallSample } from "./stall-sample.ts"

const log = createLogger("tribe-client:client")

// ---------------------------------------------------------------------------
// Daemon client
// ---------------------------------------------------------------------------

export type DaemonClient = {
  /** Send a JSON-RPC request and wait for response */
  call(method: string, params?: Record<string, unknown>, opts?: DaemonCallOpts): Promise<unknown>
  /** Send a notification (no response expected) */
  notify(method: string, params?: Record<string, unknown>): void
  /** Register a handler for server-pushed notifications */
  onNotification(handler: (method: string, params?: Record<string, unknown>) => void): void
  /** Close the connection */
  close(): void
  /** The raw socket */
  socket: Socket
}

export type DaemonCallOpts = {
  /** Override the generic request deadline for this call. */
  timeoutMs?: number
}

/** The advice a generic call timeout carries; a send replaces it with how to check whether it landed (#43396). */
export const DAEMON_CALL_TIMEOUT_ADVICE = "; check Tribe daemon health before retrying"

class DaemonCallTimeoutError extends Error {
  readonly code = "TRIBE_DAEMON_CALL_TIMEOUT" as const

  constructor(
    readonly method: string,
    readonly timeoutMs: number,
    readonly stallSample?: StallSample,
  ) {
    const base = `Request ${method} timed out after ${timeoutMs}ms${DAEMON_CALL_TIMEOUT_ADVICE}`
    super(stallSample === undefined ? base : `${base}; stallSample=${JSON.stringify(stallSample)}`)
    this.name = "DaemonCallTimeoutError"
  }
}

/**
 * The connect deadline expiring — named, because an unnameable timeout is one nobody can classify.
 *
 * A refused connect (`ECONNREFUSED`/`ENOENT`) is a measurement: the daemon is not there. This is the
 * different case — the socket answered nothing within the bound — and a consumer that reports service
 * health must be able to tell the two apart (bead 27871). Before this, only `DaemonCallTimeoutError`
 * carried a code and the connect deadline carried none.
 */
class DaemonConnectTimeoutError extends Error {
  readonly code = "TRIBE_DAEMON_CONNECT_TIMEOUT" as const

  constructor(
    readonly socketPath: string,
    readonly timeoutMs: number,
  ) {
    super(`connect to ${socketPath} timed out after ${timeoutMs}ms`)
    this.name = "DaemonConnectTimeoutError"
  }
}

/**
 * The closed-connection rejections this module raises, named beside their
 * throw sites (28900 M2) so a reworded throw cannot silently end a caller's
 * retry: the reconnecting proxy's pre-write "daemon connection closed;
 * reconnecting", the raw client's "Connection closed" (possibly after the
 * write), and the socket error a close rejects pending calls with.
 * DaemonCallTimeoutError is deliberately NOT in this class: a timeout is not
 * a closed connection.
 */
export function isClosedConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.message === "Connection closed" || err.message.includes("daemon connection closed")) return true
  const code = (err as { code?: unknown }).code
  return code === "ECONNRESET" || code === "EPIPE" || code === TRIBE_RECONNECTING_CODE
}

/** The reconnecting proxy's refusal while it has no live connection; raised BEFORE any write. */
const RECONNECTING_REFUSAL = "daemon connection closed; reconnecting"
const TRIBE_RECONNECTING_CODE = "TRIBE_RECONNECTING"

/**
 * #44350 / #44375: the one closed-connection rejection that proves the request was never written: the reconnecting
 * proxy refuses before the write while the daemon is gone (socket missing or refusing, as during a restart). Matched
 * by error code (`TRIBE_RECONNECTING`), never message text, so rewording the message cannot silently end list-send
 * retries. A retry of such a call cannot duplicate it, even with no message_id to dedupe by. Every other member of
 * {@link isClosedConnectionError} may follow a write that committed.
 */
export function isUnwrittenClosedConnectionError(err: unknown): boolean {
  return err instanceof Error && (err as { code?: unknown }).code === TRIBE_RECONNECTING_CODE
}

/** A per-call deadline expiry: which call, and how long it waited. */
export type DaemonCallTimeout = Error & {
  readonly code: "TRIBE_DAEMON_CALL_TIMEOUT"
  readonly method: string
  readonly timeoutMs: number
}

/** This module's per-call deadline expiry, by class or by its name+code pair. */
export function isDaemonCallTimeoutError(err: unknown): err is DaemonCallTimeout {
  if (err instanceof DaemonCallTimeoutError) return true
  return (
    err instanceof Error &&
    err.name === "DaemonCallTimeoutError" &&
    (err as { code?: unknown }).code === "TRIBE_DAEMON_CALL_TIMEOUT"
  )
}

/** Default delay before one stall-time /proc sample. @cto 666b47e8 / #27089. */
export const STALL_SAMPLE_AFTER_MS = 5_000

export type ConnectToDaemonOpts = {
  /** Connect wait and per-call request timeout. Default: 10000 ms. */
  callTimeoutMs?: number
  /**
   * Delay before one stall-time sample of the daemon. Default 5000 ms.
   * A call whose deadline is at or below this delay is not sampled.
   */
  stallSampleAfterMs?: number
  /** @internal test seam — replace the /proc+WAL collector. */
  stallSample?: () => StallSample | Promise<StallSample>
  /** @internal test seam — retry cadence for an absent/refused socket. Default 250 ms. */
  connectRetryIntervalMs?: number
  /** @internal test seam (#44112) — virtual clock for the connect retry window; defaults to Date.now. */
  connectNowMs?: () => number
  /** @internal test seam (#44112) — virtual sleep between connect retries; defaults to a real timer. */
  connectSleepMs?: (ms: number) => Promise<void>
  /**
   * Retry ceiling for an absent/refused socket. Default 6000 ms. 0 disables the restart wait, for a caller
   * that owns its own connect retry.
   */
  connectRetryWindowMs?: number
  /**
   * 39440 — destroy the connection when a GENERIC (not caller-supplied) call deadline expires, so the daemon
   * can see the caller is gone before it retires mailbox rows. A one-shot CLI (`tribe inbox --consume`) uses
   * this: it never reuses the connection after a failed call, and a daemon that spent the deadline blocked in
   * a SQLite write cannot notice a graceful close until its event loop resumes. Default false: a long-lived
   * adapter keeps its socket across a single slow call (and the existing three-strike rule still applies).
   * Explicit per-call deadlines (`timeoutMs`) never destroy — a long-poll's own deadline is a healthy hold.
   */
  destroyOnCallTimeout?: boolean
}

/**
 * Retry cadence and ceiling for a socket that is ABSENT or REFUSED because the daemon is restarting (28674).
 *
 * A wire restart leaves the socket absent for ~2-4 s: the old wire exits, the new one spawns ~2 s later, and it
 * re-pins the socket ~1.3 s after that (measured over the retained 7 days in decisions.jsonl and the wire spawn
 * log). Before this, only the INITIAL connect was unretried, so a scheduled job or a seat CLI that connected
 * inside that window read a healthy restart as `no-daemon` and failed — and for a Tribe-reading job the failure
 * pages. The window is never longer than the caller's own deadline, so no caller waits more than it asked for.
 */
export const CONNECT_RETRY_INTERVAL_MS = 250
export const CONNECT_RETRY_WINDOW_MS = 6_000

/** Codes that mean "the daemon is not there (yet)" — a restart, not a refusal. Anything else fails at once. */
function isDaemonAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ECONNREFUSED"
}

/**
 * Connect to the daemon, retrying an ABSENT or REFUSED socket every `CONNECT_RETRY_INTERVAL_MS` until
 * min(callTimeoutMs, `CONNECT_RETRY_WINDOW_MS`), then surfacing the LAST connect error — which callers read as
 * `no-daemon` (util.ts withDaemonCall), exactly as before (28674). A socket that is present but never accepts
 * fails at once with the connect deadline, and so does EACCES, EPERM, and every other error: only "not there
 * yet" is retried.
 */
export async function connectToDaemon(socketPath: string, opts?: ConnectToDaemonOpts): Promise<DaemonClient> {
  const callTimeoutMs = opts?.callTimeoutMs ?? 10_000
  const intervalMs = Math.max(1, opts?.connectRetryIntervalMs ?? CONNECT_RETRY_INTERVAL_MS)
  const windowMs = Math.max(0, opts?.connectRetryWindowMs ?? CONNECT_RETRY_WINDOW_MS)
  const nowMs = opts?.connectNowMs ?? Date.now
  const sleepMs =
    opts?.connectSleepMs ??
    ((ms: number) =>
      new Promise<void>((resolveSleep) => {
        setTimeout(resolveSleep, ms)
      }))
  const startedAt = nowMs()
  const deadlineAt = startedAt + Math.max(0, callTimeoutMs)
  const retryUntil = Math.min(deadlineAt, startedAt + windowMs)
  let attempts = 0
  let lastAbsentError: Error | undefined
  for (;;) {
    // The ceiling is checked AGAIN on the way OUT of the sleep, not only before it. A sleep can wake far later
    // than it asked (a loaded event loop, a paused process), and an attempt started after that wake is an attempt
    // started after the caller's deadline: with callTimeoutMs 150 and the retry sleep delayed 25 ms -> 500 ms, the
    // old loop began a fresh connect at 504 ms and CONNECTED at 512 ms, 362 ms past the budget asked for. A wake
    // that overran therefore fails with the absent error it already held (@dev/1, 28674 peer review).
    if (lastAbsentError !== undefined && nowMs() + intervalMs > retryUntil) throw lastAbsentError
    attempts++
    try {
      const client = await connectToDaemonOnce(socketPath, opts, deadlineAt)
      if (attempts > 1) {
        log.info?.(
          `connected to ${socketPath} after ${nowMs() - startedAt} ms and ${attempts} attempts ` +
            `(the socket was absent or refused, so the connect was retried every ${intervalMs} ms)`,
        )
      }
      return client
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      if (!isDaemonAbsent(err)) throw err
      lastAbsentError = err
      const now = nowMs()
      if (now + intervalMs > retryUntil) {
        // No log here: the error is already loud (it propagates, and every caller reports it), and a per-caller
        // warning on a real outage is noise the test harness rightly refuses.
        throw err
      }
      await sleepMs(intervalMs)
    }
  }
}

/** One connect attempt. Its deadline is the caller's ABSOLUTE `deadlineAt`, so retries never extend the budget. */
/**
 * Whether a refusal is the daemon's typed "no identity verdict yet", the only refusal the client re-asks (#38914).
 * Two shapes carry it, both proven to have had no business effect: a one-shot call's
 * `{kind: "unauthenticated", reason: "identity-undecided"}`, and a register's `{kind: "identity-undecided"}`
 * (with-dispatcher.ts refuses an undecided register before it registers anything). The register shape is accepted for
 * `register` only, so any other call carrying it stays terminal. #30030: without this, every undecided register was
 * refused outright while one-shot callers waited for the verdict.
 */
function isIdentityUndecidedRefusal(code: unknown, data: unknown, method: string | undefined): boolean {
  if (code !== -32003 || data === null || typeof data !== "object" || !("kind" in data)) return false
  if (data.kind === "unauthenticated") return "reason" in data && data.reason === "identity-undecided"
  return method === "register" && data.kind === "identity-undecided"
}

function connectToDaemonOnce(
  socketPath: string,
  opts: ConnectToDaemonOpts | undefined,
  deadlineAt: number,
): Promise<DaemonClient> {
  const callTimeoutMs = opts?.callTimeoutMs ?? 10_000
  const stallSampleAfterMs = opts?.stallSampleAfterMs ?? STALL_SAMPLE_AFTER_MS
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(socketPath)
    type PendingCall = {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      timer?: ReturnType<typeof globalThis.setTimeout>
      sampleTimer?: ReturnType<typeof globalThis.setTimeout>
      retryTimer?: ReturnType<typeof globalThis.setTimeout>
      stallSample?: StallSample
      waitingForRetry?: boolean
      onIdentityUndecided?: (error: Error) => boolean
      /** The RPC method: only `register` re-asks the register refusal's own undecided shape (#30030). */
      method?: string
    }
    const pending = new Map<number | string, PendingCall>()
    const notificationHandlers: Array<(method: string, params?: Record<string, unknown>) => void> = []
    let nextId = 1
    let peerPid: number | null = null

    const ac = new AbortController()
    const timers = createTimers(ac.signal)
    let connectSettled = false
    // Ref'd so a caller whose only handle is this connecting socket cannot
    // drain the loop and miss the deadline (WATCH #27100: 5h ep_poll hang).
    const connectHold = setTimeout(() => {}, callTimeoutMs + 1_000)
    const failConnect = (err: Error) => {
      if (connectSettled) return
      connectSettled = true
      clearTimeout(connectHold)
      timers.clearTimeout(connectTimer)
      ac.abort()
      if (!socket.destroyed) socket.destroy()
      reject(err)
    }
    // Bound by the caller's ABSOLUTE deadline, not a fresh callTimeoutMs per attempt, so a retry can never extend
    // the budget past what was asked for (28674).
    const connectTimer = timers.setTimeout(
      () => {
        failConnect(new DaemonConnectTimeoutError(socketPath, callTimeoutMs))
      },
      Math.max(1, deadlineAt - Date.now()),
    )
    const onConnectError = (err: Error) => {
      failConnect(err)
    }

    function clearCallTimers(p: PendingCall): void {
      if (p.timer !== undefined) timers.clearTimeout(p.timer)
      if (p.sampleTimer !== undefined) timers.clearTimeout(p.sampleTimer)
      if (p.retryTimer !== undefined) timers.clearTimeout(p.retryTimer)
      p.timer = p.sampleTimer = p.retryTimer = undefined
    }

    function rejectPending(err: Error): void {
      for (const [, p] of pending) {
        clearCallTimers(p)
        p.reject(err)
      }
      pending.clear()
      ac.abort()
    }

    const parse = createLineParser((msg) => {
      if (isResponse(msg)) {
        const p = pending.get(msg.id)
        if (p) {
          // The refused RPC id remains indexed so close/error can still reject
          // this logical call during its delay. Duplicate replies cannot replay it.
          if (p.waitingForRetry) return
          const error = msg.error
            ? Object.assign(new Error(msg.error.message), { code: msg.error.code, data: msg.error.data })
            : undefined
          const data = msg.error?.data
          if (error && isIdentityUndecidedRefusal(msg.error?.code, data, p.method) && p.onIdentityUndecided?.(error)) {
            return
          }
          pending.delete(msg.id)
          clearCallTimers(p)
          if (error) p.reject(error)
          else p.resolve(msg.result)
        }
      } else if (isNotification(msg)) {
        for (const h of notificationHandlers) h(msg.method, msg.params)
      }
    })

    socket.on("data", parse)
    socket.on("error", onConnectError)
    socket.once("connect", () => {
      if (connectSettled) {
        socket.destroy()
        return
      }
      connectSettled = true
      clearTimeout(connectHold)
      timers.clearTimeout(connectTimer)
      socket.removeListener("error", onConnectError)
      socket.on("error", (err) => {
        // #43790 level row 1: a peer closing its end (ECONNRESET/EPIPE) is one line, not an error; every other
        // socket error stays an error, named with its code.
        const code = (err as NodeJS.ErrnoException).code
        if (code === "ECONNRESET" || code === "EPIPE") {
          log.warn?.(`Connection reset by peer (${code}): ${err.message}`)
        } else {
          log.error?.(`Connection error${code ? ` (${code})` : ""}: ${err.message}`)
        }
        rejectPending(err)
      })
      socket.on("close", () => {
        rejectPending(new Error("Connection closed"))
      })
      // task/wire-postreg-close-cto — a server-side socket.destroy() reliably delivers 'end' to
      // this client (peer EOF), but under contention 'close' can simply
      // never follow: reproduced directly on task/wire-postreg-close-cto —
      // an instrumented run showed the accepted socket close on the
      // daemon's side in under 10ms every time, while the client's raw
      // socket fired 'connect' then 'end' and NOTHING else for the rest of
      // a 40s window. Node's documented allowHalfOpen:false behavior is to
      // auto-finish the writable side on EOF and tear the handle down,
      // which should end in 'close' — Bun does not reliably complete that
      // sequence under load. 'close' is the ONLY event this module (and
      // createReconnectingClient's reconnect trigger, see setupReconnect
      // below) reacts to, so a socket stuck half-open here is a socket
      // that never gets noticed as dead. Forcing our own destroy() on
      // 'end' makes closure unconditional on Bun's internal bookkeeping:
      // once the peer says "no more data," the link is over.
      socket.on("end", () => {
        if (!socket.destroyed) socket.destroy()
      })

      let timeouts = 0
      void (async () => {
        const peer = await readPeerPid(socket)
        if (peer.ok) peerPid = peer.pid
      })()
      const client: DaemonClient = {
        call(method, params, callOpts) {
          // Closure retires the managed timers, so a later call cannot arm its deadline (28504).
          if (ac.signal.aborted || socket.destroyed) return Promise.reject(new Error("Connection closed"))
          const explicitTimeoutMs = callOpts?.timeoutMs
          // A zero explicit budget is the caller's deadline already spent. Arming it builds
          // DaemonCallTimeoutError("timed out after 0ms"), which the inbox-wait classifier reads as a
          // transport-close (30593). Refuse before any write or timer.
          if (explicitTimeoutMs !== undefined && (!Number.isFinite(explicitTimeoutMs) || explicitTimeoutMs <= 0)) {
            return Promise.reject(
              new Error(`refusing non-positive explicit request budget (${explicitTimeoutMs}ms) for ${method}`),
            )
          }
          return new Promise((res, rej) => {
            let id = nextId++
            const requestTimeoutMs =
              explicitTimeoutMs !== undefined && Number.isFinite(explicitTimeoutMs) ? explicitTimeoutMs : callTimeoutMs
            const requestDeadlineAt = Date.now() + requestTimeoutMs
            // Freeze JSON semantics before inserting pending state: caller mutation
            // and custom toJSON must not change a retry's payload/message_id.
            const request = makeRequest(id, method, params)
            const pendingCall: PendingCall = { resolve: res, reject: rej, method }
            let lastIdentityRefusal: Error | undefined
            const startedAt = Date.now()
            let identityAsks = 0
            const expire = () => {
              if (!pending.delete(id)) return
              clearCallTimers(pendingCall)
              // Only an idle delay has a conclusive no-business-effect result.
              // An unanswered active retry can already have taken effect.
              if (pendingCall.waitingForRetry && lastIdentityRefusal) {
                // The final refusal names how hard it tried (@cto d27b3068); code and data stay the daemon's, so
                // every classifier of the typed refusal still recognises it.
                const waitedS = ((Date.now() - startedAt) / 1000).toFixed(1)
                const refusal = lastIdentityRefusal as Error & { code?: unknown; data?: unknown }
                rej(
                  Object.assign(
                    new Error(`identity undecided after ${identityAsks} asks over ${waitedS} s: ${refusal.message}`),
                    { code: refusal.code, data: refusal.data, cause: refusal },
                  ),
                )
                return
              }
              const error = new DaemonCallTimeoutError(method, requestTimeoutMs, pendingCall.stallSample)
              if (lastIdentityRefusal) Object.assign(error, { cause: lastIdentityRefusal })
              rej(error)
              // 39440 — a caller that gave up must look gone to the daemon, or a response written after the
              // deadline lands in a socket nobody reads and the rows it carried are retired unseen.
              if (opts?.destroyOnCallTimeout === true && explicitTimeoutMs === undefined) {
                log.warn?.(
                  `${method} timed out after ${requestTimeoutMs}ms; destroying the connection so the daemon sees the caller left`,
                )
                socket.destroy()
                return
              }
              // A caller-owned long-poll deadline is not daemon-health evidence.
              if (explicitTimeoutMs === undefined && ++timeouts >= 3) {
                log.warn?.(`${timeouts} consecutive timeouts, destroying connection`)
                socket.destroy()
              }
            }
            pendingCall.onIdentityUndecided = (error) => {
              lastIdentityRefusal = error
              identityAsks++
              pendingCall.waitingForRetry = true
              // #38914/#30030 (@cto d27b3068): re-ask an UNDECIDED refusal (only that typed reason reaches this hook;
              // a decided deny never does) until the call's own deadline, backing off 250 ms doubling to a 1 s cap.
              // The daemon keeps probing after it answers undecided and caches the landed verdict, so a re-ask is
              // served from that cache; one re-ask covered ~2.25 s while the loaded host's p95 was 2.75 s (max 10.6 s).
              // Past the deadline the call rejects with the counted refusal (expire), never a silent success.
              const delayMs = Math.min(250 * 2 ** (identityAsks - 1), 1_000)
              if (Date.now() + delayMs < requestDeadlineAt) {
                pendingCall.retryTimer = timers.setTimeout(() => {
                  pendingCall.retryTimer = undefined
                  if (pending.get(id) !== pendingCall) return
                  if (Date.now() >= requestDeadlineAt) {
                    expire()
                    return
                  }
                  if (ac.signal.aborted || socket.destroyed) {
                    rejectPending(new Error("Connection closed"))
                    return
                  }
                  pending.delete(id)
                  id = nextId++
                  pendingCall.waitingForRetry = false
                  pending.set(id, pendingCall)
                  socket.write(`${JSON.stringify({ ...(JSON.parse(request) as JsonRpcRequest), id })}\n`)
                }, delayMs)
              }
              return true
            }
            pending.set(id, pendingCall)
            socket.write(request)
            const ioBaseline = peerPid !== null ? readIoReadBytes(peerPid) : null
            // Generic 10 s CLI deadlines sample once at 5 s. Explicit long-polls
            // are supposed to wait; sampling them would fire on healthy holds.
            if (explicitTimeoutMs === undefined && stallSampleAfterMs < requestTimeoutMs) {
              pendingCall.sampleTimer = timers.setTimeout(() => {
                void (async () => {
                  try {
                    const take = opts?.stallSample ? opts.stallSample() : sampleConnectedDaemon(socket, ioBaseline)
                    pendingCall.stallSample = await take
                  } catch (error) {
                    pendingCall.stallSample = {
                      sampledAtMs: Date.now(),
                      unavailable: error instanceof Error ? error.message : String(error),
                    }
                  }
                })()
              }, stallSampleAfterMs)
            }
            pendingCall.timer = timers.setTimeout(
              () => {
                pendingCall.timer = undefined
                expire()
              },
              Math.max(0, requestDeadlineAt - Date.now()),
            )
          }).then((v) => {
            timeouts = 0
            return v
          })
        },
        notify(method, params) {
          socket.write(makeNotification(method, params))
        },
        onNotification(handler) {
          notificationHandlers.push(handler)
        },
        close() {
          rejectPending(new Error("Connection closed"))
          socket.end()
        },
        socket,
      }

      resolvePromise(client)
    })
  })
}

// ---------------------------------------------------------------------------
// Auto-start daemon
// ---------------------------------------------------------------------------

export type ConnectOrStartOpts = {
  /** Path to the daemon entry script (required to spawn). */
  daemonScript?: string
  /** Extra args appended after `--socket <socketPath>` when spawning. */
  daemonArgs?: string[]
  /** Per-call request timeout once connected. */
  callTimeoutMs?: number
  /** If set, do not spawn a daemon when connection fails; throw instead. */
  noSpawn?: boolean
  /** Max reconnect attempts after spawning. Default 10. */
  maxStartupAttempts?: number
  /**
   * How many times to retry connecting to an *existing* daemon before deciding
   * it is dead and reclaiming/spawning. Default 10. See `connectExisting` for
   * why a single connect is unsafe.
   */
  connectAttempts?: number
  /** @internal test seam — override the connect primitive. */
  connectFn?: (path: string, o?: ConnectToDaemonOpts) => Promise<DaemonClient>
}

const OPERATOR_CAPABILITY_FD_ENV = "TRIBE_OPERATOR_CAPABILITY_FD"

function createOperatorCapabilityReader(): () => string | null {
  let read = false
  let capability: string | null = null
  return () => {
    if (read) return capability
    const raw = process.env[OPERATOR_CAPABILITY_FD_ENV]
    if (raw === undefined) {
      read = true
      return null
    }
    const fd = Number(raw)
    if (!Number.isSafeInteger(fd) || fd < 3) {
      throw new Error(`${OPERATOR_CAPABILITY_FD_ENV} must name an inherited fd >= 3, received ${JSON.stringify(raw)}`)
    }
    const loaded = readFileSync(fd, "utf8").trim()
    if (!loaded) throw new Error(`${OPERATOR_CAPABILITY_FD_ENV} contained an empty operator capability`)
    capability = loaded
    read = true
    return capability
  }
}

export type StandaloneDaemonSupervisorOpts = {
  daemonScript: string
  /** The socket the supervised daemon will bind; the 24906 ownership gates read it. */
  socketPath: string
  daemonArgs?: string[]
  operatorCapability?: string | null
  runtimePath?: string
  waitForPid?: number
}

function resolveWireCliScript(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(moduleDir, "cli.ts"), resolve(moduleDir, "cli.mjs"), resolve(moduleDir, "../cli.mjs")]
  const script = candidates.find((candidate) => existsSync(candidate))
  if (!script) {
    throw new Error(`connectOrStart: cannot locate the tribe-wire lifecycle owner beside ${moduleDir}`)
  }
  return script
}

/**
 * Where a DETACHED supervisor's own diagnostics go.
 *
 * A detached process has no terminal to inherit, so `stdio: "ignore"` meant the
 * supervisor could describe a dying daemon perfectly and nobody would ever read
 * it — the 2026-08-13 operator saw an empty log because there was no log. When
 * the operator has named a log file (the existing LOG_FILE convention, which
 * DEBUG_LOG maps onto), send the supervisor's stdout and stderr there.
 *
 * Returns "ignore" only when no log file was requested. Failing to honor one
 * that WAS requested is reported, never silently downgraded.
 */
function resolveSupervisorLogFd(env: NodeJS.ProcessEnv): number | "ignore" {
  const logPath = env.LOG_FILE ?? env.DEBUG_LOG
  if (!logPath) return "ignore"
  try {
    return openSync(logPath, "a")
  } catch (error) {
    log.warn?.(
      `cannot open ${logPath} for the daemon supervisor's log (${error instanceof Error ? error.message : String(error)}) — ` +
        `the supervisor will run, but nothing will record why a daemon generation dies`,
    )
    return "ignore"
  }
}

export function spawnStandaloneDaemonSupervisor(opts: StandaloneDaemonSupervisorOpts): ReturnType<typeof spawn> {
  const capability = opts.operatorCapability?.trim() || null
  const env = sanitizeStandaloneDaemonEnvironment(process.env)
  // 24906 — hab restarts the daemon it owns, so nothing starts one in its
  // place: not connectOrStart, not hook autostart, not a hot reload. Every
  // standalone supervisor is minted here, so the refusal lives here, thrown
  // before anything spawns. The daemon binds with the sanitized env, so its
  // owner is read from that env, not from the caller's.
  const launchGate = evaluateHabLaunchedClient({ env: process.env, socketPath: opts.socketPath })
  if (!launchGate.allow) throw Object.assign(new Error(launchGate.reason), { code: "EHABOWNED" })
  const ownerGate = evaluateSocketOwnerForSocket(opts.socketPath, socketOwnerForBinder(env))
  if (!ownerGate.allow) throw Object.assign(new Error(ownerGate.reason), { code: "EHABOWNED" })
  if (ownerGate.reason) log.warn?.(ownerGate.reason)
  delete env[OPERATOR_CAPABILITY_FD_ENV]
  delete env.TRIBE_OPERATOR_CAPABILITY
  if (capability) env[OPERATOR_CAPABILITY_FD_ENV] = "3"
  const supervisorArgs = [
    resolveWireCliScript(),
    "__standalone-supervisor",
    ...(opts.waitForPid === undefined ? [] : ["--wait-for-pid", String(opts.waitForPid)]),
    "--",
    opts.daemonScript,
    ...(opts.daemonArgs ?? []),
  ]
  const logFd = resolveSupervisorLogFd(process.env)
  const child = spawn(opts.runtimePath ?? process.execPath, supervisorArgs, {
    detached: true,
    stdio: capability ? ["ignore", logFd, logFd, "pipe"] : ["ignore", logFd, logFd],
    env,
  })
  // The child holds its own duplicate of the descriptor from here on.
  if (logFd !== "ignore") closeSync(logFd)
  if (capability) {
    const capabilityPipe = child.stdio[3]
    if (!capabilityPipe || !("end" in capabilityPipe)) {
      child.kill()
      throw new Error("daemon spawn did not expose the operator capability pipe")
    }
    capabilityPipe.on("error", (error) => log.warn?.(`operator capability pipe failed: ${error.message}`))
    capabilityPipe.end(capability)
  }
  child.unref()
  return child
}

function spawnLifecycleOwnerWithOperatorCapability(
  script: string,
  socketPath: string,
  args: string[],
  readOperatorCapability: () => string | null,
): ReturnType<typeof spawn> {
  return spawnStandaloneDaemonSupervisor({
    daemonScript: script,
    socketPath,
    daemonArgs: args,
    operatorCapability: readOperatorCapability(),
  })
}

/**
 * Connect to an *existing* daemon, retrying on a transient ECONNREFUSED.
 *
 * Why this exists: a single connect cannot distinguish "stale socket, daemon
 * dead" from "live daemon, momentarily unreachable". On macOS/BSD a connect to
 * a LIVE Unix-domain socket returns ECONNREFUSED when the accept backlog is
 * full; the same transient refusal happens during the daemon's hot-reload
 * re-exec window and while a socket is being churned by a mis-fired respawn.
 * Treating that refusal as "dead" is exactly what made `connectOrStart` unlink
 * a live daemon's socket and spawn a competitor — the split-brain that left
 * every pane reporting "active-pane-no-tribe" / "no alive hats".
 *
 * Retrying a few times with backoff connects to a live-but-busy daemon; only a
 * genuinely dead/stale socket keeps refusing for the whole window. ENOENT (no
 * socket file at all) short-circuits to `null` on the first try — there is
 * nothing to wait for, the caller should spawn. Non-refusal errors propagate.
 *
 * Returns a connected client, or `null` when the socket stays unreachable.
 */
export async function connectExisting(
  socketPath: string,
  opts?: {
    callTimeoutMs?: number
    /** Total connect attempts before giving up. Default 10. */
    attempts?: number
    /** @internal test seam — override the connect primitive. */
    connectFn?: (path: string, o?: ConnectToDaemonOpts) => Promise<DaemonClient>
    /** @internal test seam — override the backoff delay. */
    delayFn?: (ms: number) => Promise<void>
  },
): Promise<DaemonClient | null> {
  const attempts = Math.max(1, opts?.attempts ?? 10)
  const connectFn = opts?.connectFn ?? connectToDaemon
  const delayFn = opts?.delayFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      // A ZERO retry window on purpose: this loop IS the connect-retry layer for the spawn path, so the one inside
      // connectToDaemon (28674) must not multiply under it. Two layers would stack a 6 s wait per attempt onto this
      // backoff, and ENOENT must stay fast here anyway — no socket file means the caller should spawn, not wait
      // (the reason this function short-circuits ENOENT below). Direct connectToDaemon callers — the seat CLIs,
      // seat-await, coordination-watch, tribe-incident and the Tribe-reading jobs — keep the 28674 retry.
      return await connectFn(socketPath, { callTimeoutMs: opts?.callTimeoutMs, connectRetryWindowMs: 0 })
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code
      // No socket file → daemon truly absent; don't burn the retry budget.
      if (code === "ENOENT") return null
      // Anything other than "refused" is not the transient case → surface it.
      if (code !== "ECONNREFUSED") throw err
      // Refused: stale OR live-but-busy. Back off and retry before deciding.
      if (attempt < attempts - 1) await delayFn(Math.min(50 * 2 ** attempt, 1000))
    }
  }
  return null
}

async function connectOrStartWithCapability(
  socketPath: string,
  opts: ConnectOrStartOpts | undefined,
  readOperatorCapability: () => string | null,
): Promise<DaemonClient> {
  // Connect to an existing daemon, retrying transient refusals so we never
  // mistake a live-but-busy daemon for a dead one (see `connectExisting`).
  const existing = await connectExisting(socketPath, {
    callTimeoutMs: opts?.callTimeoutMs,
    attempts: opts?.connectAttempts,
    connectFn: opts?.connectFn,
  })
  if (existing) return existing

  if (opts?.noSpawn) {
    throw Object.assign(new Error(`connectOrStart: no reachable daemon at ${socketPath} (noSpawn)`), {
      code: "ECONNREFUSED",
    })
  }

  // No daemon answered after retries. A socket FILE may still be present —
  // stale, or owned by a daemon that recovered in the last few ms. NEVER unlink
  // a socket a live daemon owns: that orphans every other client and forces the
  // split-brain spawn this whole function exists to avoid. Probe once more;
  // only reclaim a confirmed-dead file.
  if (existsSync(socketPath)) {
    if (await isSocketAlive(socketPath)) {
      const revived = await connectExisting(socketPath, {
        callTimeoutMs: opts?.callTimeoutMs,
        attempts: 3,
        connectFn: opts?.connectFn,
      })
      if (revived) return revived
      // Alive at the kernel level but no client handshake completes — surface
      // rather than destroy a live socket and spawn a competitor.
      throw Object.assign(
        new Error(`connectOrStart: socket ${socketPath} is alive but unreachable; refusing to unlink a live daemon`),
        { code: "EBUSY" },
      )
    }
    try {
      unlinkSync(socketPath)
    } catch {
      /* ignore */
    }
  }

  const socketDir = dirname(socketPath)
  if (!existsSync(socketDir)) mkdirSync(socketDir, { recursive: true })

  const script = opts?.daemonScript
  if (!script) {
    throw new Error(`connectOrStart: no daemon at ${socketPath} and no daemonScript provided to spawn one`)
  }

  // 21052 — stale-pin auto-spawn gate. During the d463c5b rollout, this exact
  // fallback resurrected a retired daemon pin from a stale source tree the
  // moment the old daemon was terminated for replacement. Refuse a spawn whose
  // source is provably older than the last pin that bound this socket; the
  // refusal leaves the caller in the normal degraded/retry path so a current
  // daemon (or a current adapter's spawn) wins instead.
  const pinGate = evaluateSpawnSourceForScript(script, socketPath)
  if (!pinGate.allow) {
    throw Object.assign(new Error(`connectOrStart: ${pinGate.reason}`), { code: "ESTALEPIN" })
  }
  if (pinGate.reason) log.warn?.(pinGate.reason)

  // The spawner refuses a socket hab owns (EHABOWNED, 24906) before anything
  // starts; like ESTALEPIN, that leaves a reconnecting caller retrying until
  // hab's daemon is back.
  const args = ["--socket", socketPath, ...(opts?.daemonArgs ?? [])]
  spawnLifecycleOwnerWithOperatorCapability(script, socketPath, args, readOperatorCapability)

  const maxAttempts = opts?.maxStartupAttempts ?? 10
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await new Promise<void>((r) => setTimeout(r, Math.min(100 * 2 ** attempt, 2000)))
    const client = await connectExisting(socketPath, {
      callTimeoutMs: opts?.callTimeoutMs,
      attempts: 1,
      connectFn: opts?.connectFn,
    })
    if (client) return client
  }

  throw new Error(`Failed to connect to daemon at ${socketPath} after starting it`)
}

export function connectOrStart(socketPath: string, opts?: ConnectOrStartOpts): Promise<DaemonClient> {
  return connectOrStartWithCapability(socketPath, opts, createOperatorCapabilityReader())
}

// ---------------------------------------------------------------------------
// Reconnecting client
// ---------------------------------------------------------------------------

export type ReconnectingClientOpts = {
  socketPath: string
  /** Called after each successful (re)connect — use for register/subscribe */
  onConnect?: (client: DaemonClient) => Promise<void>
  /** Called on disconnect (before reconnect attempt) */
  onDisconnect?: () => void
  /** Called on successful reconnect */
  onReconnect?: () => void
  /** Called once after the bounded reconnect loop exhausts every attempt. */
  onReconnectExhausted?: (error: unknown, attempts: number) => void
  /** Max reconnect attempts (default: 30) */
  maxAttempts?: number
  /** Forwarded to connectOrStart on each (re)connect */
  callTimeoutMs?: number
  /** Keep this host connect-only; never create a daemon during initial connect or reconnect. */
  noSpawn?: boolean
  daemonScript?: string
  daemonArgs?: string[]
  maxStartupAttempts?: number
}

/**
 * Tags a connectAndRegister() failure as "the transport connected fine but
 * onConnect's registration handshake was cut off by a TRANSPORT-continuity
 * problem" — as opposed to either (a) a failure to establish the transport
 * at all, or (b) the daemon staying reachable and making a deliberate
 * decision to refuse the request. Only the tagged case is safe to retry on
 * the INITIAL connect (see connectInitialWithRetry below): retrying (a)
 * cannot succeed with the same socketPath/opts, and retrying (b) gets the
 * identical deliberate refusal every time (see isDeliberateDaemonRefusal).
 */
class RegistrationError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

/**
 * True when `error` is a well-formed JSON-RPC error response the daemon
 * itself sent back — see connectToDaemon's response handling:
 * `p.reject(Object.assign(new Error(msg.error.message), { code:
 * msg.error.code, ... }))`. JSON-RPC 2.0 requires `error.code` to be an
 * integer, so a NUMERIC `.code` only ever comes from a daemon that received
 * the request and chose to refuse it (a name conflict, a permission
 * refusal, a protocol version the caller must renegotiate before retrying
 * — stdio-adapter.ts's `isPersonaNameConflictError`/protocol-mismatch
 * handling both key off exactly this shape). Retrying an IDENTICAL request
 * against that gets the identical refusal every time, so it must propagate
 * immediately — same as before this fix — not be swallowed into a silent
 * retry loop. A genuine transport-continuity failure carries no numeric
 * code: Node system errors use STRING codes ("ECONNREFUSED"), a call
 * timeout's code is the string "TRIBE_DAEMON_CALL_TIMEOUT", and
 * connectToDaemon's own close-triggered rejection ("Connection closed")
 * carries no code at all.
 */
function isDeliberateDaemonRefusal(error: unknown): boolean {
  return typeof (error as { code?: unknown } | null)?.code === "number"
}

/**
 * #42100 (@cto 18d07792): the one deliberate refusal a retry CAN change. The daemon refuses a register whose
 * generation a live instance already holds under another launch parent (`identity-generation-duplicate`); that
 * clears the moment the holder leaves, so it is a handoff its claimant waits out, not a verdict. Its sibling
 * `identity-generation-stale` (a successor holds a newer generation) is final and stays a deliberate refusal.
 */
export function isHandoffRefusal(error: unknown): boolean {
  if (!isDeliberateDaemonRefusal(error)) return false
  const data = (error as { data?: unknown }).data
  if (data === null || typeof data !== "object") return false
  const { kind, reason } = data as { kind?: unknown; reason?: unknown }
  return kind === "foreign-identity-transport" && reason === "identity-generation-duplicate"
}

/** The backoff ceiling for any other registration retry. */
const REGISTRATION_RETRY_CAP_MS = 10_000
/** #42100: a handoff usually clears in seconds, so its retries start as quick as any other; a holder that stays may
 *  stay for hours, so they then grow to this ceiling instead of asking every 10 s for good. */
export const HANDOFF_RETRY_CAP_MS = 60_000
/** #42100: how often a handoff refusal that keeps repeating is logged again while it lasts. */
const HANDOFF_STILL_SAID_EVERY_MS = 10 * 60_000

/** The delay before retry `attempt` (1-based) after `lastError`: doubling from 500 ms to the cap that error earns. */
function registrationRetryDelayMs(attempt: number, lastError: unknown): number {
  const cap = isHandoffRefusal(lastError) ? HANDOFF_RETRY_CAP_MS : REGISTRATION_RETRY_CAP_MS
  return Math.min(500 * 2 ** Math.min(attempt - 1, 16), cap)
}

/**
 * #42100: says a run of handoff refusals once when it starts, again every {@link HANDOFF_STILL_SAID_EVERY_MS} while it
 * lasts, and once when it clears, never once per retry. Each line names the holder, from the refusal's own text.
 */
function createHandoffLog(now: () => number = Date.now) {
  let run: { since: number; refusals: number; saidAt: number } | undefined
  return {
    refused(error: unknown): void {
      const text = error instanceof Error ? error.message : String(error)
      const at = now()
      if (run === undefined) {
        run = { since: at, refusals: 1, saidAt: at }
        log.warn?.(`${text}; retrying until that holder leaves (up to every ${HANDOFF_RETRY_CAP_MS / 1000} s)`)
        return
      }
      run.refusals += 1
      if (at - run.saidAt < HANDOFF_STILL_SAID_EVERY_MS) return
      run.saidAt = at
      log.warn?.(
        `${text}; still refused after ${run.refusals} attempts over ${Math.round((at - run.since) / 60_000)} min`,
      )
    },
    cleared(): void {
      if (run === undefined) return
      log.info?.(
        `registered after ${run.refusals} refusals as a live duplicate over ${Math.round((now() - run.since) / 1000)} s`,
      )
      run = undefined
    },
  }
}

/**
 * Create a client that auto-reconnects on disconnect.
 * Wraps connectOrStart + register/subscribe in a single reusable pattern.
 *
 * Notification handlers registered via `client.onNotification(handler)` are
 * persistent — they're replayed on every successful reconnect, so callers
 * never need to re-subscribe.
 *
 * The INITIAL connect retries a registration-handshake failure on an
 * already-established transport, up to `maxAttempts` with the same backoff
 * a reconnect uses, instead of rejecting outright on the first race lost —
 * see the 21089 comment on connectInitialWithRetry. A transport failure (no
 * daemon reachable and nothing to spawn) still rejects immediately.
 */
export async function createReconnectingClient(opts: ReconnectingClientOpts): Promise<DaemonClient> {
  const {
    socketPath,
    onConnect,
    onDisconnect,
    onReconnect,
    onReconnectExhausted,
    maxAttempts = 30,
    callTimeoutMs,
    noSpawn,
    daemonScript,
    daemonArgs,
    maxStartupAttempts,
  } = opts
  const startOpts: ConnectOrStartOpts = { callTimeoutMs, noSpawn, daemonScript, daemonArgs, maxStartupAttempts }
  // Read the inherited descriptor at most once, then carry the capability in
  // this reconnecting client's closure. Every later daemon spawn gets a fresh
  // anonymous pipe, so a consumed/closed launch fd cannot silently strip
  // operator authority after a crash or restart.
  const readOperatorCapability = createOperatorCapabilityReader()
  let closed = false
  let registering: DaemonClient | undefined
  const handoff = createHandoffLog()

  async function connectAndRegister(): Promise<DaemonClient> {
    const candidate = await connectOrStartWithCapability(socketPath, startOpts, readOperatorCapability)
    if (closed) {
      candidate.close()
      candidate.socket.destroy()
      return candidate
    }
    registering = candidate
    try {
      if (onConnect) await onConnect(candidate)
    } catch (error) {
      candidate.close()
      // #42100: a handoff refusal is retried like a lost registration race, every other deliberate refusal is final.
      if (isHandoffRefusal(error)) handoff.refused(error)
      throw isDeliberateDaemonRefusal(error) && !isHandoffRefusal(error) ? error : new RegistrationError(error)
    } finally {
      if (registering === candidate) registering = undefined
    }
    handoff.cleared()
    return candidate
  }

  // 21089 — the initial connect used to be a single unretried
  // connectAndRegister(): if the transport died mid-registration (a real
  // production race — onConnect commonly performs several sequential round
  // trips, e.g. stdio-adapter.ts's register then tribe.members, so there is
  // a genuine, contention-widened window), the whole function rejected
  // outright and setupReconnect() below never ran even once. setupReconnect
  // installs the ONLY listener that ever drives a reconnect, and —
  // transitively, via onDisconnect() — the only thing that arms the
  // reconnectWatchdog backstop, so a lost race on the very first
  // registration permanently orphaned the client: no retry, no reconnect,
  // no watchdog, ever again, even though the socket's own 'close' event
  // fires correctly at the OS level the whole time. Reproduced
  // deterministically on task/wire-reconnect-close-cto (root-caused from
  // task/ci-deflake-version-skew-cto's instrumented harness, which first
  // surfaced this as a ~14%-of-runs CI flake under 4-core CPU contention):
  // destroying the accepted socket while onConnect's second round trip is
  // in flight rejects createReconnectingClient in ~7ms flat, with the raw
  // socket's 'end'/'close' events observed firing on schedule throughout —
  // the bug was never "close fails to fire", it was "nothing is listening
  // yet when it does."
  //
  // Retrying a REGISTRATION failure exactly like a reconnect (same bounded
  // backoff, same maxAttempts) closes the gap. A TRANSPORT failure (no
  // daemon reachable, nothing to spawn) is deliberately NOT retried here —
  // it propagates immediately, unchanged from before: retrying with the
  // same options cannot succeed differently, and the "loud but soft"
  // solo-degrade UX (km 19851, stdio-adapter-degrade.test.ts) depends on
  // that fast, one-time signal rather than a long silent retry storm.
  async function connectInitialWithRetry(): Promise<DaemonClient> {
    const timers = createTimers(new AbortController().signal)
    let lastError: unknown = new Error("Connect exhausted without an attempt")
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // Attempt 0 never delays — the overwhelmingly common case (connects
      // on the first try) must not pay an artificial startup tax.
      if (attempt > 0) await timers.delay(registrationRetryDelayMs(attempt, lastError))
      try {
        return await connectAndRegister()
      } catch (error) {
        if (!(error instanceof RegistrationError)) throw error
        lastError = error.cause
        log.debug?.(`Initial registration attempt ${attempt + 1} failed`)
      }
    }
    throw lastError
  }

  let current = await connectInitialWithRetry()
  let reconnectAc: AbortController | null = null
  // Persistent notification handlers — replayed onto each new connection
  const notificationHandlers: Array<(method: string, params?: Record<string, unknown>) => void> = []

  // task/wire-postreg-close-cto — setupReconnect used to ONLY attach a 'close' listener, on the
  // assumption that the socket is still open at the moment it runs. That
  // assumption breaks for the SAME connection setupReconnect is meant to
  // watch: connectAndRegister() awaits onConnect(candidate), and a
  // real-world onConnect commonly makes further round trips after
  // registration succeeds (e.g. stdio-adapter.ts's post-register
  // tribe.members call). If the transport dies DURING one of those calls,
  // connectToDaemon's own close-triggered rejectPending is what unblocks
  // the pending call (and, transitively, onConnect) — so the 'close' event
  // this function needs to observe fires and finishes dispatching to its
  // (already-attached) listeners BEFORE connectAndRegister/onConnect ever
  // returns, which is the earliest point setupReconnect can run. Attaching
  // a listener after an event already fired never sees it — EventEmitters
  // don't replay history — so the reconnect loop silently never started.
  // Reproduced deterministically on task/wire-postreg-close-cto.
  //
  // The fix: treat "the socket is already destroyed by the time we get
  // here" as equivalent to "close just fired" and run the identical
  // handler immediately, instead of only ever reacting to a future event.
  const setupReconnect = () => {
    const handleClose = () => {
      if (closed) return
      onDisconnect?.()
      reconnectAc?.abort()
      reconnectAc = new AbortController()
      const timers = createTimers(reconnectAc.signal)
      void (async () => {
        let lastError: unknown = new Error("Reconnect exhausted without an attempt")
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (closed) return
          const ms = registrationRetryDelayMs(attempt + 1, lastError)
          try {
            await timers.delay(ms)
          } catch {
            return // Aborted (closed or new reconnect superseded)
          }
          if (closed) return
          try {
            const candidate = await connectAndRegister()
            if (closed) {
              candidate.close()
              candidate.socket.destroy()
              return
            }
            current = candidate
            for (const h of notificationHandlers) candidate.onNotification(h)
            setupReconnect()
            onReconnect?.()
            return
          } catch (error) {
            if (closed) return
            // Reconnects retry EITHER failure kind uniformly (unchanged
            // from before RegistrationError existed) — only the initial
            // connect distinguishes them. Unwrap so the reported error
            // matches what onConnect/connectOrStart actually threw.
            lastError = error instanceof RegistrationError ? error.cause : error
            log.debug?.(`Reconnect attempt ${attempt + 1} failed`)
          }
        }
        if (onReconnectExhausted) onReconnectExhausted(lastError, maxAttempts)
        else log.error?.(`Failed to reconnect after ${maxAttempts} attempts`)
      })()
    }
    // Synchronous check-then-attach, no `await` between them: `destroyed`
    // flips to true synchronously the instant destroy() runs (Node/Bun both
    // guarantee this), strictly before 'close' is dispatched, so there is no
    // gap in which the socket could transition between the check and the
    // listener registration below.
    if (current.socket.destroyed) {
      handleClose()
      return
    }
    current.socket.on("close", handleClose)
  }
  setupReconnect()

  return new Proxy(current, {
    get(_, prop) {
      if (prop === "call") {
        return (...args: Parameters<DaemonClient["call"]>) => {
          if (closed) return Promise.reject(new Error("daemon client closed"))
          // 22994 — after a disconnect, `current` still names the retired
          // client until the bounded reconnect loop installs its successor.
          // Writing a request to that destroyed socket creates a pending call
          // that can only expire at the generic 10s deadline. Fail before the
          // write so MCP callers receive the reconnect state immediately and
          // can retry. Never replay a call that was written before transport
          // death: a mutating request may already have committed remotely.
          if (current.socket.destroyed) {
            return Promise.reject(Object.assign(new Error(RECONNECTING_REFUSAL), { code: TRIBE_RECONNECTING_CODE }))
          }
          return current.call(...args)
        }
      }
      if (prop === "close") {
        return () => {
          closed = true
          reconnectAc?.abort()
          registering?.close()
          registering?.socket.destroy()
          current.close()
          current.socket.unref()
        }
      }
      if (prop === "onNotification") {
        return (handler: (method: string, params?: Record<string, unknown>) => void) => {
          notificationHandlers.push(handler)
          current.onNotification(handler)
        }
      }
      return (current as Record<string | symbol, unknown>)[prop]
    },
  }) as DaemonClient
}

// ---------------------------------------------------------------------------
// Liveness probes
// ---------------------------------------------------------------------------

/** True iff the socket accepts a TCP-style connection. */
export function isSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = createConnection(socketPath)
    let settled = false
    const done = (alive: boolean) => {
      if (settled) return
      settled = true
      try {
        socket.destroy()
      } catch {
        /* ignore */
      }
      resolvePromise(alive)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}

/**
 * Liveness probe with retry — the safe counterpart to `isSocketAlive`.
 *
 * A single `isSocketAlive` probe returns false on a transient ECONNREFUSED
 * (full accept backlog, hot-reload re-exec window, socket mid-churn). Callers
 * that act DESTRUCTIVELY on a "dead" verdict — e.g. the daemon unlinking a
 * socket it believes is stale before binding its own — must not trust a single
 * probe. Retrying biases toward detecting life: returns true as soon as any
 * probe connects, and only returns false after every attempt refuses.
 */
export async function waitForSocketAlive(
  socketPath: string,
  opts?: { attempts?: number; delayMs?: number; aliveFn?: (p: string) => Promise<boolean> },
): Promise<boolean> {
  const attempts = Math.max(1, opts?.attempts ?? 5)
  const aliveFn = opts?.aliveFn ?? isSocketAlive
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await aliveFn(socketPath)) return true
    if (attempt < attempts - 1) {
      const ms = opts?.delayMs ?? Math.min(50 * 2 ** attempt, 1000)
      await new Promise<void>((r) => setTimeout(r, ms))
    }
  }
  return false
}
