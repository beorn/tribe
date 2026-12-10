/**
 * The ONE sender for every producer that is not a seat's own conversation (25074 3d-1c, @cto 082a4259): `hab
 * attention`, `hab page project`, `ag quota wall`, the root incident emitters, telegram, coordination-watch and
 * yrd-notify. Recipient diagnostic reads need no identity. Emitter reads and sends register as the launch's identity token names, so every
 * producer has one answer to "who am I on the wire" (25689 moved the client here from hab-cli so both CLIs share it).
 */
import { tryAcquireFlock, type FlockHandle } from "@bearly/flock"
import { fileLockHolders, formatLockHolders } from "@bearly/flock/holders"
import { connectTribeLaunch } from "./launch-registration.ts"
import {
  oneShotRegisterParams,
  readLaunchInboxTargetFromEnvironment,
  resolveLaunchSeat,
  type LaunchSeat,
} from "./launch-seat.ts"
import { mcpJsonContent } from "./cli/mcp-json-content.ts"
import { HAB_ID_TOKEN_ENV, readIdentityTokenFromEnvironment, readUnverifiedTokenClaims } from "./lib/identity-token.ts"
import { resolveSocketTarget } from "./paths.ts"
import { withDaemonCall, type DaemonCallOutcome } from "./util.ts"
import type { DaemonClient } from "./client.ts"

export {
  LAUNCH_UNROUTABLE,
  LAUNCH_UNROUTABLE_EXIT_CODE,
  isLaunchUnroutable,
  resolveLaunchSeat,
  type DaemonCall,
  type LaunchSeat,
} from "./launch-seat.ts"

/** Whole connect+call budget per daemon operation; tribe.health took ~5s under load. */
export const TRIBE_DAEMON_DEADLINE_MS = 10_000

export interface TribeDaemonCalls {
  /** `tribe.pending {owner}` — the open balls `owner` must answer; needs no identity. */
  pendingFor(owner: string): Promise<DaemonCallOutcome<unknown>>
  /** `tribe.members {all: true}` — every session row the daemon has, disconnected included; needs no identity. */
  members(): Promise<DaemonCallOutcome<unknown>>
  /** Register as this launch's token names (see {@link launchSender}), then `tribe.send` with these params VERBATIM. */
  sendAs(params: Readonly<Record<string, unknown>>): Promise<SendOutcome>
  /** Register as this launch's token names, then `tribe.pending {owner, close}` to withdraw a request ball. */
  closeAs(owner: string, requestId: string): Promise<SendOutcome>
}

/**
 * An authenticated operation's outcome. `refused` is the daemon declining it in-band (its result carries `error`),
 * carried as data so a caller tells it from a transport failure by kind (@cto 26ff1f69 rider 1): nothing was stored.
 */
export type SendOutcome = DaemonCallOutcome<unknown> | Readonly<{ kind: "refused"; refusal: string }>

export function tribeDaemonCalls(
  producer: string,
  opts: {
    socketPath?: string
    deadlineMs?: number
    /** Where the launch's identity token is read (HAB_ID_TOKEN); the process environment by default. */
    env?: Readonly<NodeJS.ProcessEnv>
  } = {},
): TribeDaemonCalls {
  const socket = resolveSocketTarget(opts.socketPath)
  const deadlineMs = opts.deadlineMs ?? TRIBE_DAEMON_DEADLINE_MS
  const authenticatedCall = async (method: string, params: Readonly<Record<string, unknown>>): Promise<SendOutcome> => {
    let sender: LaunchSender
    try {
      sender = launchSender(producer, opts.env ?? process.env)
    } catch (error) {
      return { kind: "error", message: error instanceof Error ? error.message : String(error) }
    }
    const outcome = await withDaemonCall(
      { ...socket, deadlineMs, callTimeoutMs: deadlineMs, reading: method },
      async (client) => {
        await registerLaunchSender(client, sender, { producer, socketPath: socket.socketPath })
        try {
          return await client.call(method, params)
        } finally {
          // #43260: the call is done either way; a refused leave costs the next sender a grace window, not this call.
          await releaseLaunchSender(client, sender).catch((error: unknown) => {
            console.error(
              `${producer}: WARNING the daemon refused this sender's leave, so the next send on this token may meet its ` +
                `row: ${error instanceof Error ? error.message : String(error)}`,
            )
          })
        }
      },
    )
    if (outcome.kind !== "ok") return outcome
    const refusal = (mcpJsonContent(outcome.value) as { readonly error?: unknown } | null)?.error
    return typeof refusal === "string" && refusal.length > 0 ? { kind: "refused", refusal } : outcome
  }
  return {
    pendingFor: (owner) =>
      withDaemonCall({ ...socket, deadlineMs, reading: "tribe.pending" }, (client) =>
        client.call("tribe.pending", { owner }),
      ),
    members: () =>
      withDaemonCall({ ...socket, deadlineMs, reading: "tribe.members" }, (client) =>
        client.call("tribe.members", { all: true }),
      ),
    sendAs: (params) => authenticatedCall("tribe.send", params),
    closeAs: (owner, requestId) => authenticatedCall("tribe.pending", { owner, close: requestId }),
  }
}

/**
 * Who a launch's sends register as (25074 3d-1c, @cto 082a4259): the one answer to "who am I on the wire" for every
 * producer that is not a seat's own conversation. The producer itself rides in the message (an incident's emitter, a
 * page's line).
 */
export type LaunchSender =
  | Readonly<{ kind: "service"; name: string; idToken: string }>
  | Readonly<{ kind: "seat"; name: string; launchId: string; idToken: string }>

/**
 * Who `producer` sends as. A hab service's token (act.kind "service") registers as that service, on its token; a
 * seat's token registers as the seat, fanning into its live session through the launch the token's sid names; no
 * token is refused, naming the producer and the cure. The claims are read unverified, for their shape only: the
 * daemon verifies the token. Throws on a missing or malformed token.
 */
export function launchSender(producer: string, env: Readonly<NodeJS.ProcessEnv>): LaunchSender {
  const idToken = readIdentityTokenFromEnvironment(env)
  if (idToken === null) {
    throw new Error(
      `${producer}: no identity token (${HAB_ID_TOKEN_ENV}) to send as; run it from a hab seat, or as the hab ` +
        "service whose token names it",
    )
  }
  let claims: ReturnType<typeof readUnverifiedTokenClaims>
  try {
    claims = readUnverifiedTokenClaims(idToken)
  } catch (error) {
    throw new Error(`${producer}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return claims.kind === "service"
    ? { kind: "service", name: claims.actor, idToken }
    : { kind: "seat", name: claims.actor, launchId: claims.sid, idToken }
}

/**
 * #43260: end a one-shot SERVICE sender's launch before its connection closes: leave("harness-exited") tells the daemon
 * this launch is over, so the next sender on the same token (Yrd's drain runs one per row) takes the name at once,
 * instead of meeting this row while this process is still exiting. A seat sender joined a live seat's launch and must
 * never end it, so a seat is left alone. Throws when the daemon refuses the leave.
 */
export async function releaseLaunchSender(client: DaemonClient, sender: LaunchSender): Promise<void> {
  if (sender.kind !== "service") return
  await client.call("leave", { reason: "harness-exited" })
}

/**
 * #43642 (@cto d631d1de, plan A): the host lock one service name's senders take in turn. Every one-shot of a service
 * registers its own launch under the service's one name, and the daemon refuses a second live holder of a name
 * (name-conflict), so two senders of one service that overlap by milliseconds (Yrd's notify drain, a release worker
 * and an outbox entry, all "yrd-hightea") made one of them fail. Held from before register until the connection
 * closes, it turns that overlap into a short wait the daemon never sees. Beside the daemon's socket, per name.
 */
export function serviceSendLockPath(socketPath: string, name: string): string {
  return `${socketPath}.service-${name.replace(/[^A-Za-z0-9._-]/g, "_")}.lock`
}

/** Take `path` without parking the thread, until `stillWanted` says no; null when it is no longer wanted. */
async function takeServiceSendLock(
  path: string,
  name: string,
  stillWanted: () => boolean,
): Promise<FlockHandle | null> {
  for (let waitMs = 10; stillWanted(); waitMs = Math.min(waitMs * 2, 200)) {
    const held = tryAcquireFlock(path, { body: `${String(process.pid)} ${name}\n`, noFollow: true })
    if (held !== null) return held
    await new Promise((resolve) => {
      setTimeout(resolve, waitMs)
    })
  }
  return null
}

/**
 * Register `client` as `sender`; the name the daemon granted. A service registers its own launch on its token; a seat
 * registers under the daemon's own launch tuple, so the connection joins the live seat without takeover. A caller
 * that sends several messages on one connection (yrd-notify) registers it here once.
 */
export async function registerLaunchSender(
  client: DaemonClient,
  sender: LaunchSender,
  context: Readonly<{ producer: string; socketPath: string }>,
): Promise<string> {
  if (sender.kind === "service") {
    // connectTribeLaunch unrefs the socket before its promise resolves. A one-shot
    // service can otherwise exit 0 in that gap without sending its message.
    // Hold the loop through registration and give a contended or stalled launch
    // an explicit failure. The caller owns one client, so a retry after that
    // client closes cannot be used to send its message.
    let deadline: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    let lock: FlockHandle | null = null
    const lockPath = serviceSendLockPath(context.socketPath, sender.name)
    try {
      // connectTribeLaunch refuses any grant but the name it asked for.
      await Promise.race([
        (async () => {
          lock = await takeServiceSendLock(lockPath, sender.name, () => !timedOut)
          if (lock === null) return
          // Released when this connection closes, after the caller's leave (#43260) has given the name back.
          const held = lock
          client.socket.once("close", () => held.release())
          await connectTribeLaunch(
            {
              name: sender.name,
              idToken: sender.idToken,
              principalClass: "service",
              cwd: process.cwd(),
              domains: ["service"],
              takeover: false,
            },
            {
              connect: () => Promise.resolve(client),
              socketPath: () => context.socketPath,
              sleep: (ms) =>
                new Promise((resolve) => {
                  setTimeout(resolve, ms)
                }),
              processId: () => process.pid,
            },
          )
        })(),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => {
            timedOut = true
            reject(
              new Error(
                lock === null
                  ? `could not register service ${sender.name} at ${context.socketPath} within 20s: another sender of ${sender.name} on this host held ${lockPath} the whole time (${formatLockHolders(fileLockHolders([lockPath], { self: process.pid }))}); no message was sent`
                  : `could not register service ${sender.name} at ${context.socketPath} within 20s; no message was sent`,
              ),
            )
          }, TRIBE_DAEMON_DEADLINE_MS * 2)
        }),
      ])
      // A one-shot caller must keep the socket live until its final call and close.
      client.socket.ref()
      return sender.name
    } catch (error) {
      // A refused or timed-out registration sends nothing on this connection: the next sender need not wait for it.
      ;(lock as FlockHandle | null)?.release()
      throw error
    } finally {
      if (deadline !== undefined) clearTimeout(deadline)
    }
  }
  const seat = await resolveLaunchSeat((method, params) => client.call(method, params), {
    launchId: sender.launchId,
    idToken: sender.idToken,
    persona: sender.name,
  })
  const registered = mcpJsonContent(
    await client.call(
      "register",
      oneShotRegisterParams({
        // The token names the spawn-time actor; the daemon reapplies any runtime rename from the launch tuple.
        name: sender.name,
        idToken: sender.idToken,
        launchId: seat.launchId,
        launchParentPid: seat.launchParentPid,
      }),
    ),
  ) as { readonly name?: unknown }
  if (registered.name !== seat.session) {
    throw new Error(
      `${context.producer}: Tribe registered ${JSON.stringify(registered.name)} instead of the seat ${seat.session} ` +
        `that holds launch ${sender.launchId}`,
    )
  }
  return seat.session
}

/** Milliseconds as seconds for a sentence: 300 is "0.3 s", 10000 is "10 s". */
function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))} s`
}

export function describeDaemonOutcome(outcome: SendOutcome): string {
  switch (outcome.kind) {
    case "ok":
      return "ok"
    case "timeout":
      return `timed out after ${seconds(outcome.afterMs)} reading ${outcome.reading}`
    case "no-daemon":
      return outcome.socketPath === undefined
        ? "no daemon (socket refused or absent)"
        : `no daemon at ${outcome.socketPath} (${outcome.socketSource ?? "socket source unavailable"})`
    case "error":
      return outcome.message
    case "refused":
      return `refused by the daemon: ${outcome.refusal}`
  }
}

/**
 * Resolve the daemon-authenticated seat and `(launch_id, launch_parent_pid)` tuple for this
 * process's `HAB_ID_TOKEN` via `resolveLaunchSeat` (`cli_inbox_status_by_launch_v1` without
 * `receipt: true`), so seat-name/tuple callers never record a false attention-read receipt
 * (#26523, @cto 55a8b9fc / 6ebb2ba3).
 */
export async function resolveLaunchSeatFromEnvironment(
  opts: {
    socketPath?: string
    deadlineMs?: number
    env?: Readonly<NodeJS.ProcessEnv>
  } = {},
): Promise<DaemonCallOutcome<LaunchSeat>> {
  const target = readLaunchInboxTargetFromEnvironment(opts.env ?? process.env)
  if (!target.ok) {
    return { kind: "error", message: target.reason }
  }
  const socket = resolveSocketTarget(opts.socketPath)
  const deadlineMs = opts.deadlineMs ?? TRIBE_DAEMON_DEADLINE_MS
  return withDaemonCall(
    { ...socket, deadlineMs, callTimeoutMs: deadlineMs, reading: "cli_inbox_status_by_launch_v1" },
    (client) =>
      resolveLaunchSeat((method, params) => client.call(method, params), {
        launchId: target.launchId,
        idToken: target.idToken,
        persona: target.persona ?? null,
      }),
  )
}
