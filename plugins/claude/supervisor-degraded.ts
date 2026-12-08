/**
 * The plugin supervisor's own MCP answer while the daemon has published no landing root (#42077, @cto 2933146c
 * and 1074102d).
 *
 * A cold start used to give up after the handshake budget and exit, and no host respawns an MCP server, so the
 * seat stayed without Tribe for the life of its host process. Now the supervisor answers the host itself, from
 * the adapter's own surface (tribe-wire/lib/mcp-surface: data, never adapter code, so 27531 holds), until the
 * landing root appears. Then it hands the session over to a landing-root adapter as a respawn.
 *
 * The handover is exact by construction: every complete line read before `handover()` was answered synchronously
 * as it was parsed, and every byte after it (the unparsed remainder included) is forwarded. Nothing is answered
 * twice and nothing is dropped.
 */
import {
  TRIBE_MCP_SERVER_INFO,
  tribeMcpCapabilities,
  tribeMcpInstructions,
  tribeToolCatalogDigest,
  tribeUnjoinedToolList,
  type TribeLaunchDelivery,
} from "tribe-wire/lib/mcp-surface"

/** What the adapter that takes the session over needs from it (@cto 1074102d conditions 3 and 4). */
export interface DegradedHandover {
  /** The bytes read but not yet parsed into a whole line: the forwarder writes them first. */
  readonly remainder: Buffer
  /** The host's initialize params, verbatim; null if the host sent none before the handover. */
  readonly hostInitialize: unknown
  /** The digest of the tool catalog the host was served, or null if it never asked. */
  readonly servedCatalogDigest: string | null
}

export interface DegradedState {
  readonly cause: string
  readonly attempt: number
  readonly nextInMs: number
}

export interface DegradedServer {
  /** The landing-root wait's latest try, for the named error every tools/call returns. */
  note(state: DegradedState): void
  /** Stop reading the host; return what the adapter that takes over needs. Idempotent. */
  handover(): DegradedHandover
}

/** The named error a degraded tools/call returns: never an empty result (@cto 2933146c condition 1). */
export function degradedToolError(state: DegradedState, startedAt: Date): string {
  return (
    `tribe not connected: ${state.cause}; retry ${state.attempt}, next in ${Math.max(0, Math.round(state.nextInMs / 1000))}s; ` +
    `started ${startedAt.toISOString()}`
  )
}

type JsonRpcId = string | number

interface Io {
  readonly input: NodeJS.ReadableStream
  readonly write: (line: string) => void
  readonly log: (line: string) => void
  readonly now?: () => Date
  /**
   * The host went away while degraded (stdin ended or failed; a host killed outright closes the pipe too). The
   * supervisor stops waiting for a root: before #42077 the handshake budget ended it, and nothing else will now.
   */
  readonly onHostGone?: (why: string) => void
}

export function startDegradedServer(
  launch: TribeLaunchDelivery,
  role: string | undefined,
  initial: DegradedState,
  io: Io,
): DegradedServer {
  const startedAt = (io.now ?? (() => new Date()))()
  let state = initial
  let pending = Buffer.alloc(0)
  let hostInitialize: unknown = null
  let servedCatalogDigest: string | null = null
  let handedOver: DegradedHandover | null = null
  let bannerSent = false

  const respond = (id: JsonRpcId, result: unknown): void =>
    io.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`)
  const fail = (id: JsonRpcId, code: number, message: string): void =>
    io.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`)

  // The startup banner says degraded and why (@cto 2933146c condition 2). Only a channel host reads one; a pull
  // host meets the same words in every tools/call.
  const banner = (): void => {
    if (bannerSent || !launch.channelEnabled) return
    bannerSent = true
    io.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/claude/channel",
        params: {
          content: `**tribe** degraded: ${degradedToolError(state, startedAt)}. Tribe tools fail by name until the daemon answers; this session is not joined.`,
          meta: { from: "tribe-startup", type: "system" },
        },
      })}\n`,
    )
  }

  const handle = (message: unknown): void => {
    if (typeof message !== "object" || message === null) return
    const { id, method, params } = message as { id?: JsonRpcId; method?: unknown; params?: unknown }
    if (typeof method !== "string") return
    if (id === undefined) {
      if (method === "notifications/initialized") banner()
      return
    }
    switch (method) {
      case "initialize": {
        // The host's initialize is the session's (@cto 1074102d condition 3): kept verbatim for the adapter that
        // takes over, and its protocol version answered as asked; the supervisor never negotiates its own.
        hostInitialize = params ?? null
        const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion
        respond(id, {
          protocolVersion: typeof requested === "string" ? requested : "2025-06-18",
          capabilities: tribeMcpCapabilities(launch),
          serverInfo: TRIBE_MCP_SERVER_INFO,
          instructions: tribeMcpInstructions(launch, role),
        })
        return
      }
      case "ping":
        respond(id, {})
        return
      case "tools/list": {
        const tools = tribeUnjoinedToolList(launch)
        servedCatalogDigest = tribeToolCatalogDigest(tools)
        respond(id, { tools })
        return
      }
      case "tools/call":
        respond(id, { content: [{ type: "text", text: degradedToolError(state, startedAt) }], isError: true })
        return
      default:
        fail(id, -32601, `${method} is not served while ${degradedToolError(state, startedAt)}`)
    }
  }

  const onData = (chunk: Buffer | string): void => {
    pending = Buffer.concat([pending, typeof chunk === "string" ? Buffer.from(chunk) : chunk])
    for (;;) {
      const newline = pending.indexOf(0x0a)
      if (newline < 0) return
      const line = pending.subarray(0, newline).toString("utf8").trim()
      pending = pending.subarray(newline + 1)
      if (line === "") continue
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch (error) {
        // NO SILENT ERRORS: a line the host sent that is not JSON is named, never skipped quietly.
        io.log(
          `tribe plugin supervisor: degraded: dropped a host line that is not JSON (${error instanceof Error ? error.message : String(error)}): ${line.slice(0, 120)}`,
        )
        continue
      }
      handle(message)
    }
  }

  let gone = false
  const hostGone = (why: string): void => {
    if (gone || handedOver !== null) return
    gone = true
    io.log(`tribe plugin supervisor: degraded: ${why} before any landing root was published; stopping`)
    io.onHostGone?.(why)
  }
  const onEnd = (): void => hostGone("the host closed stdin")
  const onError = (error: unknown): void =>
    hostGone(`the host's stdin failed (${error instanceof Error ? error.message : String(error)})`)

  io.input.on("data", onData)
  io.input.on("end", onEnd)
  io.input.on("error", onError)
  io.input.resume()
  io.log(`tribe plugin supervisor: degraded: answering the host itself; ${degradedToolError(state, startedAt)}`)

  return {
    note(next) {
      state = next
    },
    handover() {
      if (handedOver !== null) return handedOver
      io.input.off("data", onData)
      io.input.off("end", onEnd)
      io.input.off("error", onError)
      io.input.pause()
      handedOver = { remainder: pending, hostInitialize, servedCatalogDigest }
      return handedOver
    },
  }
}

/** The supervisor's feed of the host's stdin to whichever adapter holds the session now (#42077 handover). */
export interface StdinProxy {
  attach(target: NodeJS.WritableStream): void
}

/**
 * Forward the host's stdin, starting with `remainder` (bytes the degraded server read but had not parsed), to the
 * attached adapter. Bytes that arrive while no adapter is attached (between a child's exit and its replacement)
 * queue in order and go to the next one. The host's EOF ends the attached adapter's stdin, which is how it exits 0
 * as it did with an inherited fd.
 */
export function startStdinProxy(
  input: NodeJS.ReadableStream,
  remainder: Buffer,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): StdinProxy {
  let target: NodeJS.WritableStream | null = null
  const queue: Buffer[] = remainder.length > 0 ? [remainder] : []
  let ended = false
  const flush = (): void => {
    if (target === null) return
    for (const chunk of queue.splice(0)) target.write(chunk)
    if (ended) target.end()
  }
  input.on("data", (chunk: Buffer | string) => {
    queue.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
    flush()
  })
  input.on("end", () => {
    ended = true
    flush()
  })
  input.resume()
  return {
    attach(next) {
      target = next
      next.on("close", () => {
        if (target === next) target = null
      })
      next.on("error", (error: unknown) => {
        // NO SILENT ERRORS: a pipe the adapter closed (EPIPE as it exits) is named; the next adapter gets the queue.
        log(
          `tribe plugin supervisor: stdin pipe to the adapter failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        if (target === next) target = null
      })
      flush()
    },
  }
}
