/**
 * #44360: the frames the Tribe AHP host sends, as pure builders (no socket), so the contract test pins them.
 * Shapes follow Hightea's Gateway (gateway.ts initialize checks ~6001-6062) and its reference host plugin
 * (ahpd-ext-hi runtime.ts ~300-330 turn actions).
 */
import { createHash, createPublicKey, type KeyObject, sign } from "node:crypto"
import { hostname } from "node:os"
import { HostRefusal } from "./contract.ts"

/** The only AHP version this host speaks; the Gateway closes 4004 on anything else. */
export const AHP_PROTOCOL_VERSION = "1.1.0"
/** AHP's error for a protocol version the host does not speak. */
export const UNSUPPORTED_PROTOCOL_VERSION = -32005

/**
 * The `_meta` key of the Gateway's installation challenge (initialize params) and of this host's proof (its answer):
 * hi-ahp-ext COMPUTER_INSTALLATION_META. The proof is what makes Hightea record this host's verified computer
 * (gateway.ts #attestComputer), without which every agent on it reads AGENT_IDENTITY_UNREAD.
 */
export const COMPUTER_INSTALLATION_META = "x-hh/computer-installation"

/** The challenge's fields this host signs (hi-ahp-ext ComputerInstallationChallengeSchema; agentBindings is not signed). */
export interface InstallationChallenge {
  readonly challenge: string
  readonly workspaceId: string
  readonly hostId: string
}

/**
 * #40107: one member this host serves, under its installation-local alias (hi-ahp-ext ComputerAgentAliasesSchema). The
 * Gateway keeps an inventory binding only for a member it holds an alias or a share for (gateway.ts #hostInventory), so
 * a seat-file member with no alias reads AGENT_IDENTITY_UNREAD and makes the whole computer incomplete.
 */
export interface AgentAlias {
  readonly memberId: string
  /** base64url(sha256(Ed25519 signature over the alias tag)), 43 characters: {@link localAgentId}. */
  readonly localAgentId: string
}

/** hi-ahp-ext ComputerInstallationProof (strict: exactly these keys). */
export interface InstallationProof {
  /** The raw 32-byte Ed25519 public key, base64url (43 characters). */
  readonly publicKey: string
  /** Ed25519 over {@link installationProofBytes}, base64url (86 characters). */
  readonly signature: string
  /** Absent only for a caller that asserts none; the link always sends the list, empty when it serves no member. */
  readonly agentAliases?: readonly AgentAlias[]
  /** The team this host joined: its home team (computer_installations.origin_workspace_id). */
  readonly originWorkspaceId?: string
}

/**
 * The exact bytes Hightea verifies: UTF-8 of hi-ahp-ext computerInstallationProofBytes. The alias pairs are present
 * exactly when aliases are asserted (an empty list still adds `[]`), in the order sent; the origin pair exactly when the
 * origin is. Tribe cannot depend on @hi/ahp-ext (a private workspace package), so tribe-ahp-contract.hightea.test.ts
 * pins these bytes against that function, byte for byte.
 */
export function installationProofBytes(
  challenge: InstallationChallenge,
  agentAliases?: readonly AgentAlias[],
  originWorkspaceId?: string,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([
      "hightea/computer-installation/v1",
      challenge.challenge,
      challenge.workspaceId,
      challenge.hostId,
      ...(agentAliases === undefined ? [] : [agentAliases.map((alias) => [alias.memberId, alias.localAgentId])]),
      ...(originWorkspaceId === undefined ? [] : [["originWorkspaceId", originWorkspaceId]]),
    ]),
  )
}

/**
 * A member's installation-local alias (ahpd-ext-hi plugin.ts agentAliases): stable for this key and member, and
 * unguessable without the key. Ed25519 signatures are deterministic, so every connect proves the same alias.
 */
export function localAgentId(key: KeyObject, memberId: string): string {
  const tag = new TextEncoder().encode(JSON.stringify(["hightea/local-agent/v1", memberId]))
  return createHash("sha256")
    .update(sign(null, tag, key))
    .digest("base64url")
}

/**
 * Sign a challenge with the host's installation key (ahpd-ext-hi plugin.ts proveInstallation). `members` (repeats
 * dropped, order kept) become the asserted aliases; `originWorkspaceId` the asserted home team.
 */
export function installationProof(
  key: KeyObject,
  challenge: InstallationChallenge,
  assert: { readonly members?: readonly string[]; readonly originWorkspaceId?: string } = {},
): InstallationProof {
  const jwk = createPublicKey(key).export({ format: "jwk" })
  if (typeof jwk.x !== "string") throw new Error("the installation key has no Ed25519 public half")
  const agentAliases =
    assert.members === undefined
      ? undefined
      : [...new Set(assert.members)].map((memberId) => ({ memberId, localAgentId: localAgentId(key, memberId) }))
  const bytes = installationProofBytes(challenge, agentAliases, assert.originWorkspaceId)
  return {
    publicKey: jwk.x,
    signature: sign(null, bytes, key).toString("base64url"),
    ...(agentAliases === undefined ? {} : { agentAliases }),
    ...(assert.originWorkspaceId === undefined ? {} : { originWorkspaceId: assert.originWorkspaceId }),
  }
}

/**
 * #44572: the installation key as a signer, for S3's pairing (computer-pairing@1): the key stays inside; a caller gets
 * its id and signatures only. `keyId` is Hightea's computerId for this key: base64url SHA-256 of the raw 32 public-key
 * bytes (hicloud-cf-team member-ask-token.ts memberAskKeyId, ahpd-ext-hi trusted-keys.ts trustedKeyId).
 */
export interface InstallationSigner {
  readonly keyId: string
  /** The raw 32-byte Ed25519 public key, base64url. */
  readonly publicKey: string
  /** Ed25519 over `bytes`. */
  sign(bytes: Uint8Array): Uint8Array
}

export function installationSigner(key: KeyObject): InstallationSigner {
  const jwk = createPublicKey(key).export({ format: "jwk" })
  if (typeof jwk.x !== "string") throw new Error("the installation key has no Ed25519 public half")
  const publicKey = jwk.x
  return {
    keyId: createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("base64url"),
    publicKey,
    sign: (bytes) => new Uint8Array(sign(null, bytes, key)),
  }
}

/**
 * #44360: the name this host gives itself in initialize `_meta.hostName` (hicloud-cf-gw gateway.ts #recordHostName), so
 * Hightea's screens name the computer instead of "This agent host". Both fields must pass Hightea's HostNameSchema
 * (hicloud-cf-team host-join-types.ts: trimmed, 1 to 64 characters, no control characters); the Gateway sets the name only
 * while the host's row has none or still reads `machine`, so a name a person chose stays. `machine` is the short host
 * name (`hab1` of `hab1.example.lan`); a machine with no usable name sends none.
 */
export const HOST_NAME_SUFFIX = " · Tribe"
export function tribeHostName(machineName: string = hostname()): { name: string; machine: string } | undefined {
  const machine = (machineName.split(".")[0] ?? "")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim()
    .slice(0, 64 - HOST_NAME_SUFFIX.length)
    .trim()
  return machine === "" ? undefined : { name: `${machine}${HOST_NAME_SUFFIX}`, machine }
}

/** The answer to the Gateway's initialize. `_meta` is always present: the Gateway reads a missing one as unreported. */
export function initializeResult(opts: {
  name: string
  version: string
  capabilities: readonly string[]
  installation?: InstallationProof
  hostName?: { readonly name: string; readonly machine: string }
}) {
  return {
    protocolVersion: AHP_PROTOCOL_VERSION,
    serverInfo: { name: opts.name, version: opts.version },
    _meta: {
      capabilities: [...opts.capabilities],
      ...(opts.hostName === undefined
        ? {}
        : { hostName: { name: opts.hostName.name, machine: opts.hostName.machine } }),
      ...(opts.installation === undefined
        ? {}
        : {
            [COMPUTER_INSTALLATION_META]: {
              publicKey: opts.installation.publicKey,
              signature: opts.installation.signature,
              ...(opts.installation.agentAliases === undefined
                ? {}
                : {
                    agentAliases: opts.installation.agentAliases.map((alias) => ({
                      memberId: alias.memberId,
                      localAgentId: alias.localAgentId,
                    })),
                  }),
              ...(opts.installation.originWorkspaceId === undefined
                ? {}
                : { originWorkspaceId: opts.installation.originWorkspaceId }),
            },
          }),
    },
  }
}

/** AHP's error answer to an initialize that offers no version this host speaks (ahpd-ext-hi runtime.ts initialize). */
export function unsupportedProtocolVersionError() {
  return {
    code: UNSUPPORTED_PROTOCOL_VERSION,
    message: "UnsupportedProtocolVersion",
    data: { supportedVersions: [AHP_PROTOCOL_VERSION] },
  }
}

/**
 * The Gateway's keepalive pair (hi-ahp-ext host-socket-ping.ts). The edge answers this exact text byte for byte; any
 * other ping text gets no answer, so these are copied, never rebuilt from parts.
 */
export const HOST_PING = JSON.stringify({
  jsonrpc: "2.0",
  id: "ping",
  method: "ping",
  params: { channel: "ahp-root://" },
})
export const HOST_PONG = JSON.stringify({ jsonrpc: "2.0", id: "ping", result: null })

/** JSON-RPC's method-not-found, naming the method the Gateway asked for. */
export function methodNotFoundError(method: string) {
  return { code: -32601, message: `Method not found: ${method}`, data: { code: "METHOD_NOT_FOUND", method } }
}

/**
 * A handler's named refusal. The message is the code, as ahpd-ext-hi answers its own refusals (`-32000`, message = code),
 * so the Gateway's hostRequestOutcome reads it as `refused`; the handler's sentence rides in `data.detail`.
 */
export function refusalError(refusal: HostRefusal) {
  if (refusal.rpcCode !== undefined) {
    return { code: refusal.rpcCode, message: refusal.message, data: { code: refusal.code } }
  }
  return { code: -32000, message: refusal.code, data: { detail: refusal.message } }
}

/**
 * AHP's NotFound for a resource this host does not serve. The Gateway's servicesRefusal reads -32001 naming an
 * hh-services:// URI as a standing refusal, so its backup pull is not retried every quarter hour.
 */
export const AHP_NOT_FOUND = -32001
export function resourceNotServed(uri: string): HostRefusal {
  return new HostRefusal(
    "RESOURCE_UNSUPPORTED",
    `Resource not found: ${uri} (a Tribe host serves no resources)`,
    AHP_NOT_FOUND,
  )
}

/** A handler that threw something other than a HostRefusal: a bounded code, never the exception text. */
export const HOST_INTERNAL_ERROR = "HOST_INTERNAL_ERROR"
export function internalError() {
  return { code: -32603, message: HOST_INTERNAL_ERROR }
}

/** A request that arrived before this connection's initialize was answered (AHP: initialize comes first). */
export const HOST_NOT_INITIALIZED = "HOST_NOT_INITIALIZED"
export function notInitializedError() {
  return { code: -32000, message: HOST_NOT_INITIALIZED }
}

export interface TurnIds {
  readonly chat: string
  readonly turnId: string
}

/** A seat said "done": the turn finished. No assistant text: the seat's own thread reply is the answer. */
export function turnCompleteAction(ids: TurnIds, durationMs: number) {
  return { channel: ids.chat, action: { type: "chat/turnComplete", turnId: ids.turnId, duration: durationMs } }
}

/** A seat said "failed", or the host could not wake it: the turn ends with a bounded code the Gateway reads. */
export function turnErrorAction(ids: TurnIds, durationMs: number, errorType: string, message: string) {
  return {
    channel: ids.chat,
    action: {
      type: "chat/error",
      turnId: ids.turnId,
      duration: durationMs,
      part: { kind: "error", error: { errorType, message } },
    },
  }
}

/**
 * The `origin.clientId` this host echoes on a wake's acknowledgement. The Gateway pairs the echo by turn id and
 * clientSeq and reads no particular client id; ahpd-ext-hi falls back to this same name (runtime.ts wakeAckAction).
 */
export const GATEWAY_CLIENT_ID = "hightea-gateway"

/** The session a createSession made is ready: AHP's `session/ready` on the session's own channel, naming its turn. */
export function sessionReadyAction(session: string, turnId: string) {
  return { channel: session, action: { type: "session/ready", turnId } }
}

/** The wake started: AHP's own `chat/turnStarted`, echoing the Gateway's clientSeq (its acknowledgement of the wake). */
export function turnStartedAction(ids: TurnIds, clientSeq: number, startedAtMs: number) {
  return {
    channel: ids.chat,
    origin: { clientId: GATEWAY_CLIENT_ID, clientSeq },
    action: { type: "chat/turnStarted", turnId: ids.turnId, startedAt: new Date(startedAtMs).toISOString() },
  }
}

/**
 * The wake refused before it started: the Gateway's `chat/turnStarted` echoed with a bounded code as `rejectionReason`
 * (ahpd-ext-hi wakeAckAction "refused"). FOREIGN_SESSION makes the Gateway drop its session mapping and create again.
 */
export function turnRefusedAction(ids: TurnIds, clientSeq: number, code: string) {
  return {
    channel: ids.chat,
    origin: { clientId: GATEWAY_CLIENT_ID, clientSeq },
    rejectionReason: code,
    action: { type: "chat/turnStarted", turnId: ids.turnId },
  }
}

/** A session's snapshot: the Gateway reads only `defaultChat`, the one place AHP keeps the chat URI. */
export function sessionSnapshot(session: string, chat: string) {
  return { snapshot: { resource: session, state: { defaultChat: chat } } }
}

/** A chat's snapshot: its running turn, if any; this host never queues a wake, so the queue is always empty. */
export function chatSnapshot(chat: string, runningTurnId: string | undefined) {
  return {
    snapshot: {
      resource: chat,
      state: { ...(runningTurnId === undefined ? {} : { activeTurn: { id: runningTurnId } }), queuedMessages: [] },
    },
  }
}

/** Where the Gateway aims a session's delivery token (hi-ahp-ext HostToolsServerSchema): a host fact, no content. */
export interface HostToolsServer {
  readonly resource: string
  readonly customizationId: string
}

/**
 * One listSessions row (hi-ahp-ext HostSessionRowSchema, strict): the session, its member, and the server its token is
 * aimed at. Naming the server is what makes the Gateway send `authenticate` with the turn's token.
 */
export function sessionRow(session: string, memberId: string, server: HostToolsServer) {
  return {
    resource: session,
    _meta: { "hh/agentMemberId": memberId, "hh/hostTools": { available: true, server: { ...server } } },
  }
}

/**
 * AHP's `auth/required` for a running turn's session (hi-ahp-ext HostAuthRequiredSchema): the Gateway mints a fresh
 * token, sends it with `authenticate`, and counts the renewal as the turn's heartbeat against its running deadline.
 */
export function authRequired(session: string, resource: string) {
  return { channel: session, resource, reason: "expired" as const }
}

/** A pane seat cannot be interrupted from the host: a running-turn cancel is refused by name, never dropped. */
export function turnCancelledRefusal(turnId: string): HostRefusal {
  return new HostRefusal(
    "TURN_CANCEL_UNSUPPORTED",
    `turn ${turnId} runs in a Tribe seat's own pane, which this host cannot interrupt`,
  )
}
