/** One scoped, daemon-certified launch registration shared by agent hosts and service producers. */
import { connectToDaemon, createReconnectingClient, type DaemonClient, type ReconnectingClientOpts } from "./client.ts"
import { createLogger } from "loggily"
import { resolveSocketPath } from "./paths.ts"
import {
  deriveTribePersonaLaunchIdentity,
  formatInstanceId,
  providerLaunchIdOf,
} from "./lib/persona-launch-identity.ts"
import { readUnverifiedTokenClaims } from "./lib/identity-token.ts"
import {
  TRIBE_LAUNCH_PARENT_PID_ENV,
  TRIBE_NAME_ENV,
  TRIBE_SESSION_NAME_ENV,
  tribeSessionIdentityEnvironmentNames,
} from "./launch-environment.ts"
import { TRIBE_PROTOCOL_VERSION, TRIBE_SUPPORTED_PROTOCOL_VERSIONS } from "./lib/socket.ts"
import { validateDeliveryAcknowledgement } from "./lib/delivery.ts"

const log = createLogger("tribe-wire:launch-registration")

export interface TribeLaunchRequest {
  readonly name: string
  readonly principalClass: "agent" | "service"
  /**
   * The launch id this process was given. Absent, it is the identity token's `sid` claim (25074 §18(a), @cto
   * 027f0c0c): a hab-launched sender presents the launch it was given, never a minted one. A supplied id that is not the
   * token's sid is refused naming both; neither an id nor a token is refused.
   */
  readonly launchId?: string
  readonly cwd: string
  readonly domains: readonly string[]
  readonly takeover: boolean
  readonly provider?: string
  readonly account?: string
  /** The launch's identity token (25074 3b), verified by the daemon's composing-layer verifier when it has one. */
  readonly idToken?: string
}

export interface TribeLaunchConnection {
  readonly joinRetries: number
  readonly launchParentPid: number
  readonly launchId: string
  /** Daemon session shared by the owner and any verified same-launch watch. */
  readonly sessionId?: string
  /** Child-process patch: fresh launch proof and names, with caller authority removed. */
  readonly environment: NodeJS.ProcessEnv
  isConnected(): boolean
  /**
   * Re-register when the daemon dropped this owner transport (a wire restart): the same request and credentials,
   * retried with backoff for up to {@link REREGISTER_WINDOW_MS}, then a loud throw naming the socket and the time spent.
   * The daemon decides "dropped", never the local socket flag (a half-open unix socket reads connected until EOF): a
   * round trip on the registered connection that answers within {@link OWNER_PROBE_TIMEOUT_MS} is a no-op, and a
   * timeout or refusal counts as dropped (@cto 8ed8ce41 (a)). A long-lived service calls it before it sends, and again on
   * a `tribe send` exit 75 before its one resend.
   */
  ensureRegistered(): Promise<void>
  /** Attach a push watch to this launch without claiming another name or consuming takeover. */
  attachWatch(
    onNotification: (
      method: string,
      params: Record<string, unknown> | undefined,
      reportOutcome: (outcome: SuccessorYieldOutcome) => Promise<void>,
    ) => void,
    onReconnectExhausted?: ReconnectingClientOpts["onReconnectExhausted"],
  ): Promise<void>
  /** Disconnect the owner. Service authority expires; agents retain recovery semantics. */
  close(): void
}

/** A failed exact-incarnation stop reported over the same authenticated watch. */
export interface SuccessorYieldOutcome {
  readonly outcome: "refused" | "no-effect" | "unknown-after-write"
  readonly reason: string
  readonly incumbentGeneration: number
  readonly successorGeneration: number
}

type TribeLaunchClient = Pick<DaemonClient, "call" | "close"> & {
  readonly socket: Pick<DaemonClient["socket"], "unref"> & { readonly destroyed?: boolean }
}

export interface TribeLaunchDeps {
  readonly connect: (socketPath: string, options?: { readonly callTimeoutMs?: number }) => Promise<TribeLaunchClient>
  readonly socketPath: () => string
  readonly sleep: (milliseconds: number) => Promise<void>
  readonly processId: () => number
  readonly reconnect?: (options: ReconnectingClientOpts) => Promise<DaemonClient>
}

const CONNECT_ATTEMPTS = 3
const CONNECT_TIMEOUT_MS = 5_000
/** How long {@link TribeLaunchConnection.ensureRegistered} waits across a daemon restart before it throws. */
export const REREGISTER_WINDOW_MS = 60_000
/** The deadline on the owner transport's round trip that decides whether the daemon still holds this launch. */
export const OWNER_PROBE_TIMEOUT_MS = 2_000
const defaultTribeLaunchDeps: TribeLaunchDeps = {
  connect: connectToDaemon,
  socketPath: resolveSocketPath,
  sleep: (milliseconds) =>
    new Promise((resolve) => {
      setTimeout(resolve, milliseconds)
    }),
  processId: () => process.pid,
}

export async function connectTribeLaunch(
  request: TribeLaunchRequest,
  deps: TribeLaunchDeps = defaultTribeLaunchDeps,
): Promise<TribeLaunchConnection> {
  const providerLaunchId = launchIdFor(request)
  const first = await registerLaunch(request, deps, providerLaunchId)
  let current = first
  let watch: DaemonClient | null = null
  let closed = false
  async function reregisterUnlessAnswering(): Promise<void> {
    if (await ownerTransportAnswers(current.client)) return
    current.client.close()
    const startedAt = Date.now()
    const deadline = startedAt + REREGISTER_WINDOW_MS
    for (let delayMs = 250; ; delayMs = Math.min(delayMs * 2, 5_000)) {
      let next: Awaited<ReturnType<typeof registerLaunch>>
      try {
        next = await registerLaunch(request, deps, providerLaunchId)
      } catch (error) {
        if (Date.now() + delayMs > deadline) {
          throw new Error(
            `Tribe could not re-register ${request.name} (launch ${first.launchId}) at ${deps.socketPath()} after ` +
              `${Math.round((Date.now() - startedAt) / 1_000)}s of trying (window ${REREGISTER_WINDOW_MS / 1_000}s): ` +
              (error instanceof Error ? error.message : String(error)),
            { cause: error },
          )
        }
        await deps.sleep(delayMs)
        continue
      }
      // The same original token may be promoted once from its claimed key to its exact verified instance.
      // A verified key never changes again, including back to a claimed key (certifiedReregistrationKey).
      let tokenInstanceKey: string | null = null
      if (next.launchId !== current.launchId && next.processId === first.processId && request.idToken !== undefined) {
        try {
          const claims = readUnverifiedTokenClaims(request.idToken, { generation: true })
          tokenInstanceKey = formatInstanceId(claims.sid, claims.gen)
        } catch (error) {
          next.client.close()
          throw error
        }
      }
      const sameLaunch =
        certifiedReregistrationKey({
          currentKey: current.launchId,
          nextKey: next.launchId,
          claimedKey: deriveTribePersonaLaunchIdentity(request.name, providerLaunchId).providerLaunchKey,
          tokenInstanceKey,
        }) !== null
      if (!sameLaunch || next.processId !== first.processId) {
        next.client.close()
        throw new Error(
          `Tribe re-registered ${request.name} as launch ${next.launchId} under pid ${next.processId}, ` +
            `not its own ${current.launchId} under pid ${first.processId}`,
        )
      }
      current = next
      return
    }
  }
  async function ensureRegistered(): Promise<void> {
    if (closed) throw new Error(`Tribe launch ${first.launchId} (${request.name}) was closed by its owner`)
    // The launch socket and the client's timers are unref'd, so a caller whose only handle is this launch would
    // drain the event loop mid-wait and exit 0. Hold the loop for the whole wait, released on return or throw.
    const hold = setTimeout(() => {}, REREGISTER_WINDOW_MS + OWNER_PROBE_TIMEOUT_MS + 5_000)
    try {
      await reregisterUnlessAnswering()
    } finally {
      clearTimeout(hold)
    }
  }
  return {
    joinRetries: first.joinRetries,
    launchParentPid: first.processId,
    get launchId() {
      return current.launchId
    },
    get sessionId() {
      return current.sessionId
    },
    environment: {
      ...Object.fromEntries(tribeSessionIdentityEnvironmentNames().map((key) => [key, undefined])),
      [TRIBE_LAUNCH_PARENT_PID_ENV]: String(first.processId),
      [TRIBE_NAME_ENV]: request.name,
      [TRIBE_SESSION_NAME_ENV]: request.name,
    },
    isConnected: () => current.client.socket.destroyed !== true,
    ensureRegistered,
    async attachWatch(onNotification, onReconnectExhausted) {
      if (closed) throw new Error(`Tribe launch ${first.launchId} (${request.name}) was closed by its owner`)
      if (watch !== null) throw new Error(`Tribe watch already attached to ${request.name} launch ${first.launchId}`)
      if (request.idToken === undefined || current.sessionId === undefined) {
        throw new Error(
          `Tribe cannot attach ${request.name}'s watch: a verified token and daemon session id are required`,
        )
      }
      const reconnect = deps.reconnect ?? createReconnectingClient
      const attached = await reconnect({
        socketPath: deps.socketPath(),
        noSpawn: true,
        onDisconnect: () => log.warn?.(`${request.name}'s launch watch disconnected; waiting to reattach`),
        onReconnectExhausted: (error, attempts) => {
          log.error?.(`${request.name}'s launch watch could not reattach after ${attempts} attempts: ${String(error)}`)
          onReconnectExhausted?.(error, attempts)
        },
        onConnect: async (client) => {
          // Install the handler before register's response exposes this watch to a competing successor.
          client.onNotification((method, params) => {
            onNotification(method, params, async (outcome) => {
              const reply = (await client.call("successor_yield_outcome", {
                outcome: outcome.outcome,
                reason: outcome.reason,
                incumbentGeneration: outcome.incumbentGeneration,
                successorGeneration: outcome.successorGeneration,
              })) as { updated?: unknown }
              if (reply.updated !== true) {
                throw new Error(`Tribe did not confirm ${request.name}'s successor-yield incident update`)
              }
            })
          })
          await ensureRegistered()
          if (current.sessionId === undefined) {
            throw new Error(`Tribe cannot attach ${request.name}'s watch: the current owner has no daemon session id`)
          }
          const registration = (await client.call("register", {
            name: request.name,
            role: "watch",
            principalClass: request.principalClass,
            domains: [...request.domains],
            project: request.cwd,
            peerSocket: null,
            pid: first.processId,
            protocolVersion: TRIBE_PROTOCOL_VERSION - 1,
            supportedProtocolVersions: [...TRIBE_SUPPORTED_PROTOCOL_VERSIONS],
            launchId: providerLaunchId,
            launchParentPid: first.processId,
            delivery: "push",
            ...(request.provider === undefined ? {} : { provider: request.provider }),
            ...(request.account === undefined ? {} : { account: request.account }),
            idToken: request.idToken,
            takeover: false,
          })) as {
            readonly name?: unknown
            readonly sessionId?: unknown
            readonly launchId?: unknown
            readonly launchParentPid?: unknown
            readonly transportDelivery?: unknown
          }
          if (
            registration.name !== request.name ||
            registration.sessionId !== current.sessionId ||
            registration.launchId !== current.launchId ||
            registration.launchParentPid !== first.processId ||
            registration.transportDelivery !== "push"
          ) {
            throw new Error(
              `Tribe watch for ${request.name} did not attach to its owner session ${current.sessionId} ` +
                `under launch ${current.launchId}/${first.processId}: ${JSON.stringify(registration)}`,
            )
          }
          client.socket.unref()
        },
      })
      if (closed) {
        attached.close()
        throw new Error(`Tribe launch ${first.launchId} (${request.name}) closed while attaching its watch`)
      }
      watch = attached
    },
    close: () => {
      closed = true
      watch?.close()
      current.client.close()
    },
  }
}

/**
 * Whether the daemon still answers on the registered owner connection: one cheap round trip under a short deadline. A
 * destroyed socket, a refusal or a timeout all mean the registration cannot be relied on, and the caller re-registers.
 */
async function ownerTransportAnswers(client: TribeLaunchClient): Promise<boolean> {
  if (client.socket.destroyed === true) return false
  try {
    await client.call("cli_daemon", {}, { timeoutMs: OWNER_PROBE_TIMEOUT_MS })
    return true
  } catch {
    // silent-fallback-allow: an unanswered probe IS the answer "dropped"; ensureRegistered re-registers, or throws loud.
    return false
  }
}

/** One certified registration, CONNECT_ATTEMPTS tries: the owner client it holds, and what the daemon keyed. */
async function registerLaunch(
  request: TribeLaunchRequest,
  deps: TribeLaunchDeps,
  providerLaunchId: string,
): Promise<{
  client: TribeLaunchClient
  joinRetries: number
  launchId: string
  processId: number
  sessionId?: string
}> {
  let lastError: unknown
  const attemptedClients = new Set<TribeLaunchClient>()
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
    let client: TribeLaunchClient | undefined
    try {
      const processId = deps.processId()
      const identity = deriveTribePersonaLaunchIdentity(request.name, providerLaunchId)
      // 25074 (@cto 95c2be2d): the client never omits the launch id it was given. A register with a token sends both,
      // the daemon decides the keying (`<sid>@<gen>` for a verified token) and returns it, and this client certifies
      // against what the daemon keyed (@cto b58e4715).
      const byToken = request.idToken !== undefined
      client = await deps.connect(deps.socketPath(), { callTimeoutMs: CONNECT_TIMEOUT_MS })
      // A one-shot owns one transport. Its injected connector may return the client this bootstrap already closed;
      // preserve the failure that closed it instead of replacing that refusal with a call on an ended socket.
      if (attemptedClients.has(client)) throw lastError
      attemptedClients.add(client)
      const registration = (await client.call("register", {
        name: request.name,
        role: "member",
        principalClass: request.principalClass,
        domains: [...request.domains],
        project: request.cwd,
        peerSocket: null,
        pid: processId,
        // Advertise the rolling compatibility window, exactly as the wire CLI's
        // send/read paths do. The legacy scalar deliberately stays at N-1 so a
        // daemon that predates `supportedProtocolVersions` still accepts us;
        // a current daemon negotiates up from the array. Sending a bare
        // TRIBE_PROTOCOL_VERSION here made every launch fail against a v9
        // daemon — no Codex seat could start at all — because this bootstrap is
        // a fourth register call site living outside vendor/tribe, and the
        // window was only ever wired into the three inside it.
        protocolVersion: TRIBE_PROTOCOL_VERSION - 1,
        supportedProtocolVersions: [...TRIBE_SUPPORTED_PROTOCOL_VERSIONS],
        // legacy wire/storage spelling of instanceId
        launchId: identity.providerLaunchKey,
        launchParentPid: processId,
        delivery: "pull",
        ...(request.provider === undefined ? {} : { provider: request.provider }),
        ...(request.idToken === undefined ? {} : { idToken: request.idToken }),
        ...(request.account === undefined ? {} : { account: request.account }),
        takeover: request.takeover,
      })) as {
        readonly name?: unknown
        readonly sessionId?: unknown
        readonly principalClass?: unknown
        readonly launchId?: unknown
        readonly launchParentPid?: unknown
        readonly protocolVersion?: unknown
        readonly transportDelivery?: unknown
        readonly delivery?: unknown
        readonly identified?: unknown
        readonly identificationRefusal?: unknown
      }
      if (registration.name !== request.name) {
        throw new Error(
          `Tribe registered ${JSON.stringify(registration.name)} instead of ${JSON.stringify(request.name)}`,
        )
      }
      // #44809 (@cto ruling c8c81c33): a reply that says the socket is still an unidentified `pending-*` transport is
      // not a registration, and a send issued on it is refused by the daemon (#38022). Fail loud here, naming what the
      // daemon said, so the caller never sends on a socket the daemon has not identified. An absent field is a daemon
      // that predates it (rolling restart): the name above is then the whole proof, as before.
      if (registration.identified === false) {
        const why =
          typeof registration.identificationRefusal === "string" && registration.identificationRefusal !== ""
            ? registration.identificationRefusal
            : "the daemon answered register with the socket still pending identification"
        throw new Error(
          `${request.name}: registered at ${deps.socketPath()} as an unidentified socket (${why}); no message was sent`,
        )
      }
      if (request.principalClass === "service" && registration.principalClass !== "service") {
        throw new Error(
          `Tribe did not certify service lifetime for ${request.name}; the daemon must support service principals`,
        )
      }
      const launchId = keyedLaunchId(registration, identity.providerLaunchKey, byToken, processId)
      // Transitional v10 daemons have no transport ACK. Only their existing strict
      // stored-pull certification is safe; remove this arm when 10 leaves the window.
      const legacyStoredPull =
        TRIBE_SUPPORTED_PROTOCOL_VERSIONS.includes(10) &&
        (registration.protocolVersion === 10 || registration.protocolVersion === undefined) &&
        registration.transportDelivery === undefined &&
        registration.delivery === undefined
      if (legacyStoredPull) {
        // Protocol 10 lacks a transport ACK: retain its existing stored-pull
        // boundary only while 10 remains supported. This is not launch-life
        // or mailbox-authority certification.
        if (!legacyStoredPullAcknowledged(await client.call("tribe.members", {}), request.name, launchId)) {
          throw new Error(
            `Tribe protocol 10 stored-pull acknowledgement did not certify ${request.name} launch ${launchId}`,
          )
        }
      } else {
        const acknowledgement = validateDeliveryAcknowledgement(registration, "pull")
        if (!acknowledgement.acknowledged) {
          throw new Error(`Tribe delivery acknowledgement did not certify ${request.name}: ${acknowledgement.cause}`)
        }
      }
      // The caller owns this lifetime. A live socket cannot keep a finished
      // service occurrence or provider host alive by itself.
      client.socket.unref()
      return {
        client,
        joinRetries: attempt,
        launchId,
        processId,
        ...(typeof registration.sessionId === "string" ? { sessionId: registration.sessionId } : {}),
      }
    } catch (error) {
      client?.close()
      lastError = error
      if (attempt + 1 < CONNECT_ATTEMPTS) {
        await deps.sleep(100 * (attempt + 1))
      }
    }
  }
  // The last refusal is the cause, so a caller can read its typed kind (a daemon refusal's `data.kind`) rather than
  // parse the message.
  throw new Error(
    `managed Tribe bootstrap failed after ${CONNECT_ATTEMPTS} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    { cause: lastError },
  )
}

/**
 * The provider launch id this register presents (25074 §18(a)): the one it was given, which must be its token's sid
 * when the token names one, or else that sid. The claim is read unverified — the daemon verifies the token — so a token
 * whose claims cannot be read leaves a supplied id to the daemon's judgement.
 */
function launchIdFor(request: TribeLaunchRequest): string {
  const sid = request.idToken === undefined ? undefined : tokenSidClaim(request.idToken)
  if (request.launchId === undefined) {
    if (sid !== undefined) return sid
    throw new Error(
      request.idToken === undefined
        ? `Tribe register for ${request.name} has neither a launch id nor an identity token`
        : `Tribe register for ${request.name} has no launch id and its identity token names no sid`,
    )
  }
  if (sid !== undefined && sid !== request.launchId) {
    throw new Error(
      `Tribe register refused by this client: launch id ${request.launchId} is not this token's sid ${sid}; ` +
        "a hab-launched sender presents the launch it was given, never a minted one",
    )
  }
  return request.launchId
}

/** The `sid` claim of an identity token, read unverified; undefined when its claims cannot be read. */
function tokenSidClaim(token: string): string | undefined {
  try {
    return readUnverifiedTokenClaims(token).sid
  } catch {
    // silent-fallback-allow: an unreadable claim set is the daemon's to judge (unreadable); this read only forms an id.
    return undefined
  }
}

/**
 * The launch identity this register was keyed under (@cto b58e4715, 95c2be2d). The daemon keys a verified token
 * `<sid>@<gen>`, and the sid is the derived launch id's provider part, so a token register certifies the returned id
 * when it is the derived one or that seat's `<sid>@<gen>`, and refuses any other. Without a token the returned id must
 * equal the derived one. A daemon that returns none keyed the launch id it was sent, so the derived id certifies: an old
 * daemon plus this client keeps joining (@cto 57e5f42a). A returned parent pid that is not this harness's refuses.
 */
/**
 * The one re-registration transition every long-lived registered client applies (connectTribeLaunch's
 * reregister latch and the stdio adapter's service registration): the same key keeps the launch; a claimed
 * derived key may promote exactly once to the token's exact verified instance (`tokenInstanceKey`); a
 * verified key never changes again, including back to the claimed key. Returns the key the launch is now
 * certified under, or null when `nextKey` is not this launch. Same-process keying is the caller's check.
 */
export function certifiedReregistrationKey(input: {
  readonly currentKey: string
  readonly nextKey: string
  readonly claimedKey: string
  readonly tokenInstanceKey: string | null
}): string | null {
  if (input.nextKey === input.currentKey) return input.currentKey
  if (
    input.currentKey === input.claimedKey &&
    input.tokenInstanceKey !== null &&
    input.nextKey === input.tokenInstanceKey
  ) {
    return input.nextKey
  }
  return null
}

export function keyedLaunchId(
  registration: { readonly launchId?: unknown; readonly launchParentPid?: unknown },
  derived: string,
  byToken: boolean,
  processId: number,
): string {
  const returned =
    typeof registration.launchId === "string" && registration.launchId.length > 0 ? registration.launchId : null
  if (registration.launchParentPid !== undefined && registration.launchParentPid !== null) {
    if (registration.launchParentPid !== processId) {
      throw new Error(
        `Tribe register refused by this client: the daemon keyed launch parent pid ${String(registration.launchParentPid)}, ` +
          `not this harness's ${processId}`,
      )
    }
  }
  if (returned === null || returned === derived) return derived
  const sid = providerLaunchIdOf(derived)
  if (byToken && returned.startsWith(`${sid}@`) && /^\d+$/u.test(returned.slice(sid.length + 1))) return returned
  throw new Error(
    `Tribe register refused by this client: the daemon keyed launch ${returned}, not the derived ${derived}` +
      (byToken ? ` or its seat's ${sid}@<gen>` : ""),
  )
}

/** retire-when: protocol 10 leaves TRIBE_SUPPORTED_PROTOCOL_VERSIONS.
 * Only the existing stored-pull delivery check; current protocols certify the
 * keyed identity/name and this transport's delivery from register alone. */
function legacyStoredPullAcknowledged(result: unknown, name: string, launchId: string): boolean {
  const text = (result as { readonly content?: readonly [{ readonly text?: unknown }] }).content?.[0]?.text
  if (typeof text !== "string") return false
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(`Tribe protocol 10 stored-pull observation is not JSON for ${name}`, { cause })
  }
  const rows = (parsed as { readonly sessions?: unknown } | null)?.sessions
  return (
    Array.isArray(rows) &&
    rows.some((row: unknown) => {
      if (row === null || typeof row !== "object") return false
      const fact = row as Record<string, unknown>
      return (
        fact.name === name &&
        fact.launch_id === launchId &&
        fact.transport_state === "connected" &&
        fact.delivery === "pull"
      )
    })
  )
}
