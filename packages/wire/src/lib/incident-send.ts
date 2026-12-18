/**
 * Shared service message sender and alert transport types (#31086):
 * - Plain `type: "request"` / `type: "notify"` delivery over the single `tribeDaemonCalls` / held session transport
 *   (no Wire `--incident`).
 * - Pure alert send/read/session types shared by Hab's local alert store (`tribe-wire/lib/local-alert-store`) and
 *   `incident-reconciler.ts`.
 */
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  CLIENT_MESSAGE_MAX_LENGTH,
  mcpJsonContent,
  type EmitterIncidentSnapshot,
  type IncidentIdentity,
} from "../barrels/records.ts"
import { atomicWriteFileSync } from "@bearly/durable-file"
import { connectToDaemon, type DaemonClient } from "../barrels/client.ts"
import { resolveSocketTarget } from "../paths.ts"
import {
  describeDaemonOutcome,
  launchSender,
  registerLaunchSender,
  tribeDaemonCalls,
  type SendOutcome,
} from "../service-send.ts"

/** How long one send may take before returning a timeout outcome. */
export const TRIBE_INCIDENT_SEND_TIMEOUT_MS = 60_000

/** How many times ONE held session may rebuild its client after a dead call (29022). */
export const TRIBE_INCIDENT_MAX_RECONNECTS = 5

export type TribeIncidentSend = Readonly<{
  to: string
  identity: IncidentIdentity
  /** The clearing edge: the condition ended. */
  cleared: boolean
  summary: string
  body: string
  incidentData?: unknown
  ifCurrent?: readonly Readonly<{ recipient: string; message_id: string }>[]
}>

/** Plain service message transport input (requests and notifies; no Wire `--incident`). */
export type TribeMessageSend = Readonly<{
  to: string
  emitter: string
  key: string
  summary: string
  body: string
  type: "request" | "notify"
}>

/**
 * What a send returned for `key`. `overflow`: the body was over the wire's cap, so the send carried
 * a cut ending in a pointer, and this file keeps the full text (25605).
 */
export type TribeIncidentSendResult = Readonly<{
  key: string
  outcome: SendOutcome
  overflow?: string
  conflict?: unknown
  /** Client-generated id minted before the first send; reused on a reconnect retry. */
  message_id?: string
}>

/** Held authenticated RPCs on one connection; {@link withTribeIncidentSession} supplies this. */
export type TribeIncidentTransport = Readonly<{
  sendAs: (params: Readonly<Record<string, unknown>>, timeoutMs: number) => Promise<SendOutcome>
}>

export type TribeIncidentSendOptions = Readonly<{
  /** Where the sender's identity token is read (HAB_ID_TOKEN); the process environment by default. */
  env?: NodeJS.ProcessEnv
  /** The daemon socket; the resolved default when omitted. */
  socketPath?: string
  /** Defaults to {@link TRIBE_INCIDENT_SEND_TIMEOUT_MS}; past it the send is abandoned and the result says so. */
  timeoutMs?: number
  /** Where a body over the wire's cap keeps its full text; defaults to {@link defaultIncidentOverflowDir}. */
  overflowDir?: string
  /** Held authenticated transport. When set, send reuses it instead of connect+register per RPC (#28294). */
  transport?: TribeIncidentTransport
  /** How many times a HELD session may rebuild its client after a dead call; defaults to {@link TRIBE_INCIDENT_MAX_RECONNECTS}. */
  maxReconnects?: number
}>

/** Local alert transport function types (implemented by `tribe-wire/lib/local-alert-store`). */
export type TribeIncidentSendFn = (
  send: TribeIncidentSend,
  options?: TribeIncidentSendOptions,
) => Promise<TribeIncidentSendResult>
export type TribeIncidentReadFn = (
  emitter: string,
  options?: TribeIncidentSendOptions,
) => Promise<EmitterIncidentSnapshot>

export type TribeIncidentSession = Readonly<{
  sendIncident: TribeIncidentSendFn
  sendMessage: typeof sendTribeMessage
  readIncidents: TribeIncidentReadFn
  socketPath: string
  /** `tribe.pending` as the registered producer (an owner's pile, or a sender-withdrawn `close`). */
  pending?: (params: Readonly<Record<string, unknown>>) => Promise<SendOutcome>
  /** `tribe.fetch` as the registered producer: read of rows a caller already knows by id (#37323). */
  fetch?: (params: Readonly<Record<string, unknown>>) => Promise<SendOutcome>
  /** Connect/register already failed; bound read/send name this without a new RPC. */
  openFailure?: SendOutcome
}>

/** Held plain Wire service session (no incident RPCs). */
export type TribeServiceSession = Omit<TribeIncidentSession, "sendIncident" | "readIncidents">

/**
 * Where an over-cap body keeps its full text unless the caller names a directory: the host's per-user state
 * (`$XDG_STATE_HOME`, else ~/.local/state) under tribe/incident-bodies, readable by every seat of this user.
 */
export function defaultIncidentOverflowDir(env: NodeJS.ProcessEnv = process.env): string {
  const state =
    env.XDG_STATE_HOME !== undefined && env.XDG_STATE_HOME !== ""
      ? env.XDG_STATE_HOME
      : join(homedir(), ".local", "state")
  return join(state, "tribe", "incident-bodies")
}

/**
 * The body the wire accepts (25605): unchanged at or under CLIENT_MESSAGE_MAX_LENGTH, else its full text written to
 * a file in `dir` and the body cut to fit, ending in a line that says it was cut and names the file.
 */
export function fitTribeMessage(key: string, body: string, dir: string): { body: string; overflow?: string } {
  if (body.length <= CLIENT_MESSAGE_MAX_LENGTH) return { body }
  const sha256 = createHash("sha256").update(body, "utf8").digest("hex")
  const keyHash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12)
  const path = join(dir, `${key.replace(/[^\w.-]+/gu, "_")}-${keyHash}.txt`)
  mkdirSync(dir, { recursive: true })
  atomicWriteFileSync(path, body, 0o666)
  const trailer =
    `\n\n[cut to fit the ${String(CLIENT_MESSAGE_MAX_LENGTH)}-character message cap: ` +
    `${String(body.length)} characters in full, sha256 ${sha256}, kept at ${path}]`
  let head = body.slice(0, CLIENT_MESSAGE_MAX_LENGTH - trailer.length)
  if (/[\uD800-\uDBFF]$/u.test(head)) head = head.slice(0, -1)
  return { body: `${head}${trailer}`, overflow: path }
}

type HeldErrorOutcome = Readonly<{ kind: "error"; message: string; code?: string }>
type HeldOutcome = Exclude<SendOutcome, { kind: "error" }> | HeldErrorOutcome

function outcomeFromThrown(error: unknown, socket: ReturnType<typeof resolveSocketTarget>): HeldOutcome {
  const code = (error as NodeJS.ErrnoException).code
  if (code === "ECONNREFUSED" || code === "ENOENT") return { kind: "no-daemon", ...socket }
  if (code === "TRIBE_DAEMON_CALL_TIMEOUT") {
    const timedOut = error as { method: string; timeoutMs: number }
    return { kind: "timeout", afterMs: timedOut.timeoutMs, reading: timedOut.method }
  }
  if (code === "TRIBE_DAEMON_CONNECT_TIMEOUT") {
    return { kind: "timeout", afterMs: (error as { timeoutMs: number }).timeoutMs, reading: "the socket (connect)" }
  }
  const message = error instanceof Error ? error.message : String(error)
  return typeof code === "string" && code.length > 0 ? { kind: "error", message, code } : { kind: "error", message }
}

/** Pin 1 (@cto 76d7dc00): retry only these dead-transport failures, never timeout or refusal. */
function isDeadHeldOutcome(outcome: HeldOutcome): boolean {
  if (outcome.kind === "no-daemon") return true
  if (outcome.kind !== "error") return false
  if (outcome.code === "TRIBE_DAEMON_CALL_TIMEOUT" || outcome.code === "TRIBE_DAEMON_CONNECT_TIMEOUT") {
    return false
  }
  if (
    outcome.code === "ECONNRESET" ||
    outcome.code === "EPIPE" ||
    outcome.code === "ENOENT" ||
    outcome.code === "ECONNREFUSED"
  ) {
    return true
  }
  return outcome.message === "Connection closed"
}

async function callHeld(
  client: DaemonClient,
  method: string,
  params: Readonly<Record<string, unknown>>,
  timeoutMs: number,
  socket: ReturnType<typeof resolveSocketTarget>,
): Promise<HeldOutcome> {
  try {
    const value = await client.call(method, params, { timeoutMs })
    const refusal = (mcpJsonContent(value) as { readonly error?: unknown } | null)?.error
    return typeof refusal === "string" && refusal.length > 0 ? { kind: "refused", refusal } : { kind: "ok", value }
  } catch (error) {
    return outcomeFromThrown(error, socket)
  }
}

function oneShotCalls(emitter: string, options: TribeIncidentSendOptions): ReturnType<typeof tribeDaemonCalls> {
  return tribeDaemonCalls(emitter, {
    env: options.env,
    ...(options.socketPath === undefined ? {} : { socketPath: options.socketPath }),
    deadlineMs: options.timeoutMs ?? TRIBE_INCIDENT_SEND_TIMEOUT_MS,
  })
}

/**
 * Hold ONE daemon client for the duration of `fn`: connect once, registerLaunchSender once, route plain
 * `tribe.send` / `tribe.fetch` / `tribe.pending` RPCs through it, close once (#28294, @cto 9edd6c72).
 */
export async function withTribeIncidentSession<T>(
  producer: string,
  options: TribeIncidentSendOptions,
  fn: (session: TribeServiceSession) => Promise<T>,
): Promise<T> {
  const socket = resolveSocketTarget(options.socketPath)
  const { socketPath } = socket
  const timeoutMs = options.timeoutMs ?? TRIBE_INCIDENT_SEND_TIMEOUT_MS
  let client: DaemonClient | undefined
  let transport: TribeIncidentTransport | undefined
  let openFailure: SendOutcome | undefined
  const reconnectState = { reconnects: 0 }
  const maxReconnects = options.maxReconnects ?? TRIBE_INCIDENT_MAX_RECONNECTS
  const registerHeld = async (held: DaemonClient, openTimeoutMs: number): Promise<void> => {
    const sender = launchSender(producer, options.env ?? process.env)
    let registerTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        registerLaunchSender(held, sender, { producer, socketPath }),
        new Promise<never>((_resolve, reject) => {
          registerTimer = setTimeout(() => {
            const error = new Error(
              `could not register ${producer} at ${socketPath} within ${String(openTimeoutMs)}ms`,
            ) as NodeJS.ErrnoException
            error.code = "TRIBE_DAEMON_CALL_TIMEOUT"
            reject(error)
          }, openTimeoutMs)
        }),
      ])
    } finally {
      if (registerTimer !== undefined) clearTimeout(registerTimer)
    }
  }
  const callWithReconnect = async (
    method: string,
    params: Readonly<Record<string, unknown>>,
    callTimeoutMs: number,
  ): Promise<HeldOutcome> => {
    const held = client
    if (held === undefined) return { kind: "error", message: "held transport missing after open" }
    const first = await callHeld(held, method, params, callTimeoutMs, socket)
    if (!isDeadHeldOutcome(first)) return first
    if (reconnectState.reconnects >= maxReconnects) {
      return {
        kind: "error",
        message: `held transport died and its rebuild budget is spent after ${String(maxReconnects)} rebuild(s): ${describeDaemonOutcome(first)}`,
      }
    }
    reconnectState.reconnects += 1
    held.close()
    try {
      client = await connectToDaemon(socketPath, { callTimeoutMs, connectRetryWindowMs: 0 })
      await registerHeld(client, callTimeoutMs)
    } catch (error) {
      client?.close()
      client = undefined
      const retryOpen = outcomeFromThrown(error, socket)
      return {
        kind: "error",
        message: `held transport died again on retry: ${describeDaemonOutcome(retryOpen)}`,
      }
    }
    const retry = await callHeld(client, method, params, callTimeoutMs, socket)
    if (isDeadHeldOutcome(retry)) {
      return {
        kind: "error",
        message: `held transport died again on retry: ${describeDaemonOutcome(retry)}`,
      }
    }
    return retry
  }
  try {
    try {
      client = await connectToDaemon(socketPath, { callTimeoutMs: timeoutMs })
      await registerHeld(client, timeoutMs)
      transport = {
        sendAs: (params, callTimeoutMs) => callWithReconnect("tribe.send", params, callTimeoutMs),
      }
    } catch (error) {
      client?.close()
      client = undefined
      openFailure = outcomeFromThrown(error, socket)
    }
    if (openFailure === undefined && transport === undefined) {
      throw new Error("withTribeIncidentSession: open reported success without a held transport")
    }
    const held = transport
    const session: TribeServiceSession = {
      socketPath,
      ...(openFailure === undefined ? {} : { openFailure }),
      pending: (params) =>
        openFailure !== undefined || held === undefined
          ? Promise.resolve(openFailure ?? { kind: "error", message: "held transport missing after open" })
          : callWithReconnect("tribe.pending", params, timeoutMs),
      fetch: (params) =>
        openFailure !== undefined || held === undefined
          ? Promise.resolve(openFailure ?? { kind: "error", message: "held transport missing after open" })
          : callWithReconnect("tribe.fetch", params, timeoutMs),
      sendMessage: (send, extra) => {
        if (openFailure !== undefined || held === undefined) {
          return Promise.resolve({
            key: send.key,
            outcome: openFailure ?? { kind: "error", message: "held transport missing after open" },
          })
        }
        return sendTribeMessage(send, { ...options, ...extra, transport: held })
      },
    }
    return await fn(session)
  } finally {
    client?.close()
  }
}

/** Plain service message sender (`request` or `notify`; never carries Wire `--incident`). */
export async function sendTribeMessage(
  send: TribeMessageSend,
  options: TribeIncidentSendOptions = {},
): Promise<TribeIncidentSendResult> {
  const key = send.key
  const dir = options.overflowDir ?? defaultIncidentOverflowDir(options.env ?? process.env)
  let fitted: { body: string; overflow?: string }
  try {
    fitted = fitTribeMessage(key, send.body, dir)
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    return {
      key,
      outcome: {
        kind: "error",
        message: `could not keep the full body (${String(send.body.length)} characters) under ${dir}, so nothing was sent: ${why}`,
      },
    }
  }
  const timeoutMs = options.timeoutMs ?? TRIBE_INCIDENT_SEND_TIMEOUT_MS
  const held = options.transport
  const sendAs =
    held === undefined
      ? oneShotCalls(send.emitter, options).sendAs
      : (params: Readonly<Record<string, unknown>>) => held.sendAs(params, timeoutMs)
  const messageId = randomUUID()
  let outcome = await sendAs({
    to: send.to,
    message: fitted.body,
    type: send.type,
    summary: send.summary,
    message_id: messageId,
  })
  const payload = outcome.kind === "ok" ? (mcpJsonContent(outcome.value) as { sent?: unknown } | null) : null
  if (payload?.sent === false) {
    outcome = {
      kind: "refused",
      refusal: "daemon did not accept the message send",
    }
  }
  return {
    key,
    outcome,
    message_id: messageId,
    ...(fitted.overflow === undefined ? {} : { overflow: fitted.overflow }),
  }
}

/** Read-timeout error shape preserved for callers that classify read timeouts by type (#37601). */
export class TribeIncidentReadTimeoutError extends Error {
  readonly emitter: string
  readonly socketPath: string
  readonly afterMs: number
  readonly reading: string
  constructor(input: { emitter: string; socketPath: string; afterMs: number; reading: string }) {
    super(
      `could not read incidents for ${input.emitter} at ${input.socketPath}: ` +
        `timed out after ${String(input.afterMs / 1000)} s reading ${input.reading}`,
    )
    this.name = "TribeIncidentReadTimeoutError"
    this.emitter = input.emitter
    this.socketPath = input.socketPath
    this.afterMs = input.afterMs
    this.reading = input.reading
  }
}

/** One line naming a failed send, or undefined when it was delivered. */
export function tribeIncidentSendFailure(result: TribeIncidentSendResult): string | undefined {
  if (result.outcome.kind === "ok") return undefined
  return `could not send incident ${result.key}: ${describeDaemonOutcome(result.outcome)}`
}
