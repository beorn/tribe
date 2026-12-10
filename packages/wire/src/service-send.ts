/**
 * The ONE sender for every producer that is not a seat's own conversation (25074 3d-1c, @cto 082a4259); see
 * `service-send-core.ts`. This module adds #43642's host lock: a service's one-shots take its name in turn.
 */
import { tryAcquireFlock, type FlockHandle } from "@bearly/flock"
import { fileLockHolders, formatLockHolders } from "@bearly/flock/holders"
import {
  registerLaunchSender as registerLaunchSenderUnlocked,
  releaseLaunchSender,
  launchSender,
  TRIBE_DAEMON_DEADLINE_MS,
  type LaunchSender,
  type SendOutcome,
  type ServiceSendLock,
  type TribeDaemonCalls,
} from "./service-send-core.ts"
import { mcpJsonContent } from "./cli/mcp-json-content.ts"
import { resolveSocketTarget } from "./paths.ts"
import { withDaemonCall } from "./util.ts"
import type { DaemonClient } from "./client.ts"

export * from "./service-send-core.ts"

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

/** The flock lock every caller of this module registers a service under. */
export const FLOCK_SERVICE_SEND_LOCK: ServiceSendLock = {
  path: serviceSendLockPath,
  take: takeServiceSendLock,
  holders: (path) => formatLockHolders(fileLockHolders([path], { self: process.pid })),
}

/** {@link registerLaunchSenderUnlocked} under this host's {@link FLOCK_SERVICE_SEND_LOCK}. */
export function registerLaunchSender(
  client: DaemonClient,
  sender: LaunchSender,
  context: Readonly<{ producer: string; socketPath: string }>,
): Promise<string> {
  return registerLaunchSenderUnlocked(client, sender, { ...context, serviceLock: FLOCK_SERVICE_SEND_LOCK })
}
