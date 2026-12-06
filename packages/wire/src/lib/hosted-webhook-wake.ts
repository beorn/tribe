/**
 * #41281 - a hosted seat's wake as ONE signed webhook POST per inbox drain.
 *
 * Each inbox drain hands this module the row ids that qualify for a hosted
 * wake. Rows gather in the shared trailing-debounce window (lib/gather-window.ts,
 * @cto a54f8c54): the POST goes 2 s after the last new row, and never more than
 * 5 s after the first, so rows arriving a second apart share one wake. The
 * module then sends one POST carrying no body and no id:
 * `{"thread": <seat>, "text": "read your tribe inbox now"}`, signed per
 * Standard Webhooks (webhook-id / webhook-timestamp / webhook-signature).
 *
 * Failure (non-2xx, network error, 10 s timeout) keeps the rows owed, records
 * each row once per webhook-id in the delivery ledger, and arms ONE retry timer
 * whose delay is the shared bounded backoff (lib/retry-backoff.ts). A wake keeps
 * its webhook-id across retries, and its owed set grows, until it succeeds or
 * five minutes pass since that id was first sent; the receiver dedupes ids
 * inside that window, so an older id gets a fresh one and a fresh failure
 * record. The secret never leaves this module and is never logged.
 */
import { createHmac, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createGatherWindow } from "./gather-window.ts"
import { boundedRetryDelayMs } from "./retry-backoff.ts"
import { WAKE_READ_DIRECTIVE_PREFIX } from "./wake-read-directive.ts"

export const HOSTED_WEBHOOK_URL_ENV = "TRIBE_HOSTED_WEBHOOK_URL"
export const HOSTED_WEBHOOK_SECRET_FILE_ENV = "TRIBE_HOSTED_WEBHOOK_SECRET_FILE"
export const HOSTED_WEBHOOK_TIMEOUT_MS = 10_000
/** The receiver's dedupe window: an id older than this is a new wake to it. */
export const HOSTED_WEBHOOK_ID_WINDOW_MS = 5 * 60_000
/** The gather window: POST this long after the last new row (trailing debounce)... */
export const HOSTED_WEBHOOK_GATHER_QUIET_MS = 2_000
/** ...but never later than this after the first row of the window (max-wait). */
export const HOSTED_WEBHOOK_GATHER_MAX_MS = 5_000
/** Every ledger cause this module writes starts with this, so readers can tell a webhook wake from an argv one. */
export const HOSTED_WEBHOOK_CAUSE_PREFIX = "webhook POST"
/** Successfully woken row ids remembered so a re-presented row is never POSTed twice. */
const WOKEN_ID_CAP = 1_000

export type HostedWebhookConfig = { readonly url: string; readonly key: Buffer }

/**
 * Read the webhook wake config. Both variables or neither; anything else is a
 * launch error and throws, naming the variable (NO SILENT ERRORS). The thrown
 * text never contains the secret.
 */
export function readHostedWebhookConfig(env: NodeJS.ProcessEnv): HostedWebhookConfig | undefined {
  const rawUrl = env[HOSTED_WEBHOOK_URL_ENV]
  const secretFile = env[HOSTED_WEBHOOK_SECRET_FILE_ENV]
  const hasUrl = rawUrl !== undefined && rawUrl.trim() !== ""
  const hasSecret = secretFile !== undefined && secretFile.trim() !== ""
  if (!hasUrl && !hasSecret) return undefined
  const refuse = (why: string): never => {
    throw new Error(
      `tribe hosted webhook wake refused: ${why}; set both ${HOSTED_WEBHOOK_URL_ENV} and ${HOSTED_WEBHOOK_SECRET_FILE_ENV} or neither`,
    )
  }
  if (!hasUrl) return refuse(`${HOSTED_WEBHOOK_SECRET_FILE_ENV} is set but ${HOSTED_WEBHOOK_URL_ENV} is not`)
  if (!hasSecret) return refuse(`${HOSTED_WEBHOOK_URL_ENV} is set but ${HOSTED_WEBHOOK_SECRET_FILE_ENV} is not`)
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return refuse(`${HOSTED_WEBHOOK_URL_ENV}=${JSON.stringify(rawUrl)} is not a URL`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return refuse(`${HOSTED_WEBHOOK_URL_ENV}=${JSON.stringify(rawUrl)} is not an http(s) URL`)
  }
  let secret: string
  try {
    secret = readFileSync(secretFile.trim(), "utf8").trim()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))
    return refuse(`${HOSTED_WEBHOOK_SECRET_FILE_ENV}=${JSON.stringify(secretFile)} could not be read (${code})`)
  }
  const encoded = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret
  const key = Buffer.from(encoded, "base64")
  if (encoded === "" || key.length === 0) {
    return refuse(`${HOSTED_WEBHOOK_SECRET_FILE_ENV}=${JSON.stringify(secretFile)} holds no secret`)
  }
  return { url: url.toString(), key }
}

/** Standard Webhooks v1 signature over `${id}.${timestamp}.${body}`. */
export function signStandardWebhook(key: Buffer, id: string, timestampSec: number, body: string): string {
  return `v1,${createHmac("sha256", key).update(`${id}.${timestampSec}.${body}`).digest("base64")}`
}

export type HostedWebhookWakeDeps = {
  readonly config: HostedWebhookConfig
  /** This seat's tribe name, read at send time (the adapter learns it at registration). */
  readonly thread: () => string
  /** Durable failure record: one per row per webhook-id. */
  readonly recordFailure: (rowId: string, cause: string, atMs: number) => void
  /** A wake that landed cures its rows' webhook failure records. */
  readonly cureFailures: (rowIds: readonly string[]) => void
  /** Loud line for an attempt that failed (stderr in the adapter). */
  readonly warn?: (line: string) => void
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (timer: unknown) => void
  readonly fetch?: typeof fetch
  readonly newId?: () => string
  readonly signal?: AbortSignal
}

export type HostedWebhookWake = {
  /** One drain's qualifying row ids; sends at most one POST (carrying every owed row). */
  wake(rowIds: readonly string[]): void
  /** Rows still owed a webhook wake. */
  owed(): string[]
  /** Settles when no POST is in flight (tests). */
  idle(): Promise<void>
}

type CurrentWake = { id: string; firstSentMs: number; recorded: Set<string> }

export function createHostedWebhookWake(deps: HostedWebhookWakeDeps): HostedWebhookWake {
  const now = deps.now ?? Date.now
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((t: unknown) => clearTimeout(t as Parameters<typeof clearTimeout>[0]))
  const doFetch = deps.fetch ?? fetch
  const newId = deps.newId ?? (() => `msg_${randomUUID()}`)
  const owed = new Set<string>()
  const woken = new Set<string>()
  let current: CurrentWake | undefined
  let inFlight: Promise<void> | undefined
  let sendAgain = false
  let failures = 0
  let timer: unknown
  // New rows gather here; a failed POST's retry uses its own backoff timer and never this window.
  const gather = createGatherWindow({
    quietMs: HOSTED_WEBHOOK_GATHER_QUIET_MS,
    maxMs: HOSTED_WEBHOOK_GATHER_MAX_MS,
    fire: () => send(),
    now,
    setTimer,
    clearTimer,
  })

  function rememberWoken(rowIds: readonly string[]): void {
    for (const id of rowIds) {
      woken.delete(id)
      woken.add(id)
    }
    while (woken.size > WOKEN_ID_CAP) woken.delete(woken.values().next().value as string)
  }

  function send(): void {
    if (deps.signal?.aborted || owed.size === 0) return
    if (inFlight !== undefined) {
      sendAgain = true
      return
    }
    // This POST carries every owed row: an open gather window and a pending retry are both covered by it.
    gather.cancel()
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    const startedMs = now()
    if (current === undefined || startedMs - current.firstSentMs >= HOSTED_WEBHOOK_ID_WINDOW_MS) {
      current = { id: newId(), firstSentMs: startedMs, recorded: new Set() }
    }
    const wake = current
    const rows = [...owed]
    const body = JSON.stringify({ thread: deps.thread(), text: WAKE_READ_DIRECTIVE_PREFIX })
    const timestamp = Math.floor(startedMs / 1000)
    inFlight = (async () => {
      let cause: string | undefined
      try {
        const signal = deps.signal
          ? AbortSignal.any([deps.signal, AbortSignal.timeout(HOSTED_WEBHOOK_TIMEOUT_MS)])
          : AbortSignal.timeout(HOSTED_WEBHOOK_TIMEOUT_MS)
        const response = await doFetch(deps.config.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "webhook-id": wake.id,
            "webhook-timestamp": String(timestamp),
            "webhook-signature": signStandardWebhook(deps.config.key, wake.id, timestamp, body),
          },
          body,
          signal,
        })
        if (response.status < 200 || response.status > 299) {
          const text = (await response.text().catch(() => "")).trim().replace(/\s+/gu, " ").slice(0, 200)
          cause = `${HOSTED_WEBHOOK_CAUSE_PREFIX} ${response.status}${text ? `: ${text}` : ""}`
        }
      } catch (error) {
        cause = `${HOSTED_WEBHOOK_CAUSE_PREFIX} failed: ${networkCause(error)}`
      }
      if (deps.signal?.aborted) return
      if (cause === undefined) {
        for (const id of rows) owed.delete(id)
        rememberWoken(rows)
        current = undefined
        failures = 0
        deps.cureFailures(rows)
        return
      }
      failures++
      const atMs = now()
      const unrecorded = rows.filter((id) => !wake.recorded.has(id))
      for (const id of unrecorded) {
        wake.recorded.add(id)
        deps.recordFailure(id, cause, atMs)
      }
      if (unrecorded.length > 0) {
        deps.warn?.(
          `tribe hosted webhook wake: ${deps.thread()} ${wake.id} failed for ${unrecorded.length} row(s): ${cause}; retrying`,
        )
      }
      timer = setTimer(() => {
        timer = undefined
        send()
      }, boundedRetryDelayMs(failures))
    })().finally(() => {
      inFlight = undefined
      if (sendAgain) {
        sendAgain = false
        send()
      }
    })
  }

  return {
    wake(rowIds) {
      let added = false
      for (const id of rowIds) {
        if (woken.has(id) || owed.has(id)) continue
        owed.add(id)
        added = true
      }
      // A drain with nothing new leaves an owed wake to its retry timer; new rows (re)arm the gather
      // window, whose one POST carries every owed row. The in-flight guard in send() still holds.
      if (added) gather.arm()
    },
    owed: () => [...owed],
    async idle() {
      while (inFlight !== undefined) await inFlight
    },
  }
}

function networkCause(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return `timeout ${HOSTED_WEBHOOK_TIMEOUT_MS}ms`
    const code = (error as NodeJS.ErrnoException).code ?? (error.cause as NodeJS.ErrnoException | undefined)?.code
    return code ? String(code) : error.message
  }
  return String(error)
}
