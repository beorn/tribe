/**
 * #44360 lane 1: the one WebSocket from this Tribe to its team's Gateway, as an AHP host.
 *
 * Dials `wss://<origin>/gateway/<workspaceId>/host` with the host's secret and id, answers the Gateway's `initialize`,
 * and hands every other request and notification to the host tables. Shapes and cadence follow Hightea's reference host
 * (ahpd-ext-hi link.ts): HOST_PING every 30 s (the first spread over the first 30), 90 s with no frame is a lost socket,
 * and a close 4003 (revoked) or 4004 (too old) is final: said once, by name, never redialed. Every other loss, 4000
 * (replaced) included, redials with capped exponential backoff and jitter, as ahpd-ext-hi does.
 *
 * Every log line is `ahp-host: <CODE>: …` with a code from contract.ts. A loss is an error line when the link changes
 * state (up → down, or the first failed dial); further failed dials while down are info lines. Nothing here throws into
 * the daemon, and nothing logs a frame, a header, the secret or the installation key.
 *
 * An initialize that carries Hightea's installation challenge (`_meta["x-hh/computer-installation"]`) is answered with
 * this host's proof beside its capabilities; a challenge for another workspace or host, or one this host cannot sign
 * because its key file is unusable, is refused by name instead (the Gateway then closes 4004 naming the code).
 *
 * #40107: a proved challenge's `agentBindings` (absent: none) are handed to `reconcileBindings` before the answer, so
 * the whole active set Hightea holds is this host's before the Gateway sends its first createSession. The proof is
 * signed after that, over the members `agentAliasMembers` names then (each under its signed local alias) and this
 * host's home team (the workspace it joined): key read, bindings applied, aliases read, signed, in that order.
 *
 * #44572: one link per team. Only the home team's link asserts `originWorkspaceId` (`assertOrigin`); every other
 * team's proof carries none, as Hightea's own host does for a paired team (ahpd-ext-hi plugin.ts), since Hightea pins
 * one origin per installation and refuses a proof whose origin is not its own socket's team.
 */
import { randomUUID, type KeyObject } from "node:crypto"
import type { AhpLinkCode, HostContext } from "./contract.ts"
import { HostRefusal } from "./contract.ts"
import {
  AHP_PROTOCOL_VERSION,
  COMPUTER_INSTALLATION_META,
  HOST_PING,
  HOST_PONG,
  initializeResult,
  type InstallationChallenge,
  type InstallationProof,
  installationProof,
  internalError,
  methodNotFoundError,
  notInitializedError,
  refusalError,
  tribeHostName,
  unsupportedProtocolVersionError,
} from "./frames.ts"
import type { HostTablesView } from "./tables.ts"

export const HOST_PING_INTERVAL_MS = 30_000
export const HOST_SILENCE_MS = 90_000
export const REDIAL_BASE_MS = 1_000
export const REDIAL_CAP_MS = 60_000
/** Default timeout for host-originated JSON-RPC requests to the Gateway (e.g. x-hh/ownTurn). */
export const HOST_REQUEST_TIMEOUT_MS = 10_000

/** Closes the Gateway means for good: redialing cannot cure them. */
export type TerminalCode = "AHP_LINK_REVOKED" | "AHP_LINK_REFUSED"
export const FINAL_CLOSE_CODES: Readonly<Record<number, TerminalCode>> = {
  4003: "AHP_LINK_REVOKED",
  4004: "AHP_LINK_REFUSED",
}

/**
 * What a final close means, in words. A 4004 whose reason names a COMPUTER_INSTALLATION_* code (the Gateway's "Host
 * initialize failed: <code>" after this host refused its installation challenge) is the proof, not the version.
 */
export function terminalMeaning(closeCode: number, reason: string, hostId: string): string {
  if (closeCode === 4003) return `the team revoked host ${hostId}`
  const proof = /\bCOMPUTER_INSTALLATION_[A-Z_]+\b/u.exec(reason)?.[0]
  return proof === undefined
    ? "the Gateway refused this host's version"
    : `the Gateway refused this host's installation proof: ${proof}`
}

/** Only the socket operations the link uses: a browser-style WebSocket (Bun's and Node's globals both fit). */
export interface LinkSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
  addEventListener(type: "close", listener: (event: { readonly code: number; readonly reason: string }) => void): void
  addEventListener(type: "open" | "error", listener: () => void): void
}

export interface LinkTimers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export interface LinkLog {
  info(line: string): void
  error(line: string): void
}

export interface HostLinkOptions {
  readonly tables: HostTablesView
  /** The team's Hightea origin, as the join stored it (https://…; http://loopback dials ws://). */
  readonly origin: string
  readonly workspaceId: string
  readonly hostId: string
  readonly secret: string
  /**
   * The host's Ed25519 installation key, read (or minted) on the first initialize that asks for proof. Absent, or
   * throwing, a challenge is refused by name: never answered without proof, never with a fresh key.
   */
  readonly installationKey?: () => KeyObject
  readonly serverInfo: { readonly name: string; readonly version: string }
  /**
   * #40107: called with a proved installation challenge's `agentBindings` (undefined when the Gateway sent none), to
   * replace this host's bindings whole. A HostRefusal refuses the initialize by its code.
   */
  readonly reconcileBindings?: (agentBindings: unknown) => void
  /**
   * #40107: the members this host proves a signed local alias for (seat-lane.ts aliasMembers), read after
   * `reconcileBindings` and before signing, so the proof names the set the bindings just made. Absent: none, and the
   * proof still asserts the empty list.
   */
  readonly agentAliasMembers?: () => readonly string[]
  /**
   * #44572: whether this link's proof asserts `originWorkspaceId` (its own workspace): true only for the home team's
   * link (one home per origin). Default true, the one-team host.
   */
  readonly assertOrigin?: boolean
  /** Fires on every up/down: up once initialize is answered, down on any loss. Seats read unwakable while down. */
  readonly onLinkChange?: (up: boolean) => void
  /** Fires once when the Gateway closes this host for good (4003/4004); the link stays down after it. */
  readonly onTerminal?: (code: TerminalCode, closeCode: number, reason: string) => void
  readonly log: LinkLog
  readonly timers?: LinkTimers
  /** A number in [0, 1) that spreads redials and the first ping; default Math.random. */
  readonly jitter?: () => number
  readonly dial?: (url: string, headers: Readonly<Record<string, string>>) => LinkSocket
}

export interface HostLink {
  linkUp(): boolean
  /** Send a host-originated JSON-RPC notification while the link is up; false when down or stopped. */
  notify(method: string, params: unknown): boolean
  /**
   * #44921 (@cto ec92988d): send a host-originated JSON-RPC request to the Gateway (e.g. `x-hh/ownTurn`) and await its
   * id-matched answer. Rejects loudly with `HostRefusal` on link down, link loss while waiting, timeout, or a Gateway
   * JSON-RPC error. Never logs `params` or `result` so credentials like `authenticateToken` stay in memory only.
   */
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  /**
   * pmr-1211-J MED 4: drop the live connection and dial again at once, so the next initialize proves what the host
   * serves now. Deferred to the next timer turn, so an answer the caller's own frame owes still goes out first. False,
   * and nothing done, when the link is not up (a link that is down proves afresh on its own next connect).
   */
  redial(why: string): boolean
  stop(): void
}

/** Unref'd timeouts: a timer this host arms never keeps the daemon alive. */
export const realTimers: LinkTimers = {
  set(fn, ms) {
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

function defaultDial(url: string, headers: Readonly<Record<string, string>>): LinkSocket {
  // Bun and undici both take `{headers}` as the second argument; the DOM type does not know it.
  const Socket = globalThis.WebSocket as unknown as new (
    url: string,
    init: { headers: Record<string, string> },
  ) => LinkSocket
  return new Socket(url, { headers: { ...headers } })
}

/** The Gateway URL for a workspace: https→wss, http→ws. */
export function gatewayUrl(origin: string, workspaceId: string): string {
  const url = new URL(`/gateway/${encodeURIComponent(workspaceId)}/host`, origin)
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:"
  return url.href
}

/** The far end's close reason is its own short text: one line, at most 120 characters. */
function closeReason(reason: unknown): string {
  return String(reason ?? "")
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, 120)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

type RequestId = string | number

interface PendingHostRequest {
  readonly method: string
  readonly timer: unknown
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
}

interface Connection {
  socket?: LinkSocket
  live: boolean
  initialized: boolean
  ping?: unknown
  idle?: unknown
  readonly pending: Map<string, PendingHostRequest>
}

export function startHostLink(options: HostLinkOptions): HostLink {
  const { tables, log } = options
  const timers = options.timers ?? realTimers
  const jitter = options.jitter ?? Math.random
  const dial = options.dial ?? defaultDial
  const url = gatewayUrl(options.origin, options.workspaceId)
  let stopped = false
  let up = false
  /** Failed dials since the link was last up; 0 means the next loss is a state change. */
  let failures = 0
  let retry: unknown
  let current: Connection | undefined
  let nextRequestSeq = 0
  const unknownNotifications = new Set<string>()

  const say = (level: "info" | "error", code: AhpLinkCode, text: string) => log[level](`ahp-host: ${code}: ${text}`)

  const setUp = (next: boolean) => {
    if (up === next) return
    up = next
    try {
      options.onLinkChange?.(next)
    } catch (error) {
      say("error", "AHP_LINK_OBSERVER_FAILED", `the link-change observer threw: ${describe(error)}`)
    }
  }

  const stopKeepalive = (connection: Connection) => {
    if (connection.ping !== undefined) timers.clear(connection.ping)
    if (connection.idle !== undefined) timers.clear(connection.idle)
    connection.ping = undefined
    connection.idle = undefined
  }

  const rejectPending = (connection: Connection, code: string, why: string) => {
    if (connection.pending.size === 0) return
    const waiting = [...connection.pending.values()]
    connection.pending.clear()
    for (const entry of waiting) {
      timers.clear(entry.timer)
      entry.reject(new HostRefusal(code, `${entry.method} failed: ${why}`))
    }
  }

  const closeSocket = (socket: LinkSocket | undefined, code?: number, reason?: string) => {
    if (socket === undefined || socket.readyState >= 2) return
    try {
      socket.close(code, reason)
    } catch {
      // silent-fallback-allow: closing a socket that is already gone; the link reports its own loss by name
      // A socket that will not close is already gone for this link; the exception can name the URL, so it stays here.
    }
  }

  const sendOn = (connection: Connection, value: unknown): boolean => {
    if (stopped || connection !== current || !connection.live || connection.socket?.readyState !== 1) return false
    try {
      connection.socket.send(JSON.stringify(value))
      return true
    } catch {
      // The socket can close after the ready-state read; the exception is never logged.
      return false
    }
  }

  /** The redial delay before its spread: base doubling per failure, capped. */
  const redialBase = () => Math.min(REDIAL_BASE_MS * 2 ** Math.min(failures, 30), REDIAL_CAP_MS)
  /** The next redial delay: the base spread by ±20%. */
  const redialDelay = () => Math.round(redialBase() * (0.8 + 0.4 * jitter()))

  /**
   * #44360 P1: every callback below that a timer or the socket runs is outside any caught chain, and the daemon has no
   * uncaughtException handler, so one throw would end the message bus for every seat. Each is said by name instead.
   */
  const guarded = (code: AhpLinkCode, what: string, fn: () => void) => {
    try {
      fn()
    } catch (error) {
      say("error", code, `${what} threw: ${describe(error)}`)
    }
  }

  /** The redial timer's callback. One that throws still schedules the next try (unspread, so a bad jitter cannot stop it). */
  const redial = () => {
    retry = undefined
    try {
      connect()
    } catch (error) {
      say("error", "AHP_LINK_REDIAL_FAILED", `the redial threw: ${describe(error)}; trying again`)
      failures++
      if (!stopped && retry === undefined) retry = timers.set(redial, redialBase())
    }
  }

  const lost = (connection: Connection, why: string) => {
    if (stopped || connection !== current || !connection.live) return
    connection.live = false
    stopKeepalive(connection)
    rejectPending(connection, "AHP_LINK_DOWN", why)
    setUp(false)
    closeSocket(connection.socket)
    const delay = redialDelay()
    say(
      failures === 0 ? "error" : "info",
      "AHP_LINK_DOWN",
      `${why}; redialing in ${String(Math.round(delay / 100) / 10)}s`,
    )
    failures++
    if (retry !== undefined) return
    retry = timers.set(redial, delay)
  }

  const final = (connection: Connection, code: TerminalCode, closeCode: number, reason: string) => {
    if (stopped || connection !== current) return
    connection.live = false
    stopped = true
    stopKeepalive(connection)
    rejectPending(connection, code, `the Gateway closed the socket ${String(closeCode)}`)
    // An error event can come first and schedule a redial; a final close cancels it.
    if (retry !== undefined) timers.clear(retry)
    retry = undefined
    setUp(false)
    const said = reason === "" ? "" : `: ${reason}`
    const what = terminalMeaning(closeCode, reason, options.hostId)
    say(
      "error",
      code,
      `closed ${String(closeCode)}${said}; ${what}, so Tribe will not redial until it restarts after a cure (a new join, or an update)`,
    )
    try {
      options.onTerminal?.(code, closeCode, reason)
    } catch (error) {
      say("error", "AHP_LINK_OBSERVER_FAILED", `the terminal observer threw: ${describe(error)}`)
    }
  }

  const answer = (
    connection: Connection,
    id: RequestId,
    body: { result: unknown } | { error: unknown },
    method: string,
  ) => {
    if (!sendOn(connection, { jsonrpc: "2.0", id, ...body })) {
      say("error", "AHP_ANSWER_DROPPED", `the link closed before the answer to ${method} could be sent`)
    }
  }

  const contextFor = (connection: Connection, frame: Record<string, unknown>): HostContext => {
    const params = isRecord(frame.params) ? frame.params : undefined
    const meta = isRecord(frame._meta) ? frame._meta : isRecord(params?._meta) ? params._meta : undefined
    const requestId = typeof frame.id === "string" || typeof frame.id === "number" ? frame.id : undefined
    return {
      notify: (method, value) => {
        if (!sendOn(connection, { jsonrpc: "2.0", method, params: value })) {
          say("error", "AHP_NOTIFY_DROPPED", `the link is down, so ${method} was not sent`)
        }
      },
      linkUp: () => up && connection === current && connection.live,
      meta,
      ...(requestId === undefined ? {} : { requestId }),
    }
  }

  type ProofRefusal = { readonly code: AhpLinkCode; readonly refusal: HostRefusal; readonly local?: string }
  /**
   * An initialize's installation challenge read, and the key that will sign it, or the named refusal that answers it
   * instead. Nothing is signed here: the bindings are applied first and the aliases read after them (initialize).
   */
  const readyToProve = (
    raw: unknown,
  ): { readonly challenge: InstallationChallenge; readonly key: KeyObject } | ProofRefusal => {
    const field = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 128
    if (!isRecord(raw) || !field(raw.challenge) || !field(raw.workspaceId) || !field(raw.hostId)) {
      return {
        code: "AHP_INSTALLATION_CHALLENGE_INVALID",
        refusal: new HostRefusal(
          "COMPUTER_INSTALLATION_CHALLENGE_INVALID",
          "the installation challenge needs a challenge, workspaceId and hostId (1-128 characters each)",
        ),
      }
    }
    const challenge = {
      challenge: String(raw.challenge),
      workspaceId: String(raw.workspaceId),
      hostId: String(raw.hostId),
    }
    if (challenge.workspaceId !== options.workspaceId || challenge.hostId !== options.hostId) {
      return {
        code: "AHP_INSTALLATION_MISMATCH",
        refusal: new HostRefusal(
          "COMPUTER_INSTALLATION_MISMATCH",
          `the challenge names workspace ${challenge.workspaceId} host ${challenge.hostId}; this host joined workspace ${options.workspaceId} as host ${options.hostId}`,
        ),
      }
    }
    // The refusal crosses the wire, so it names no path; the file and its cure go to this host's log only.
    const unreadable = (why: string) => ({
      code: "AHP_INSTALLATION_KEY_UNREADABLE" as const,
      refusal: new HostRefusal(
        "COMPUTER_INSTALLATION_KEY_UNREADABLE",
        "the installation key file is unreadable; this host's Tribe log names it and the cure",
      ),
      local: `this host cannot sign with its installation key (${why})`,
    })
    if (options.installationKey === undefined) return unreadable("no installation key is wired")
    try {
      return { challenge, key: options.installationKey() }
    } catch (error) {
      // The key store's errors name the file and the cure, never its content.
      return unreadable(describe(error))
    }
  }

  const initialize = (connection: Connection, id: RequestId, params: unknown) => {
    const offered =
      isRecord(params) && Array.isArray(params.protocolVersions)
        ? params.protocolVersions.filter((version): version is string => typeof version === "string")
        : []
    if (!offered.includes(AHP_PROTOCOL_VERSION)) {
      say(
        "error",
        "AHP_PROTOCOL_UNSUPPORTED",
        `the Gateway offered ${JSON.stringify(offered.slice(0, 8))}; this host speaks only ${AHP_PROTOCOL_VERSION}`,
      )
      answer(connection, id, { error: unsupportedProtocolVersionError() }, "initialize")
      return
    }
    const challenge = isRecord(params) && isRecord(params._meta) ? params._meta[COMPUTER_INSTALLATION_META] : undefined
    let installation: InstallationProof | undefined
    if (challenge !== undefined) {
      const ready = readyToProve(challenge)
      if ("refusal" in ready) {
        say("error", ready.code, `initialize refused ${ready.refusal.code}: ${ready.local ?? ready.refusal.message}`)
        answer(connection, id, { error: refusalError(ready.refusal) }, "initialize")
        return
      }
      try {
        // Bindings first: the members aliased below are the set these bindings leave (a shared member is no alias).
        options.reconcileBindings?.((challenge as Record<string, unknown>).agentBindings)
        installation = installationProof(ready.key, ready.challenge, {
          members: options.agentAliasMembers?.() ?? [],
          ...(options.assertOrigin === false ? {} : { originWorkspaceId: options.workspaceId }),
        })
      } catch (error) {
        if (error instanceof HostRefusal) {
          say("error", "AHP_BINDINGS_INVALID", `initialize refused ${error.code}: ${error.message}`)
          answer(connection, id, { error: refusalError(error) }, "initialize")
        } else {
          say("error", "AHP_HOST_INTERNAL", `initialize's agent bindings or proof failed: ${describe(error)}`)
          answer(connection, id, { error: internalError() }, "initialize")
        }
        return
      }
    }
    // #44360: the computer's name, so Hightea stops showing "This agent host" (frames.ts tribeHostName).
    const hostName = tribeHostName()
    const result = initializeResult({
      name: options.serverInfo.name,
      version: options.serverInfo.version,
      capabilities: tables.capabilities(),
      ...(installation === undefined ? {} : { installation }),
      ...(hostName === undefined ? {} : { hostName }),
    })
    if (!sendOn(connection, { jsonrpc: "2.0", id, result })) {
      say("error", "AHP_ANSWER_DROPPED", "the link closed before the initialize answer could be sent")
      return
    }
    connection.initialized = true
    failures = 0
    const aliased = installation?.agentAliases?.map((alias) => alias.memberId).join(", ") || "none"
    say(
      "info",
      "AHP_LINK_UP",
      `host ${options.hostId} answered initialize (${result._meta.capabilities.join(", ") || "no capabilities"})${installation === undefined ? "" : ` with its installation proof (${options.assertOrigin === false ? "not the home team: no origin asserted" : `home team ${options.workspaceId}`}; aliased members: ${aliased})`}`,
    )
    setUp(true)
  }

  const request = async (connection: Connection, frame: Record<string, unknown>, id: RequestId, method: string) => {
    if (method === "initialize") {
      initialize(connection, id, frame.params)
      return
    }
    if (!connection.initialized) {
      say("error", "AHP_NOT_INITIALIZED", `${method} arrived before initialize; refused`)
      answer(connection, id, { error: notInitializedError() }, method)
      return
    }
    const handler = tables.handler(method)
    if (handler === undefined) {
      say("error", "AHP_METHOD_NOT_FOUND", `the Gateway asked ${method}, which no lane registered`)
      answer(connection, id, { error: methodNotFoundError(method) }, method)
      return
    }
    try {
      const result = await handler(frame.params, contextFor(connection, frame))
      answer(connection, id, { result: result === undefined ? null : result }, method)
    } catch (error) {
      if (error instanceof HostRefusal) {
        say("info", "AHP_METHOD_REFUSED", `${method} refused ${error.code}: ${error.message}`)
        answer(connection, id, { error: refusalError(error) }, method)
        return
      }
      say("error", "AHP_HOST_INTERNAL", `${method} failed: ${describe(error)}`)
      answer(connection, id, { error: internalError() }, method)
    }
  }

  const notification = async (connection: Connection, frame: Record<string, unknown>, method: string) => {
    const handler = tables.notificationHandler(method)
    if (handler === undefined) {
      // A notification has no answer to carry a refusal, so the first of each method is named in the log.
      if (!unknownNotifications.has(method)) {
        unknownNotifications.add(method)
        say(
          "error",
          "AHP_NOTIFICATION_UNKNOWN",
          `the Gateway sent ${method}, which no lane registered; further ones are dropped quietly`,
        )
      }
      return
    }
    try {
      await handler(frame.params, contextFor(connection, frame))
    } catch (error) {
      say("error", "AHP_NOTIFICATION_FAILED", `${method} failed: ${describe(error)}`)
    }
  }

  const receive = (connection: Connection, data: unknown) => {
    const text = String(data)
    if (text === HOST_PONG) return
    let frame: unknown
    try {
      frame = JSON.parse(text)
    } catch {
      say("error", "AHP_FRAME_INVALID", "the Gateway sent a frame that is not JSON; dropped")
      return
    }
    if (!isRecord(frame)) {
      say("error", "AHP_FRAME_INVALID", "the Gateway sent a frame that is not a JSON-RPC object; dropped")
      return
    }
    const method = typeof frame.method === "string" ? frame.method : undefined
    const id = typeof frame.id === "string" || typeof frame.id === "number" ? frame.id : undefined
    // Each runs on its own promise, outside the socket's listener: a throw its own catch missed is said here by name
    // and never left as an unhandled rejection.
    if (method !== undefined && id !== undefined) {
      request(connection, frame, id, method).catch((error: unknown) =>
        say("error", "AHP_HOST_INTERNAL", `${method} failed outside its handler: ${describe(error)}`),
      )
    } else if (method !== undefined) {
      notification(connection, frame, method).catch((error: unknown) =>
        say("error", "AHP_NOTIFICATION_FAILED", `${method} failed outside its handler: ${describe(error)}`),
      )
    } else if (typeof id === "string" && connection.pending.has(id)) {
      const pending = connection.pending.get(id)
      if (pending === undefined) return
      connection.pending.delete(id)
      timers.clear(pending.timer)
      if ("error" in frame && isRecord(frame.error)) {
        const err = frame.error
        const data = isRecord(err.data) ? err.data : undefined
        const msgCode =
          typeof err.message === "string" ? /^([A-Z][A-Z0-9_]+)(?::|\s*$)/u.exec(err.message)?.[1] : undefined
        const code =
          typeof err.code === "string" && err.code.length > 0
            ? err.code
            : typeof data?.code === "string" && data.code.length > 0
              ? data.code
              : (msgCode ?? "AHP_REQUEST_FAILED")
        const message =
          typeof err.message === "string" && err.message.length > 0
            ? err.message
            : `${pending.method} refused (${code})`
        pending.reject(new HostRefusal(code, message))
      } else if ("result" in frame) {
        pending.resolve(frame.result)
      } else {
        pending.reject(new HostRefusal("AHP_FRAME_INVALID", `${pending.method} answered without result or error`))
      }
    } else {
      say(
        "error",
        "AHP_ANSWER_UNEXPECTED",
        `the Gateway answered id ${JSON.stringify(frame.id ?? null)}, which this host never asked`,
      )
    }
  }

  const connect = () => {
    if (stopped) return
    const connection: Connection = { live: true, initialized: false, pending: new Map() }
    current = connection
    const listen = () => {
      if (connection.idle !== undefined) timers.clear(connection.idle)
      connection.idle = timers.set(
        () =>
          guarded("AHP_LINK_KEEPALIVE_FAILED", "the silence timer", () =>
            lost(connection, `no frame arrived for ${String(HOST_SILENCE_MS / 1_000)} seconds`),
          ),
        HOST_SILENCE_MS,
      )
    }
    const ping = () => {
      connection.ping = undefined
      if (stopped || connection !== current || !connection.live || connection.socket?.readyState !== 1) return
      try {
        connection.socket.send(HOST_PING)
      } catch {
        lost(connection, "the keepalive ping could not be sent")
        return
      }
      connection.ping = timers.set(pingGuarded, HOST_PING_INTERVAL_MS)
    }
    const pingGuarded = () => guarded("AHP_LINK_KEEPALIVE_FAILED", "the keepalive ping", ping)
    try {
      const socket = dial(url, { Authorization: `Bearer ${options.secret}`, "Hightea-Host": options.hostId })
      connection.socket = socket
      socket.addEventListener("open", () =>
        guarded("AHP_LINK_EVENT_FAILED", "the socket's open event", () => {
          if (stopped || connection !== current || !connection.live) return
          listen()
          connection.ping = timers.set(pingGuarded, Math.round(jitter() * HOST_PING_INTERVAL_MS))
        }),
      )
      socket.addEventListener("message", (event) =>
        guarded("AHP_LINK_EVENT_FAILED", "the socket's message event", () => {
          if (stopped || connection !== current || !connection.live) return
          listen()
          receive(connection, event.data)
        }),
      )
      socket.addEventListener("error", () =>
        guarded("AHP_LINK_EVENT_FAILED", "the socket's error event", () =>
          lost(connection, "the socket failed (an upgrade the Gateway refused, or a dropped connection)"),
        ),
      )
      socket.addEventListener("close", (event) =>
        guarded("AHP_LINK_EVENT_FAILED", "the socket's close event", () => {
          const reason = closeReason(event.reason)
          const terminal = FINAL_CLOSE_CODES[event.code]
          if (terminal !== undefined) final(connection, terminal, event.code, reason)
          else if (event.code === 4000) {
            lost(
              connection,
              `the Gateway closed this socket 4000 because a newer one for host ${options.hostId} took over (replaced)`,
            )
          } else {
            lost(
              connection,
              `the Gateway closed the socket with ${String(event.code)}${reason === "" ? " and no reason" : `: ${reason}`}`,
            )
          }
        }),
      )
    } catch {
      // The constructor's exception can carry the URL or headers; it is never logged.
      lost(connection, "the socket could not be opened")
    }
  }

  connect()
  return {
    linkUp: () => up,
    notify: (method, params) => {
      const connection = current
      if (stopped || !up || connection === undefined || !connection.live) return false
      return sendOn(connection, { jsonrpc: "2.0", method, params })
    },
    request: (method, params, timeoutMs = HOST_REQUEST_TIMEOUT_MS) => {
      const connection = current
      if (stopped || !up || connection === undefined || !connection.live || !connection.initialized) {
        return Promise.reject(new HostRefusal("AHP_LINK_DOWN", `the Gateway link is down, so ${method} was not sent`))
      }
      const id = `req-${String(++nextRequestSeq)}-${randomUUID().slice(0, 8)}`
      return new Promise<unknown>((resolve, reject) => {
        const timer = timers.set(() => {
          if (!connection.pending.delete(id)) return
          say("error", "AHP_REQUEST_TIMEOUT", `${method} did not answer within ${String(timeoutMs)} ms`)
          reject(new HostRefusal("AHP_REQUEST_TIMEOUT", `${method} did not answer within ${String(timeoutMs)} ms`))
        }, timeoutMs)
        connection.pending.set(id, { method, timer, resolve, reject })
        if (!sendOn(connection, { jsonrpc: "2.0", id, method, params })) {
          connection.pending.delete(id)
          timers.clear(timer)
          say("error", "AHP_REQUEST_DROPPED", `the link closed before ${method} could be sent`)
          reject(new HostRefusal("AHP_LINK_DOWN", `the Gateway link closed before ${method} could be sent`))
        }
      })
    },
    redial: (why) => {
      const connection = current
      if (stopped || !up || connection === undefined || !connection.live) return false
      if (retry !== undefined) return true
      say("info", "AHP_LINK_REDIAL", `${why}; redialing now`)
      retry = timers.set(
        () =>
          guarded("AHP_LINK_REDIAL_FAILED", "the asked redial", () => {
            if (connection === current && connection.live) {
              connection.live = false
              stopKeepalive(connection)
              rejectPending(connection, "AHP_LINK_DOWN", `redialing (${why})`)
              setUp(false)
              closeSocket(connection.socket, 1000, "tribe host redials")
            }
            redial()
          }),
        0,
      )
      return true
    },
    stop: () => {
      const connection = current
      stopped = true
      if (retry !== undefined) timers.clear(retry)
      retry = undefined
      if (connection !== undefined) {
        connection.live = false
        stopKeepalive(connection)
        rejectPending(connection, "AHP_LINK_DOWN", "tribe host stopping")
        closeSocket(connection.socket, 1000, "tribe host stopping")
      }
      current = undefined
      setUp(false)
    },
  }
}
