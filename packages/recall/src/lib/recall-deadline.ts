/**
 * The hard wall on the prompt hook's recall (@ag/tribe/25071: the stopgap by @chief c348476a, and the wall's figure
 * by row 2, @cto's ruling 2026-09-23; the budget and its measurements are stated in history/recall-budget.ts).
 *
 * Recall is synchronous SQLite, so no timer on the caller's thread can fire until it returns: measured on
 * 2026-09-23, the glossary fallback alone took over 25 s 28 times, and Claude Code's 30 s kill then discards the
 * whole hook output. Each call here runs in one Worker; when the deadline passes, the call rejects with
 * {@link RecallDeadlineError}, whose message is the loud line the hook prints, and the Worker is terminated.
 *
 * A Worker stuck inside one native SQLite call outlives terminate() until that call returns (measured: 48 s), and
 * keeps its process alive meanwhile. So only a caller that EXITS may use this: the prompt hook (cmdHook), where every
 * path ends in process.exit. A long-lived caller (the daemon, the plugin server) would stack abandoned queries, so
 * runInjectDelta stays in-thread by default. process.exit ends such a process on bun 1.4.2 (the fleet's runtime and
 * tribe's .bun-version) but not on 1.3.14 (measured by review2). Hook-mode recall aims for 1 s; the wall
 * only bounds the failure.
 */
import { IndexWriterBusyError } from "../history/db.ts"
import type { RecallOptions, RecallResult } from "../history/recall-shared.ts"
import { RECALL_WALL_MS } from "../history/recall-budget.ts"
import type { recall } from "../history/search.ts"
import { VaultDbError } from "../history/vault-fts.ts"
import { deriveVaultAnchor, type VaultAnchor } from "../history/vault-glossary.ts"

/** Recall outlived its deadline; the message is the line the hook says in its output. */
export class RecallDeadlineError extends Error {
  constructor(deadlineMs: number) {
    super(`recall skipped: over the ${String(deadlineMs / 1000)} s wall (25071)`)
    this.name = "RecallDeadlineError"
  }
}

export type DeadlineRecall = typeof recall & {
  deriveVaultAnchor(prompt: string, vaultDb: string | null): Promise<VaultAnchor | null>
  /** Terminate the Worker. Safe to call more than once; later calls reject with the deadline's error. */
  close(): void
}

type WorkerRequest = { query: string; options: RecallOptions } | { prompt: string; vaultDb: string }
type WorkerSuccess = { id: number; ok: true } & ({ result: RecallResult } | { anchor: VaultAnchor | null })
type WorkerAnswer = WorkerSuccess | { id: number; ok: false; busy: boolean; message: string; errorName?: string }
type WorkerMessage = WorkerAnswer | { listening: true }

/**
 * The anchor and both searches share one deadline. The prompt hook supplies its monotonic start time
 * so setup spends the same budget. Standalone callers start the clock at their first request.
 */
export function createDeadlineRecall(
  opts: { deadlineMs?: number; startedAt?: number; outputReserveMs?: number; workerUrl?: URL | string } = {},
): DeadlineRecall {
  const deadlineMs = opts.deadlineMs ?? RECALL_WALL_MS
  const workMs = deadlineMs - (opts.outputReserveMs ?? 0)
  const workerUrl = opts.workerUrl ?? new URL("./recall-worker.ts", import.meta.url)
  const pending = new Map<
    number,
    { request: WorkerRequest; resolve: (answer: WorkerSuccess) => void; reject: (error: Error) => void }
  >()
  let worker: Worker | undefined
  // Bun can lose a message sent to a Worker that is still loading its modules (47934, measured on 1.4.5: 9 of 224 fresh
  // Workers never answered; none of 353 once the Worker spoke first). So a request waits in `pending` until then.
  let listening = false
  let deadlineAt = opts.startedAt === undefined ? undefined : opts.startedAt + workMs
  let expired = false
  let nextId = 0

  const stop = (error: Error): void => {
    expired = true
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
    worker?.terminate()
    worker = undefined
  }
  const close = (): void => stop(new RecallDeadlineError(deadlineMs))

  const start = (): Worker => {
    const started = new Worker(workerUrl)
    started.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const answer = event.data
      if ("listening" in answer) {
        listening = true
        for (const [id, { request }] of pending) started.postMessage({ id, ...request })
        return
      }
      const waiter = pending.get(answer.id)
      if (!waiter) return
      if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
        close()
        return
      }
      pending.delete(answer.id)
      if (answer.ok) waiter.resolve(answer)
      else if (answer.busy) waiter.reject(new IndexWriterBusyError(answer.message))
      // 45149: the hook's vault skip keys on the class, so the class has to survive the Worker boundary; every
      // other worker failure keeps the plain Error the hook has always reported.
      else if (answer.errorName === "VaultDbError") waiter.reject(new VaultDbError(answer.message))
      else waiter.reject(new Error(`recall failed in its worker: ${answer.message}`))
    }
    started.onerror = (event: ErrorEvent) => {
      stop(new Error(`the recall worker failed: ${event.message}`))
    }
    return started
  }

  const send = async (request: WorkerRequest): Promise<WorkerSuccess> => {
    const deadline = (deadlineAt ??= performance.now() + workMs)
    if (expired || performance.now() >= deadline) {
      close()
      throw new RecallDeadlineError(deadlineMs)
    }
    worker ??= start()
    const remaining = deadline - performance.now()
    if (remaining <= 0) {
      close()
      throw new RecallDeadlineError(deadlineMs)
    }
    const id = nextId++
    const running = worker
    return new Promise<WorkerSuccess>((resolve, reject) => {
      const timer = setTimeout(close, Math.ceil(remaining))
      pending.set(id, {
        request,
        resolve: (answer) => {
          clearTimeout(timer)
          resolve(answer)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      if (listening) running.postMessage({ id, ...request })
    })
  }

  const call = async (query: string, options: RecallOptions = {}): Promise<RecallResult> => {
    const answer = await send({ query, options })
    if (!("result" in answer)) throw new Error("the recall worker returned an anchor for a search")
    return answer.result
  }

  const resolveAnchor = async (prompt: string, vaultDb: string | null): Promise<VaultAnchor | null> => {
    if (vaultDb === null) return deriveVaultAnchor(prompt, null)
    const answer = await send({ prompt, vaultDb })
    if (!("anchor" in answer)) throw new Error("the recall worker returned a search result for an anchor")
    return answer.anchor
  }

  return Object.assign(call, { close, deriveVaultAnchor: resolveAnchor })
}
