/**
 * #44360 lane 3 (@cto plan GO condition 7; @cto 0757c4d6 option A): Tribe's AHP host frames, pinned against Hightea's
 * own validators, so a Gateway change to a frame Tribe uses fails here.
 *
 * Cross-repo by name: this test reads an exact Hightea revision from the Git store at HIGHTEA_ROOT (default /hh/hightea).
 * Validators, source checks and recordings all come from the same disposable checkout and frozen lockfile. A missing
 * revision, dependency or export fails by name. The revision appears in failures and in the one-line pass log.
 *
 * Direction (@cto 0757c4d6 3): it catches a Gateway change when Tribe's suite runs (hab1's full suite, Tribe heads).
 *
 * @failure  a Gateway change to a frame the Tribe AHP host sends or answers reaches hab1 unannounced, and seats stop
 *           getting Hightea mentions
 * @level    l1
 * @consumer #44360 Tribe as an AHP host (plan GO condition 7)
 * @testonly none
 * @reach    fs-walk <fixture-only: lists Hightea's recorded host-frames*.json under HIGHTEA_ROOT, outside this repo>
 * @source-grep cross-repo contract reads Hightea's plugin.ts and mcp-room-tools.ts source to pin alias derivation and turn defaults
 */
import { execFileSync } from "node:child_process"
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { safeRemoveSync } from "removely"
import { afterAll, describe, expect, test } from "vitest"
import { TRIBE_HOST_SERVER_INFO } from "tribe-wire/lib/ahp-host-join"
import { HostRefusal, type SeatRoster, type SeatWaker } from "./contract.ts"
import { createMcpReplyPoster } from "./reply-poster.ts"
import { signedPostBytes as signedAskBytes } from "./signed-asks.ts"
import { agentsListResult, registerAgentsList } from "./agents-list.ts"
import { agentShareInput, parseAgentBindings } from "./bindings.ts"
import { registerLinkRows } from "./index.ts"
import { type LinkSocket, startHostLink } from "./link.ts"
import { parseThreadRead, THREAD_READ_ARGUMENTS, threadReadRequest } from "./room-read.ts"
import { createSessionHost, MEMBER_REMOVAL, TRIBE_TOOLS_CUSTOMIZATION_ID } from "./sessions.ts"
import { createOwnTurnClient, OWN_TURN_METHOD, parseOwnTurnEndResult, parseOwnTurnOpenResult } from "./own-turn.ts"
import { VOICE_CLOSE_METHOD, VOICE_MINT_CAPABILITY, VOICE_MINT_METHOD, registerVoiceMint } from "./voice-mint.ts"
import { createHostTables } from "./tables.ts"
import {
  AHP_PROTOCOL_VERSION,
  COMPUTER_INSTALLATION_META,
  initializeResult,
  installationProof,
  installationProofBytes,
  installationSigner,
  localAgentId,
  refusalError,
  tribeHostName,
  turnCancelledRefusal,
  turnCompleteAction,
  turnErrorAction,
} from "./frames.ts"

/** Every Hightea symbol this test reads, in one list: a rename upstream fails on its own name here. */
const HIGHTEA_SYMBOLS = [
  "parseHostActionNotification",
  "HOST_ACTION_TYPES",
  "hostCan",
  "HOST_FEATURES",
  "HELLO_CAPABILITIES_MAX",
  "META_ROUTING_IDS_CAPABILITY",
  "WAKE_NOTIFICATION_CAPABILITY",
  "AGENT_WAKE_CAPABILITY",
  "AGENTS_CHANGED_CAPABILITY",
  "AgentsChangedNotificationSchema",
  "AGENTS_LIST_METHOD",
  "AgentRecordRowSchema",
  "RENAMED_HOST_METHODS",
  "readConfiguredAgents",
  "WakeMetaSchema",
  "WakeRemovalAnswerSchema",
  "COMPUTER_INSTALLATION_META",
  "ComputerInstallationChallengeSchema",
  "ComputerInstallationProofSchema",
  "computerInstallationProofBytes",
  "agentWakersBytes",
  "ComputerAgentShareOperationSchema",
  "COMPUTER_PAIRING_CHANNEL",
  "COMPUTER_AGENT_SHARE_OPERATION",
  "hostRequestOutcome",
  "OWN_TURN_METHOD",
  "OwnTurnParamsSchema",
  "OwnTurnOpenResultSchema",
  "OwnTurnEndResultSchema",
  "OWN_TURN_REFUSALS",
  "VOICE_MINT_METHOD",
  "VOICE_CLOSE_METHOD",
  "VOICE_MINT_CAPABILITY",
  "HostVoiceMintRequestSchema",
  "HostVoiceMintResultSchema",
  "HostVoiceCloseRequestSchema",
  "HostVoiceCloseResultSchema",
] as const

const HEAD = "e310451027ee74381add1cd4d958a267db4275db"
const repository = resolve(process.env.HIGHTEA_ROOT ?? "/hh/hightea")
const repositoryArg = "'" + repository.replaceAll("'", "'\"'\"'") + "'"
const CURE =
  `From a Hightea checkout containing ${HEAD}, provision the local store with ` +
  `git -C ${repositoryArg} fetch /path/to/hightea ${HEAD}. If the store is absent, first run ` +
  `git clone --no-checkout -- /path/to/hightea ${repositoryArg}. To use that checkout directly, run from hh-dev: ` +
  `@in -- env HIGHTEA_ROOT=/path/to/hightea bun vitest run --project vendor ` +
  `vendor/tribe/packages/daemon/src/lib/ahp-host/tribe-ahp-contract.hightea.test.ts. ` +
  `For a dependency failure, run bun install --frozen-lockfile --ignore-scripts in a checkout at ${HEAD}. ` +
  `If a required input is absent from that exact revision, update the pin together with the matching inputs.`

function checkoutHightea(): string {
  const temp = realpathSync(tmpdir())
  const directory = mkdtempSync(join(temp, "tribe-hightea-contract-"))
  const remove = () => safeRemoveSync(directory, { within: temp, allowMissing: true })
  try {
    execFileSync("git", ["clone", "--quiet", "--shared", "--no-checkout", "--", repository, directory])
    execFileSync("git", ["switch", "--quiet", "--detach", HEAD], { cwd: directory })
    const packages = ["@hi/ahp-ext", "@hicloud-cf/chat", "@hicloud-cf/team"]
    execFileSync(
      "bun",
      [
        "install",
        "--frozen-lockfile",
        "--prefer-offline",
        "--ignore-scripts",
        ...packages.map((name) => `--filter=${name}`),
      ],
      { cwd: directory },
    )
  } catch (error) {
    remove()
    throw new Error(`tribe-ahp contract: failed to prepare Hightea ${HEAD} from ${repository}; ${CURE}`, {
      cause: error,
    })
  }
  afterAll(remove)
  return directory
}

const HIGHTEA_ROOT = checkoutHightea()
const ENTRY = join(HIGHTEA_ROOT, "packages/hi-ahp-ext/src/index.ts")
/** Hightea keeps one recording per capability set Tribe has declared (host-frames*.json), so a new one can land first. */
const FIXTURES = join(HIGHTEA_ROOT, "packages/hicloud-cf-gw/tests/fixtures")

if (!existsSync(ENTRY)) throw new Error(`tribe-ahp contract: Hightea's @hi/ahp-ext entry ${ENTRY} is missing; ${CURE}`)
async function importHightea(path: string): Promise<unknown> {
  try {
    return await import(path)
  } catch (error) {
    throw new Error(`tribe-ahp contract: could not import ${path} at Hightea ${HEAD}; ${CURE}`, { cause: error })
  }
}

const loaded = (await importHightea(ENTRY)) as Record<string, unknown>
const missing = HIGHTEA_SYMBOLS.filter((name) => loaded[name] === undefined)
if (missing.length > 0) {
  throw new Error(
    `tribe-ahp contract: @hi/ahp-ext at Hightea ${HEAD} no longer exports ${missing.join(", ")} (${ENTRY}); ${CURE}`,
  )
}
type Hightea = {
  agentWakersBytes: (fields: typeof listing) => Uint8Array
  parseHostActionNotification: (input: unknown) => {
    channel: string
    action: { type: string; turnId?: string; part?: { error: { errorType: string } } }
  }
  HOST_ACTION_TYPES: readonly string[]
  hostCan: (
    host: { version?: string | null; capabilities?: readonly string[]; name?: string | null },
    feature: string,
  ) => boolean
  HOST_FEATURES: Readonly<Record<string, unknown>>
  HELLO_CAPABILITIES_MAX: number
  META_ROUTING_IDS_CAPABILITY: string
  WAKE_NOTIFICATION_CAPABILITY: string
  AGENT_WAKE_CAPABILITY: string
  AGENTS_CHANGED_CAPABILITY: string
  AgentsChangedNotificationSchema: { safeParse: (value: unknown) => { success: boolean } }
  AGENTS_LIST_METHOD: string
  AgentRecordRowSchema: { safeParse: (value: unknown) => { success: boolean } }
  RENAMED_HOST_METHODS: Readonly<Record<string, string>>
  readConfiguredAgents: (value: unknown) => { kind: string; reason?: string }
  WakeMetaSchema: { safeParse: (value: unknown) => { success: boolean } }
  WakeRemovalAnswerSchema: { safeParse: (value: unknown) => { success: boolean; data?: unknown } }
  COMPUTER_INSTALLATION_META: string
  ComputerInstallationChallengeSchema: { safeParse: (value: unknown) => { success: boolean } }
  ComputerInstallationProofSchema: { safeParse: (value: unknown) => { success: boolean } }
  computerInstallationProofBytes: (
    fields: { challenge: string; workspaceId: string; hostId: string },
    agents?: readonly { memberId: string; localAgentId: string }[],
    originWorkspaceId?: string,
  ) => Uint8Array<ArrayBuffer>
  ComputerAgentShareOperationSchema: { safeParse: (value: unknown) => { success: boolean } }
  COMPUTER_PAIRING_CHANNEL: string
  COMPUTER_AGENT_SHARE_OPERATION: string
  hostRequestOutcome: (frame: { result?: unknown; error?: unknown }) => { kind: string; message?: string }
  OWN_TURN_METHOD: string
  OwnTurnParamsSchema: { safeParse: (value: unknown) => { success: boolean } }
  OwnTurnOpenResultSchema: { safeParse: (value: unknown) => { success: boolean } }
  OwnTurnEndResultSchema: { safeParse: (value: unknown) => { success: boolean } }
  OWN_TURN_REFUSALS: readonly string[]
  VOICE_MINT_METHOD: string
  VOICE_CLOSE_METHOD: string
  VOICE_MINT_CAPABILITY: string
  HostVoiceMintRequestSchema: { safeParse: (value: unknown) => { success: boolean } }
  HostVoiceMintResultSchema: { safeParse: (value: unknown) => { success: boolean } }
  HostVoiceCloseRequestSchema: { safeParse: (value: unknown) => { success: boolean } }
  HostVoiceCloseResultSchema: { safeParse: (value: unknown) => { success: boolean } }
}
const hi = loaded as unknown as Hightea

type Recorded = {
  capabilities: string[]
  frames: Record<string, { id?: unknown; method: string; params: Record<string, any> }>
}

/** What the Tribe host declares, read from its own registrations (lanes 1 and 2), never a list kept here. */
function declaredCapabilities(): string[] {
  const quiet = { info: () => {}, error: () => {} }
  const roster: SeatRoster = {
    seats: () => [],
    byMember: () => undefined,
    bySeat: () => undefined,
    wakeOf: () => "unwakable",
    onChange: () => () => {},
  }
  const waker: SeatWaker = {
    wake: async () => "",
    redue: () => {},
    settle: () => {},
    wasRead: () => true,
    settleLeftover: () => 0,
  }
  const tables = createHostTables()
  registerLinkRows(tables)
  createSessionHost({ roster, waker, toolsResource: "https://hightea.example/mcp", log: quiet }).register(tables)
  registerAgentsList(tables, roster)
  return tables.capabilities().sort()
}
const TRIBE_CAPABILITIES = declaredCapabilities()

if (!existsSync(FIXTURES)) {
  throw new Error(`tribe-ahp contract: Hightea's gateway fixtures ${FIXTURES} are missing at Hightea ${HEAD}; ${CURE}`)
}
const recordings = readdirSync(FIXTURES)
  .filter((name) => /^host-frames.*\.json$/u.test(name))
  .sort()
  .map((name) => {
    const file = join(FIXTURES, name)
    try {
      const record = JSON.parse(readFileSync(file, "utf8")) as Recorded | null
      if (
        !Array.isArray(record?.capabilities) ||
        record.capabilities.some((capability) => typeof capability !== "string") ||
        !record.frames ||
        typeof record.frames !== "object" ||
        Array.isArray(record.frames)
      ) {
        throw new Error("expected a recording with string capabilities and a frame map")
      }
      return { file, record }
    } catch (error) {
      throw new Error(`tribe-ahp contract: could not read ${file} at Hightea ${HEAD}; ${CURE}`, { cause: error })
    }
  })
const sameSet = (left: readonly string[], right: readonly string[]) =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
const chosen = recordings.find((one) => sameSet(one.record.capabilities, TRIBE_CAPABILITIES))
if (chosen === undefined) {
  const held = recordings.map((one) => `${one.file} [${one.record.capabilities.join(", ")}]`).join("; ") || "none"
  throw new Error(
    `tribe-ahp contract: Hightea ${HEAD} holds no recording of the Gateway's frames made under Tribe's capabilities [${TRIBE_CAPABILITIES.join(", ")}] (it holds: ${held}); record one with hicloud-cf-gw tests/44360-host-frames.test.ts, or ${CURE}`,
  )
}
const FRAMES = chosen.file
/** The frames the real Gateway sent a host declaring Tribe's capabilities, one of each kind, recorded by Hightea's own test. */
const recorded = chosen.record
/**
 * Every kind of frame the Gateway sends Tribe's host on the session path. A kind the Gateway adds or drops fails here
 * by name, so lane 1 answers it (or refuses it by name) before a live host meets it.
 */
const SESSION_PATH_KINDS = [
  "authenticate",
  "authenticate (revoke)",
  "createSession",
  "dispatchAction chat/turnStarted",
  "initialize",
  "listSessions",
  "resourceRead",
  "subscribe",
  "x-hh/agents/list",
]
/**
 * What member-removal@1 adds (gateway.ts #requestWakeRemoval, #reconcileMemberRemovals): a removed member's queued wake
 * removed and running turn cancelled, both as requests, and on a reconnect the reads of its session and chat.
 */
const MEMBER_REMOVAL_KINDS = [
  "dispatchAction chat/pendingMessageRemoved (request)",
  "dispatchAction chat/turnCancelled (request)",
  "subscribe (member-removal chat)",
  "subscribe (member-removal session)",
]
const GATEWAY_FRAME_KINDS = [
  ...SESSION_PATH_KINDS,
  ...(TRIBE_CAPABILITIES.includes(MEMBER_REMOVAL) ? MEMBER_REMOVAL_KINDS : []),
]
const frame = (kind: string) => {
  const one = recorded.frames[kind]
  if (one === undefined) {
    throw new Error(`tribe-ahp contract: no recorded ${kind} frame in ${FRAMES} at Hightea ${HEAD}; ${CURE}`)
  }
  if (
    !one ||
    typeof one.method !== "string" ||
    !one.params ||
    typeof one.params !== "object" ||
    Array.isArray(one.params)
  ) {
    throw new Error(
      `tribe-ahp contract: expected a recorded ${kind} frame with method and params in ${FRAMES} at Hightea ${HEAD}; ${CURE}`,
    )
  }
  return one
}
/** Every assertion names the Hightea revision it read, so a red says which Gateway it disagrees with. */
const at = (what: string) => `${what} (Hightea ${HEAD})`

afterAll(() => {
  process.stderr.write(`tribe-ahp contract: pinned against Hightea ${HEAD} at ${HIGHTEA_ROOT}\n`)
})

const IDS = { chat: "ahp-session:/chat-1", turnId: "turn-1" }

describe("#44360: Tribe's AHP frames read as Hightea's Gateway reads them", () => {
  test("initialize declares the protocol and the capabilities the Gateway keys the session path on", () => {
    const capabilities = [hi.META_ROUTING_IDS_CAPABILITY, hi.WAKE_NOTIFICATION_CAPABILITY]
    const answer = initializeResult({ name: "tribe", version: "0.1.0", capabilities })
    expect(answer.protocolVersion, at("AHP version")).toBe(AHP_PROTOCOL_VERSION)
    expect(answer._meta.capabilities.length, at("capabilities the Gateway keeps")).toBeLessThanOrEqual(
      hi.HELLO_CAPABILITIES_MAX,
    )
    const facts = { version: answer.serverInfo.version, capabilities: answer._meta.capabilities }
    expect(hi.hostCan(facts, "metaRoutingIds"), at("meta-routing-ids@1 read")).toBe(true)
    expect(hi.hostCan(facts, "wakeNotification"), at("wake-notification@1 read")).toBe(true)
  })

  // hh #44360 (@cto/hightea 64a528f8): a host that is not Hightea's plugin passes the Gateway's member-removal check at
  // connect only by declaring it; without it the Gateway closes 4004 HOST_PLUGIN_TOO_OLD_FOR_MEMBER_REMOVAL.
  test("Tribe's own initialize declares member removal, which is what lets a non-plugin host connect", () => {
    const tables = createHostTables()
    registerLinkRows(tables)
    createSessionHost({
      roster: {
        seats: () => [],
        byMember: () => undefined,
        bySeat: () => undefined,
        wakeOf: () => "unwakable",
        onChange: () => () => {},
      },
      waker: { wake: async () => "", redue: () => {}, settle: () => {}, wasRead: () => true, settleLeftover: () => 0 },
      toolsResource: "https://hightea.example/api/mcp/hf-44360",
      log: { info: () => {}, error: () => {} },
    }).register(tables)
    const answer = initializeResult({ ...TRIBE_HOST_SERVER_INFO, capabilities: tables.capabilities() })
    const facts = {
      version: answer.serverInfo.version,
      capabilities: answer._meta.capabilities,
      name: answer.serverInfo.name,
    }
    expect(answer._meta.capabilities).toContain(MEMBER_REMOVAL)
    expect(hi.hostCan(facts, "memberRemoval"), at("member-removal@1 as the Gateway reads it")).toBe(true)
    const without = facts.capabilities.filter((one) => one !== MEMBER_REMOVAL)
    expect(
      hi.hostCan({ ...facts, capabilities: without }, "memberRemoval"),
      at("Tribe's version alone never passes"),
    ).toBe(false)
  })

  test("a seat's done is a chat/turnComplete the Gateway accepts, for the turn it names", () => {
    const frame = turnCompleteAction(IDS, 1200)
    const read = hi.parseHostActionNotification(frame)
    expect(hi.HOST_ACTION_TYPES, at("host action types")).toContain("chat/turnComplete")
    expect(read, at("turnComplete as read")).toMatchObject({
      channel: IDS.chat,
      action: { type: "chat/turnComplete", turnId: IDS.turnId },
    })
  })

  test("a seat's failure is a chat/error whose class the Gateway keeps", () => {
    const frame = turnErrorAction(IDS, 1200, "SEAT_UNREACHABLE", "the seat's pane is gone")
    const read = hi.parseHostActionNotification(frame)
    expect(read, at("chat/error as read")).toMatchObject({
      channel: IDS.chat,
      action: { type: "chat/error", turnId: IDS.turnId, part: { error: { errorType: "SEAT_UNREACHABLE" } } },
    })
  })

  test("a turn cancel is refused by name, never dropped", () => {
    const refusal = turnCancelledRefusal(IDS.turnId)
    expect(refusal).toBeInstanceOf(HostRefusal)
    expect(refusal.code).toBe("TURN_CANCEL_UNSUPPORTED")
    expect(refusal.message).toContain(IDS.turnId)
  })

  test("the recording is of Tribe's own capabilities, and holds every kind of frame Tribe answers, and no other", () => {
    expect([...recorded.capabilities].sort(), at("capabilities the frames were recorded under")).toEqual(
      TRIBE_CAPABILITIES,
    )
    expect(Object.keys(recorded.frames).sort(), at("kinds of frame the Gateway sends")).toEqual(
      [...GATEWAY_FRAME_KINDS].sort(),
    )
  })

  test("initialize offers the AHP version Tribe answers with, on the root channel", () => {
    const { params } = frame("initialize")
    expect(params.channel, at("initialize channel")).toBe("ahp-root://")
    expect(params.protocolVersions, at("initialize versions")).toContain(AHP_PROTOCOL_VERSION)
  })

  test("createSession and subscribe name the session channel and carry the routing ids Tribe keys a turn on", () => {
    for (const kind of ["createSession", "subscribe"]) {
      const { id, params } = frame(kind)
      expect(id, at(`${kind} is a request`)).toEqual(expect.any(String))
      expect(params.channel, at(`${kind} channel`)).toMatch(/^ahp-session:\//u)
      expect(params._meta, at(`${kind} routing ids`)).toMatchObject({
        deliveryId: expect.any(String),
        turnId: expect.any(String),
        agentMemberId: expect.any(String),
        threadRef: expect.any(String),
      })
    }
  })

  test("the wake is an id-less dispatchAction on the chat channel whose _meta Hightea's own WakeMetaSchema reads", () => {
    const wake = frame("dispatchAction chat/turnStarted")
    expect(wake.id, at("the wake is a notification")).toBeUndefined()
    expect(wake.params.channel, at("wake channel")).toMatch(/^ahp-chat:\//u)
    expect(wake.params.clientSeq, at("wake clientSeq")).toEqual(expect.any(Number))
    expect(wake.params.action, at("wake action")).toMatchObject({
      type: "chat/turnStarted",
      turnId: expect.any(String),
    })
    expect(hi.WakeMetaSchema.safeParse(wake.params.action._meta).success, at("wake _meta under WakeMetaSchema")).toBe(
      true,
    )
  })

  test("authenticate hands the token for one session's server, and the turn's end revokes it with an empty one", () => {
    const grant = frame("authenticate").params
    const revoke = frame("authenticate (revoke)").params
    expect(grant, at("authenticate")).toMatchObject({
      target: { kind: "mcpServer", session: expect.stringMatching(/^ahp-session:\//u) },
      token: "<token>",
      expiresIn: expect.any(Number),
    })
    expect(revoke.target, at("revoke names the same target shape")).toEqual(grant.target)
    expect(revoke.token, at("revoke token")).toBe("")
  })

  test("the agents read asks for wake, which Tribe answers only because it declares agent-wake@1", () => {
    const read = frame(hi.AGENTS_LIST_METHOD)
    expect(read.params.reads, at("agents read")).toEqual(["wake"])
    expect(TRIBE_CAPABILITIES).toContain(hi.AGENT_WAKE_CAPABILITY)
    expect(TRIBE_CAPABILITIES).toContain(hi.AGENTS_CHANGED_CAPABILITY)
  })

  test("agents-changed@1 notice matches Hightea's strict AgentsChangedNotificationSchema (#44895)", async () => {
    const { agentsChangedNotification } = await import("./agents-list.ts")
    const notice = agentsChangedNotification(0)
    expect(notice.method).toBe("action")
    expect(hi.AgentsChangedNotificationSchema.safeParse(notice.params).success, at("agents-changed notice")).toBe(true)
  })

  test("the agents read is Hightea's x-hh name, and the old x-ahpd name maps to it", () => {
    expect(hi.AGENTS_LIST_METHOD, at("agents read method")).toBe("x-hh/agents/list")
    expect(hi.RENAMED_HOST_METHODS["x-ahpd/agents/list"], at("old agents read name")).toBe(hi.AGENTS_LIST_METHOD)
  })
})

/**
 * @cto 64a22491 (3): the recorded Gateway frames, fed one by one through lane 1's real link (startHostLink over an
 * in-memory socket) and its real session host, in the order the Gateway sent them. Values the Gateway echoes from the
 * host (the chat its snapshot named, the tools server listSessions reported) and the placeholders are filled in; every
 * other field is the recorded one. Each answer and each action the host sends back is read with Hightea's own reader.
 */
const listing = {
  workspaceId: "ws_contract",
  agentMemberId: "m_agent",
  wakers: ["m_ana", "m_bo"],
  version: 2,
  issuedAt: "2026-12-14T00:00:00.000Z",
}
test("agent-wakers@1 signs the whole list in method, target, members, version and time order", () => {
  const expected = JSON.stringify({ v: 1, method: "x-hh/agentWakers/apply", ...listing })
  expect(Buffer.from(hi.agentWakersBytes(listing)), at("signed list bytes")).toEqual(Buffer.from(expected))
})

describe("#44360: the installation proof is what Hightea's Gateway attests", () => {
  // The Gateway's challenge as gateway.ts sends it on initialize: the connection id, its workspace and the host.
  const challenge = { challenge: "conn-7f3a", workspaceId: "ws_contract", hostId: "host_contract" }

  test("Tribe's signed bytes are Hightea's computerInstallationProofBytes, byte for byte", () => {
    expect(hi.ComputerInstallationChallengeSchema.safeParse(challenge).success, at("challenge shape")).toBe(true)
    expect(COMPUTER_INSTALLATION_META, at("the _meta key")).toBe(hi.COMPUTER_INSTALLATION_META)
    expect(Buffer.from(installationProofBytes(challenge)).toString("hex"), at("proof bytes")).toBe(
      Buffer.from(hi.computerInstallationProofBytes(challenge)).toString("hex"),
    )
  })

  test("the proof in Tribe's initialize answer parses as Hightea's proof and verifies over Hightea's own bytes", async () => {
    const { privateKey } = generateKeyPairSync("ed25519")
    const answer = initializeResult({
      name: "tribe",
      version: "0.1.0",
      capabilities: [],
      installation: installationProof(privateKey, challenge),
    })
    const proof = (answer._meta as Record<string, unknown>)[hi.COMPUTER_INSTALLATION_META] as {
      publicKey: string
      signature: string
    }
    expect(hi.ComputerInstallationProofSchema.safeParse(proof).success, at("proof shape")).toBe(true)
    // computer-approvals.ts attestInstallation → member-ask-token.ts verifyMemberAskSignature, as Hightea runs it.
    const key = await crypto.subtle.importKey(
      "raw",
      Buffer.from(proof.publicKey, "base64url"),
      { name: "Ed25519" },
      false,
      ["verify"],
    )
    const bytes = hi.computerInstallationProofBytes(challenge)
    expect(
      await crypto.subtle.verify({ name: "Ed25519" }, key, Buffer.from(proof.signature, "base64url"), bytes),
      at("signature over Hightea's bytes"),
    ).toBe(true)
  })
})

/**
 * #40107: Hightea's own alias function, ahpd-ext-hi plugin.ts `agentAliases`. It is module-private (no export to import),
 * so its body is read from the source and run with node:crypto's createHash and sign, as the plugin runs it. A body
 * this cannot read fails by name; it never falls back to a copy kept here.
 */
const PLUGIN = join(HIGHTEA_ROOT, "packages/ahpd-ext-hi/src/plugin.ts")
function highteaAgentAliases(): (
  key: { privateKey: unknown },
  members: Iterable<string>,
) => { memberId: string; localAgentId: string }[] {
  if (!existsSync(PLUGIN)) {
    throw new Error(`tribe-ahp contract: Hightea's host plugin ${PLUGIN} is missing at Hightea ${HEAD}; ${CURE}`)
  }
  const found =
    /\nfunction agentAliases\(key: HostSigningKey, members: Iterable<string>\)[^{\n]*\{\n([\s\S]*?)\n\}\n/u.exec(
      readFileSync(PLUGIN, "utf8"),
    )
  if (found === null) {
    throw new Error(
      `tribe-ahp contract: ${PLUGIN} at Hightea ${HEAD} no longer has \`function agentAliases(key: HostSigningKey, members: Iterable<string>)\`; ${CURE} Read how it derives a local agent id and update frames.ts localAgentId.`,
    )
  }
  return new Function("createHash", "sign", `return (key, members) => {\n${found[1]}\n}`)(createHash, sign) as never
}

describe("#40107: the installation proof's agent aliases and home team are what Hightea's Gateway attests", () => {
  const challenge = { challenge: "conn-7f3a", workspaceId: "ws_contract", hostId: "host_contract" }
  const members = ["mem_01M9KK80GMYPR1NM73N46WQ63P", "mem_seat_file_2"]

  test("each localAgentId is what Hightea's own host plugin derives for the same key and member", () => {
    const { privateKey } = generateKeyPairSync("ed25519")
    const theirs = highteaAgentAliases()({ privateKey }, members)
    expect(
      members.map((memberId) => ({ memberId, localAgentId: localAgentId(privateKey, memberId) })),
      at("aliases"),
    ).toEqual(theirs)
    for (const alias of theirs) expect(alias.localAgentId, at("43-char alias")).toHaveLength(43)
  })

  test("Tribe's signed bytes with aliases and origin are Hightea's computerInstallationProofBytes, byte for byte", () => {
    const { privateKey } = generateKeyPairSync("ed25519")
    const aliases = members.map((memberId) => ({ memberId, localAgentId: localAgentId(privateKey, memberId) }))
    for (const [what, agents, origin] of [
      ["aliases and origin", aliases, challenge.workspaceId],
      ["an empty alias list and origin", [], challenge.workspaceId],
      ["aliases alone", aliases, undefined],
    ] as const) {
      expect(Buffer.from(installationProofBytes(challenge, agents, origin)).toString("hex"), at(what)).toBe(
        Buffer.from(hi.computerInstallationProofBytes(challenge, agents, origin)).toString("hex"),
      )
    }
  })

  test("the proof with aliases and origin parses under Hightea's strict schema and verifies over Hightea's own bytes", async () => {
    const { privateKey } = generateKeyPairSync("ed25519")
    const answer = initializeResult({
      name: "tribe",
      version: "0.1.0",
      capabilities: [],
      installation: installationProof(privateKey, challenge, { members, originWorkspaceId: challenge.workspaceId }),
    })
    const proof = (answer._meta as Record<string, unknown>)[hi.COMPUTER_INSTALLATION_META] as {
      publicKey: string
      signature: string
      agentAliases: { memberId: string; localAgentId: string }[]
      originWorkspaceId: string
    }
    expect(hi.ComputerInstallationProofSchema.safeParse(proof).success, at("proof shape")).toBe(true)
    expect(proof.agentAliases, at("the aliases")).toEqual(highteaAgentAliases()({ privateKey }, members))
    expect(proof.originWorkspaceId, at("the home team")).toBe(challenge.workspaceId)
    // computer-approvals.ts attestInstallation: verifyMemberAskSignature over computerInstallationProofBytes(registration,
    // agentAliases, originWorkspaceId), the registration being the challenge as the Gateway holds it.
    const key = await crypto.subtle.importKey(
      "raw",
      Buffer.from(proof.publicKey, "base64url"),
      { name: "Ed25519" },
      false,
      ["verify"],
    )
    const bytes = hi.computerInstallationProofBytes(challenge, proof.agentAliases, proof.originWorkspaceId)
    expect(
      await crypto.subtle.verify({ name: "Ed25519" }, key, Buffer.from(proof.signature, "base64url"), bytes),
      at("signature over Hightea's bytes"),
    ).toBe(true)
  })
})

describe("#44360: the host's real handlers (lanes 1 and 2) answer every recorded Gateway frame", () => {
  const TOKEN = "tok-contract-AAAABBBBCCCCDDDD"
  const UUID = "7d1c2f8e-0000-4000-8000-000000000044"
  const TURN = "turn-contract-1"
  const SEAT = { seat: "@dev/4", memberId: "agent-seat", nativeAgentId: "@dev/4" }
  const DOOR = "https://hightea.example/api/mcp/hf-44360"

  class MemorySocket implements LinkSocket {
    readyState = 0
    readonly sent: Record<string, any>[] = []
    readonly #listeners = new Map<string, Array<(event?: any) => void>>()
    addEventListener(type: string, listener: (event?: any) => void): void {
      this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener])
    }
    send(data: string): void {
      this.sent.push(JSON.parse(data) as Record<string, any>)
    }
    close(): void {
      this.readyState = 3
    }
    emit(type: string, event?: unknown): void {
      for (const listener of this.#listeners.get(type) ?? []) listener(event)
    }
  }

  /** A recorded frame with its placeholders filled in, every request given its own id. */
  function filled(kind: string, chat: string): Record<string, any> {
    const raw = JSON.stringify(frame(kind))
      .replaceAll("<uuid>", UUID)
      .replaceAll("<turnId>", TURN)
      .replaceAll("<token>", TOKEN)
    const one = JSON.parse(raw) as Record<string, any>
    // A removal frame keeps its id's prefix: it is how the host tells a removal read from any other (option B).
    if (one.id !== undefined) {
      one.id = String(one.id).startsWith("member-removal:") ? `member-removal:contract:${kind}` : `contract:${kind}`
    }
    if (kind === "dispatchAction chat/turnStarted") one.params.channel = chat
    if (one.method === "authenticate") {
      // The Gateway aims the token at the server this host's listSessions reported (gateway.ts host.auth target).
      one.params.target.customizationId = TRIBE_TOOLS_CUSTOMIZATION_ID
      one.params.resource = DOOR
    }
    return one
  }

  test("each request is answered (resourceRead refused by name), the wake reaches the seat, and the turn's actions read as Hightea reads them", async () => {
    const socket = new MemorySocket()
    const tribe: Array<{ recipient: string; content: string }> = []
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    const installation = installationSigner(privateKey)
    const posts: Array<{ body: string; authorization: string | undefined }> = []
    const logs: string[] = []
    const roster: SeatRoster = {
      seats: () => [SEAT],
      byMember: (memberId) => (memberId === SEAT.memberId ? SEAT : undefined),
      bySeat: (seat) => (seat === SEAT.seat ? SEAT : undefined),
      wakeOf: (_seat, up) => (up ? "awake" : "unwakable"),
      onChange: () => () => {},
    }
    const timers = { set: () => 0, clear: () => {} }
    // lane 1 SeatWaker contract: the wake and its ball, as the bus would hold them; Tribe storage is lane 1 own test.
    const waker: SeatWaker = {
      wake: async (seat, ids) => (
        tribe.push({ recipient: seat.seat, content: JSON.stringify(ids) }),
        `ball-${ids.deliveryId}`
      ),
      redue: () => {},
      settle: () => {},
      wasRead: () => true,
      settleLeftover: () => 0,
    }
    const log = { info: (line: string) => void logs.push(line), error: (line: string) => void logs.push(line) }
    const sessions = createSessionHost({
      roster,
      waker,
      poster: createMcpReplyPoster({
        origin: "https://hightea.example",
        workspaceId: "hf-44360",
        installation: () => installation,
        fetch: async (_url, init) => {
          posts.push({ body: init.body, authorization: init.headers.authorization })
          return { ok: true, status: 200, text: async () => JSON.stringify({ result: { content: [] } }) }
        },
      }),
      toolsResource: DOOR,
      log,
      timers,
      now: () => 1_000,
    })
    const tables = createHostTables()
    registerLinkRows(tables)
    sessions.register(tables)
    registerAgentsList(tables, roster)
    // A capability a lane adds changes what the Gateway sends, so the recording must have been made under it.
    expect([...tables.capabilities()].sort(), at("Tribe declares what the frames were recorded under")).toEqual(
      [...recorded.capabilities].sort(),
    )
    const link = startHostLink({
      tables,
      origin: "https://hightea.example",
      workspaceId: "hf-44360",
      hostId: "h-contract",
      secret: "s-contract",
      serverInfo: TRIBE_HOST_SERVER_INFO,
      onLinkChange: (up) => sessions.linkChanged(up),
      log,
      timers,
      jitter: () => 0.5,
      dial: () => socket,
    })
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
    const answerTo = async (one: Record<string, any>) => {
      socket.emit("message", { data: JSON.stringify(one) })
      for (let tries = 0; tries < 50; tries += 1) {
        const answer = socket.sent.find((sent) => sent.id === one.id)
        if (answer !== undefined) return answer
        await settle()
      }
      throw new Error(`no answer to the recorded ${String(one.method)} frame`)
    }
    try {
      socket.readyState = 1
      socket.emit("open")
      let chat = ""
      const answered = new Map<string, Record<string, any>>()
      for (const kind of [
        "initialize",
        "listSessions",
        "resourceRead",
        hi.AGENTS_LIST_METHOD,
        "createSession",
        "subscribe",
        "authenticate",
      ]) {
        const answer = await answerTo(filled(kind, chat))
        answered.set(kind, answer)
        if (kind === "subscribe") chat = String(answer.result?.snapshot?.state?.defaultChat ?? "")
      }
      for (const [kind, answer] of answered) {
        if (kind === "resourceRead") continue
        expect(answer.error, at(`lane 1's answer to the recorded ${kind}`)).toBeUndefined()
      }
      expect(JSON.stringify(answered.get("resourceRead")?.error), at("resourceRead refused by name")).toContain(
        "hh-services://backup",
      )
      const init = answered.get("initialize")!.result
      expect(init.protocolVersion, at("initialize answer")).toBe(AHP_PROTOCOL_VERSION)
      const facts = { version: init.serverInfo.version, capabilities: init._meta.capabilities }
      expect(hi.hostCan(facts, "metaRoutingIds"), at("meta-routing-ids@1 as the Gateway reads it")).toBe(true)
      expect(hi.hostCan(facts, "wakeNotification"), at("wake-notification@1 as the Gateway reads it")).toBe(true)
      expect(hi.hostCan(facts, "wakeContext"), at("wake-context@1 as the Gateway reads it")).toBe(true)
      expect(hi.hostCan(facts, "agentWake"), at("agent-wake@1 as the Gateway reads it")).toBe(true)
      const agents = answered.get(hi.AGENTS_LIST_METHOD)!.result
      expect(
        hi.readConfiguredAgents(agents.configuredAgents),
        at("the agents answer under readConfiguredAgents"),
      ).toMatchObject({ kind: "ok" })
      expect(agents.configuredAgents.entries, at("the seat, awake, as the agents read asked")).toEqual([
        expect.objectContaining({ memberId: SEAT.memberId, wake: "awake" }),
      ])
      expect(chat, at("the chat channel the subscribe snapshot names")).toMatch(/^ahp-chat:\//u)

      socket.emit("message", { data: JSON.stringify(filled("dispatchAction chat/turnStarted", chat)) })
      // Running once the host echoes the start (its own chat/turnStarted), which follows the wake row being stored.
      const started = () =>
        socket.sent.some((sent) => sent.method === "action" && sent.params?.action?.type === "chat/turnStarted")
      for (let tries = 0; tries < 50 && !started(); tries += 1) await settle()
      expect(
        tribe.map((row) => row.recipient),
        "the wake reaches the seat the routing ids name",
      ).toEqual([SEAT.seat])

      const ended = await sessions.finishTurn({ caller: SEAT.seat, deliveryId: "d1", replyText: "answered" }, "done")
      expect(ended, "the seat's done ends the turn with its reply posted").toEqual({ ended: "complete", posted: true })
      expect(posts).toHaveLength(1)
      expect(posts[0]!.authorization).toBe(`Bearer ${TOKEN}`)
      const request = JSON.parse(posts[0]!.body) as {
        params: { arguments: { sig: { createdAt: string; signature: string } } }
      }
      const args = request.params.arguments
      expect(args).toMatchObject({
        roomId: "room-1",
        deliveryId: "d1",
        replyId: "d1",
        text: "answered",
        sig: { keyId: installation.keyId },
      })
      const signedPost = join(HIGHTEA_ROOT, "packages/hi-ahp-ext/src/signed-post.ts")
      if (!existsSync(signedPost)) throw new Error(at(`missing ${signedPost}; ${CURE}`))
      const fields = {
        workspaceId: "hf-44360",
        roomId: "room-1",
        rootMessageId: "msg-1",
        authorMemberId: SEAT.memberId,
        clientId: "d1",
        body: "answered",
        attachmentIds: [],
        createdAt: args.sig.createdAt,
      }
      const { signedPostBytes } = (await importHightea(signedPost)) as {
        signedPostBytes?: typeof signedAskBytes
      }
      if (typeof signedPostBytes !== "function") {
        throw new Error(at(`${signedPost} no longer exports signedPostBytes; ${CURE}`))
      }
      const ask = { ...fields, body: "Question · café?", attachmentIds: ["b", "a"] }
      expect(Buffer.from(signedAskBytes(ask)), at("signed ask bytes")).toEqual(Buffer.from(signedPostBytes(ask)))
      const signature = Buffer.from(args.sig.signature, "base64url")
      expect(verify(null, signedPostBytes(fields), publicKey, signature), at("the selected agent's signed reply")).toBe(
        true,
      )
      expect(verify(null, signedPostBytes({ ...fields, authorMemberId: "other" }), publicKey, signature)).toBe(false)
      const revoke = await answerTo(filled("authenticate (revoke)", chat))
      expect(revoke.error, at("lane 1's answer to the recorded revoke")).toBeUndefined()

      // Member removal (gateway.ts #requestWakeRemoval, no marker): the Gateway counts it done only on the answer its
      // WakeRemovalAnswerSchema reads as null. The recorded frames name another member's delivery, so they are aimed
      // at this run's turn: the chat, and the wake's routing ids. The action itself is the recorded one.
      const wakeMeta = filled("dispatchAction chat/turnStarted", chat).params.action._meta as Record<string, unknown>
      for (const kind of [
        "dispatchAction chat/pendingMessageRemoved (request)",
        "dispatchAction chat/turnCancelled (request)",
      ]) {
        const removal = filled(kind, chat)
        removal.params.channel = chat
        for (const key of ["workspaceId", "agentMemberId", "threadRef", "deliveryId", "turnId"]) {
          removal.params._meta[key] = wakeMeta[key]
        }
        const removed = await answerTo(removal)
        answered.set(kind, removed)
        expect(removed.error, at(`lane 1's answer to the recorded ${kind}`)).toBeUndefined()
        const read = hi.WakeRemovalAnswerSchema.safeParse(removed.result)
        expect(read.success && read.data === null, at(`${kind} answered null under WakeRemovalAnswerSchema`)).toBe(true)
      }

      // The reconnect after an offline removal (gateway.ts #reconcileMemberRemovals): the Gateway reads the removed
      // member's session, then the chat that snapshot names, and holds the host unready on any refusal or a snapshot
      // that is not of the channel it asked. Tribe forgot that session with the link, so the read is of one it never
      // held here: a fresh session id.
      const forgotten = filled("subscribe (member-removal session)", chat)
      forgotten.params.channel = `ahp-session:/${randomUUID()}`
      const sessionRead = await answerTo(forgotten)
      answered.set("subscribe (member-removal session)", sessionRead)
      expect(sessionRead.error, at("lane 1's answer to the recorded member-removal session read")).toBeUndefined()
      expect(sessionRead.result?.snapshot?.resource, at("the session snapshot is of the session asked")).toBe(
        forgotten.params.channel,
      )
      const removedChat = sessionRead.result?.snapshot?.state?.defaultChat
      expect(removedChat, at("the session snapshot names its chat")).toMatch(/^ahp-chat:\//u)
      const chatRead = filled("subscribe (member-removal chat)", chat)
      chatRead.params.channel = removedChat
      const chatAnswer = await answerTo(chatRead)
      answered.set("subscribe (member-removal chat)", chatAnswer)
      expect(chatAnswer.error, at("lane 1's answer to the recorded member-removal chat read")).toBeUndefined()
      expect(chatAnswer.result?.snapshot?.resource, at("the chat snapshot is of the chat asked")).toBe(removedChat)
      const chatState = chatAnswer.result?.snapshot?.state ?? {}
      expect(chatState.activeTurn ?? null, at("nothing runs on a forgotten session's chat")).toBeNull()
      expect(chatState.queuedMessages ?? [], at("nothing waits on a forgotten session's chat")).toEqual([])

      const actions = socket.sent.filter((sent) => sent.method === "action")
      expect(
        actions.map((one) => one.params.action.type),
        "the turn's actions",
      ).toContain("chat/turnComplete")
      for (const one of actions) {
        expect(hi.HOST_ACTION_TYPES, at(`${String(one.params.action.type)} is a host action Hightea reads`)).toContain(
          one.params.action.type,
        )
        expect(
          () => hi.parseHostActionNotification(one.params),
          at(`${String(one.params.action.type)} under Hightea's reader`),
        ).not.toThrow()
      }
      for (const value of [...socket.sent, ...tribe, ...logs]) {
        expect(JSON.stringify(value), "the token leaves only through the reply post").not.toContain(TOKEN)
      }
      expect(
        Object.keys(recorded.frames).filter(
          (kind) =>
            !answered.has(kind) && kind !== "dispatchAction chat/turnStarted" && kind !== "authenticate (revoke)",
        ),
      ).toEqual([])
    } finally {
      link.stop()
    }
  })
})

describe("#40107: the agent share reads as Hightea's Gateway sends and reads it", () => {
  test("the share operation Hightea's schema accepts is the one this host reads, under the same channel and name", () => {
    const frame = {
      channel: hi.COMPUTER_PAIRING_CHANNEL,
      operationId: hi.COMPUTER_AGENT_SHARE_OPERATION,
      input: { action: "bind", nativeAgentId: "@dev/7", memberId: "mem_7" },
    }
    expect(hi.ComputerAgentShareOperationSchema.safeParse(frame).success, at("the Gateway's share frame")).toBe(true)
    expect(agentShareInput(frame)).toEqual({ action: "bind", nativeAgentId: "@dev/7", memberId: "mem_7" })
  })

  test("each share refusal reads as the Gateway's refused outcome naming Hightea's code", () => {
    for (const code of ["LOCAL_AGENT_UNKNOWN", "AGENT_SHARE_CONFLICT", "AGENT_SHARE_NOT_LISTED"]) {
      const outcome = hi.hostRequestOutcome({ error: refusalError(new HostRefusal(code, "why")) })
      expect(outcome, at(`${code} as prepareComputerAgent reads it`)).toMatchObject({ kind: "refused", message: code })
    }
    expect(hi.hostRequestOutcome({ result: { status: "accepted" } })).toMatchObject({ kind: "answered" })
  })

  test("an initialize challenge's agentBindings that Hightea's schema accepts are read whole", () => {
    const agentBindings = [
      { memberId: "mem_7", nativeAgentId: "@dev/7" },
      { memberId: "mem_4", nativeAgentId: "@dev/4" },
    ]
    const challenge = { challenge: "c", workspaceId: "ws", hostId: "host", agentBindings }
    expect(hi.ComputerInstallationChallengeSchema.safeParse(challenge).success, at("the challenge")).toBe(true)
    expect(parseAgentBindings(agentBindings)).toEqual({ ok: true, bindings: agentBindings, localAliases: [] })
  })

  test("an unbound seat is a native row with no entry, and the answer still reads ok under Hightea's reader", () => {
    const answer = agentsListResult(
      [
        { seat: "@dev/7", nativeAgentId: "@dev/7", name: "Seven" },
        { seat: "@dev/4", nativeAgentId: "@dev/4", memberId: "mem_4" },
      ],
      { reads: [], wakeOf: () => "awake" },
    )
    expect(answer.rows).toEqual([
      { id: "@dev/4", name: "@dev/4", revision: 0, state: "ready", operations: [] },
      { id: "@dev/7", name: "Seven", revision: 0, state: "ready", operations: [] },
    ])
    // #45361: Hightea's host tab refuses the whole list (HOST_ANSWER_INVALID) when any row fails this schema.
    for (const row of answer.rows) {
      expect(hi.AgentRecordRowSchema.safeParse(row).success, at(row.id)).toBe(true)
    }
    expect(hi.readConfiguredAgents(answer.configuredAgents), at("configuredAgents")).toMatchObject({ kind: "ok" })
  })
})

/**
 * #40107 (@cto/hightea GO 2bca537c, re-ruled cac6bd02): the room read at wake. Tribe's thread_read is run through
 * Hightea's own room tools (hicloud-cf-chat mcp-room-tools.ts createChatMcpTools, imported by path), so its arguments
 * are parsed by Hightea's own schema and argument checks, and its answer is read back by Tribe's parser.
 *
 * The request carries no roomId and no messageId: under an agent token Hightea then reads the turn's own room and
 * thread (mcp-room-tools.ts:594-597, readThread: `stringArg(..., "roomId", false) ?? principal.turn.roomId` and the
 * same for `messageId`). The token's reach is the agent member's rooms, as the agent's own credential's
 * (workspace-mcp.ts canRead by memberId; accepted in cac6bd02), so these defaults are what keep the read on the turn.
 */
const ROOM_TOOLS = join(HIGHTEA_ROOT, "packages/hicloud-cf-chat/src/mcp-room-tools.ts")
if (!existsSync(ROOM_TOOLS)) {
  throw new Error(`tribe-ahp contract: Hightea's room tools ${ROOM_TOOLS} are missing; ${CURE}`)
}
const roomTools = (await importHightea(ROOM_TOOLS)) as {
  createChatMcpTools?: (ports: unknown) => ReadonlyArray<{
    name: string
    inputSchema: {
      properties: Record<string, { type?: string; minimum?: number; maximum?: number }>
      required: string[]
      additionalProperties: boolean
    }
    execute: (
      args: unknown,
      principal: unknown,
    ) => Promise<{ isError?: boolean; content: Array<{ text?: string }>; structuredContent?: unknown }>
  }>
}
if (roomTools.createChatMcpTools === undefined) {
  throw new Error(`tribe-ahp contract: ${ROOM_TOOLS} at Hightea ${HEAD} no longer exports createChatMcpTools; ${CURE}`)
}
const TURN_ROOM = "room_turn"
const TURN_ROOT = "msg_root"
const asked: Array<{ port: string; roomId?: string; rootMessageId?: string; limit?: number }> = []
const message = (id: string, author: string, body: string, rootMessageId: string | null) => ({
  id,
  roomId: TURN_ROOM,
  rootMessageId,
  authorMemberId: author,
  authorKind: "person",
  body,
  mentions: [],
  pageMentions: [],
  deliveryId: null,
  isTurnReply: false,
  changeSeq: 1,
  createdAt: `2026-12-11T22:0${id.slice(-1)}:00.000Z`,
  editedAt: null,
  deleted: false,
  attachments: [],
  automaticReason: null,
})
const ports = new Proxy(
  {
    canRead: async (_principal: unknown, roomId: string) => {
      asked.push({ port: "canRead", roomId })
      return { ok: true }
    },
    room: (roomId: string) => ({
      thread: async (input: { rootMessageId: string; limit?: number }) => {
        asked.push({
          port: "thread",
          roomId,
          rootMessageId: input.rootMessageId,
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        return {
          ok: true,
          value: {
            root: message("msg_1", "mem_ana", "@Scout can you check the deploy?", null),
            thread: { replyCount: 1 },
            replies: { items: [message("msg_2", "mem_bo", "seconded", TURN_ROOT)], older: null, more: false },
          },
        }
      },
    }),
    members: async (ids: readonly string[]) =>
      new Map(ids.map((id) => [id, { name: id === "mem_ana" ? "Ana" : "Bo", kind: "person", owner: null }])),
    seen: async () => {},
  } as Record<string, unknown>,
  {
    get(target, name) {
      if (typeof name === "string" && !(name in target)) {
        return () => {
          throw new Error(`thread_read asked the port ${name}, which this contract does not stub`)
        }
      }
      return target[name as string]
    },
  },
)
const threadRead = roomTools.createChatMcpTools(ports).find((tool) => tool.name === "thread_read")
if (threadRead === undefined) throw new Error(`tribe-ahp contract: Hightea ${HEAD} serves no thread_read tool; ${CURE}`)
const principal = {
  workspaceId: "ws",
  memberId: "mem_scout",
  kind: "agent",
  ownerMemberId: "mem_ana",
  deliveryId: "d1",
  turn: {
    deliveryId: "d1",
    memberId: "mem_scout",
    roomId: TURN_ROOM,
    messageId: TURN_ROOT,
    triggeringMessageIds: ["msg_1"],
  },
}

describe("#40107: the room read at wake is the thread_read Hightea answers for the turn", () => {
  test("the request is one tools/call thread_read whose arguments Hightea's schema takes, with no roomId or messageId", () => {
    const request = threadReadRequest()
    expect(request.method).toBe("tools/call")
    expect(request.params.name).toBe(threadRead.name)
    const args: Record<string, unknown> = request.params.arguments
    const schema = threadRead.inputSchema
    expect(schema.additionalProperties, at("thread_read's schema")).toBe(false)
    for (const required of schema.required) expect(args, at(`required ${required}`)).toHaveProperty(required)
    for (const [key, value] of Object.entries(args)) {
      const property = schema.properties[key]
      expect(property, at(`thread_read takes ${key}`)).toBeDefined()
      if (property?.type === "integer") {
        expect(Number.isInteger(value), at(key)).toBe(true)
        expect(value as number, at(key)).toBeGreaterThanOrEqual(property.minimum ?? -Infinity)
        expect(value as number, at(key)).toBeLessThanOrEqual(property.maximum ?? Infinity)
      }
    }
    // The pin: Hightea's defaults, not Tribe, name the room and thread (mcp-room-tools.ts:594-597).
    expect(Object.keys(args)).not.toContain("roomId")
    expect(Object.keys(args)).not.toContain("messageId")
    expect(Object.keys(THREAD_READ_ARGUMENTS)).toEqual(Object.keys(args))
    const source = readFileSync(ROOM_TOOLS, "utf8")
    expect(source, at("readThread's turn defaults")).toContain(
      'stringArg("thread_read", given, "roomId", false) ?? principal.turn.roomId',
    )
    expect(source, at("readThread's turn defaults")).toContain(
      'stringArg("thread_read", given, "messageId", false) ?? principal.turn.messageId',
    )
  })

  test("Hightea runs it for the turn's own room and thread, and Tribe reads the answer it gives", async () => {
    asked.length = 0
    const answer = await threadRead.execute(threadReadRequest().params.arguments, principal)
    expect(answer.isError, at(`thread_read refused: ${answer.content[0]?.text ?? ""}`)).not.toBe(true)
    expect(asked, at("the reads Hightea made")).toEqual([
      { port: "canRead", roomId: TURN_ROOM },
      { port: "thread", roomId: TURN_ROOM, rootMessageId: TURN_ROOT, limit: THREAD_READ_ARGUMENTS.limit },
      { port: "canRead", roomId: TURN_ROOM },
    ])
    expect(parseThreadRead({ jsonrpc: "2.0", id: 1, result: answer }), at("Tribe's read of the answer")).toEqual({
      ok: true,
      olderUnread: false,
      messages: [
        {
          id: "msg_1",
          authorMemberId: "mem_ana",
          replyTo: null,
          at: "2026-12-11T22:01:00.000Z",
          author: "Ana",
          text: "@Scout can you check the deploy?",
        },
        {
          id: "msg_2",
          authorMemberId: "mem_bo",
          replyTo: TURN_ROOT,
          at: "2026-12-11T22:02:00.000Z",
          author: "Bo",
          text: "seconded",
        },
      ],
    })
    // The text form alone (a door that drops structuredContent) reads the same.
    const { structuredContent: _dropped, ...textOnly } = answer
    expect(parseThreadRead({ jsonrpc: "2.0", id: 1, result: textOnly })).toMatchObject({ ok: true })
  })
})

/**
 * #44360: the initialize answer names the computer in `_meta.hostName` ({ name, machine }), which the Gateway records only
 * when both pass HostNameSchema (hicloud-cf-gw gateway.ts #recordHostName). The schema lives in @hicloud-cf/team
 * (host-join-types.ts), imported here by path.
 */
const HOST_JOIN_TYPES = join(HIGHTEA_ROOT, "packages/hicloud-cf-team/src/host-join-types.ts")
if (!existsSync(HOST_JOIN_TYPES)) {
  throw new Error(`tribe-ahp contract: Hightea's ${HOST_JOIN_TYPES} is missing; ${CURE}`)
}
const hostJoinTypes = (await importHightea(HOST_JOIN_TYPES)) as {
  HostNameSchema?: { safeParse: (value: unknown) => { success: boolean; data?: unknown } }
}
describe("#44360: the host's name reads as Hightea's Gateway records it", () => {
  test("initialize's _meta.hostName name and machine each pass Hightea's HostNameSchema, unchanged", () => {
    const schema = hostJoinTypes.HostNameSchema
    if (schema === undefined) throw new Error(at(`${HOST_JOIN_TYPES} no longer exports HostNameSchema; ${CURE}`))
    for (const machineName of ["hab1.example.lan", "m".repeat(100), " box\t7 "]) {
      const meta = initializeResult({
        name: "tribe-wire",
        version: "0",
        capabilities: [],
        ...(tribeHostName(machineName) === undefined ? {} : { hostName: tribeHostName(machineName)! }),
      })._meta as { hostName?: { name: string; machine: string } }
      expect(meta.hostName, at(machineName)).toBeDefined()
      for (const field of ["name", "machine"] as const) {
        const parsed = schema.safeParse(meta.hostName?.[field])
        expect(parsed.success, at(`${field} of ${machineName}`)).toBe(true)
        // The Gateway compares the parsed (trimmed) value with the row's name, so Tribe sends it already trimmed.
        expect(parsed.data, at(`${field} of ${machineName}`)).toBe(meta.hostName?.[field])
      }
    }
    expect(tribeHostName("hab1.example.lan")).toEqual({ name: "hab1 · Tribe", machine: "hab1" })
  })
})

describe("#44921: Tribe x-hh/ownTurn params and answer parsers match Hightea's schemas", () => {
  test("OWN_TURN_METHOD, open/end request params, and open/end result parsers agree with @hi/ahp-ext", async () => {
    expect(OWN_TURN_METHOD, at("OWN_TURN_METHOD")).toBe(hi.OWN_TURN_METHOD)
    expect(hi.OWN_TURN_REFUSALS, at("BUDGET_EXHAUSTED in OWN_TURN_REFUSALS")).toContain("BUDGET_EXHAUSTED")

    const sent: Array<{ method: string; params: unknown }> = []
    let idleFn: (() => void) | undefined
    const client = createOwnTurnClient({
      workspaceId: "ws_contract",
      log: { info: () => {}, error: () => {} },
      timers: {
        set: (fn) => {
          idleFn = fn
          return 1
        },
        clear: () => {
          idleFn = undefined
        },
      },
      requester: {
        async request(method, params) {
          sent.push({ method, params })
          expect(method, at("request method")).toBe(hi.OWN_TURN_METHOD)
          expect(hi.OwnTurnParamsSchema.safeParse(params).success, at(`params ${JSON.stringify(params)}`)).toBe(true)
          const p = params as { action: string }
          if (p.action === "open") {
            const answer = { deliveryId: "dlv_1", turnId: "turn_1", authenticateToken: "tok_contract_1" }
            expect(hi.OwnTurnOpenResultSchema.safeParse(answer).success, at("open result")).toBe(true)
            expect(parseOwnTurnOpenResult(answer)).toEqual(answer)
            return answer
          }
          const answer = { ended: true }
          expect(hi.OwnTurnEndResultSchema.safeParse(answer).success, at("end result")).toBe(true)
          expect(parseOwnTurnEndResult(answer)).toEqual(answer)
          return answer
        },
      },
    })

    const lease = await client.acquire("mem_1")
    lease.release()
    expect(idleFn).toBeDefined()
    idleFn!()
    await Promise.resolve()
    expect(sent.map((s) => (s.params as { action: string }).action)).toEqual(["open", "end"])
  })
})

describe("#44360: Tribe x-hh/voice/mint and x-hh/voice/close match Hightea's schemas and voiceMint feature gate", () => {
  test("voice method names, capabilities, hostCan(voiceMint), and mint/close replies agree with @hi/ahp-ext", async () => {
    expect(VOICE_MINT_METHOD, at("VOICE_MINT_METHOD")).toBe(hi.VOICE_MINT_METHOD)
    expect(VOICE_CLOSE_METHOD, at("VOICE_CLOSE_METHOD")).toBe(hi.VOICE_CLOSE_METHOD)
    expect(VOICE_MINT_CAPABILITY, at("VOICE_MINT_CAPABILITY")).toBe(hi.VOICE_MINT_CAPABILITY)

    const withVoice = {
      ...TRIBE_HOST_SERVER_INFO,
      capabilities: [VOICE_MINT_CAPABILITY],
    }
    expect(hi.hostCan(withVoice, "voiceMint"), at("tribe-wire declaring voice-mint@1 passes hostCan(voiceMint)")).toBe(
      true,
    )
    expect(
      hi.hostCan({ ...TRIBE_HOST_SERVER_INFO, capabilities: [] }, "voiceMint"),
      at("tribe-wire without voice-mint@1 fails hostCan(voiceMint)"),
    ).toBe(false)

    const tables = createHostTables()
    const roster: Pick<SeatRoster, "byMember"> = {
      byMember: (memberId) =>
        memberId === "mem_agent_1" ? { seat: "@cpo/hightea", memberId, nativeAgentId: "local-1" } : undefined,
    }
    const voice = registerVoiceMint(tables, {
      workspaceId: "ws_contract",
      roster,
      envFile: "/nonexistent-tribe-voice-contract.env",
      log: { info: () => {}, error: () => {} },
    })
    try {
      const mintReq = {
        workspaceId: "ws_contract",
        roomId: "room_1",
        callerMemberId: "mem_caller_1",
        sessionKey: "voice_contract_1",
        provider: "openai",
        model: "gpt-realtime",
        voice: "marin",
        instructions: "",
        tools: [],
        offer: { sdp: "v=0\r\n" },
      }
      expect(hi.HostVoiceMintRequestSchema.safeParse(mintReq).success, at("mint request shape")).toBe(true)
      const context = {
        notify: () => {},
        linkUp: () => true,
        meta: { agentMemberId: "mem_agent_1" },
        requestId: "host-request:1",
      }
      const mint = tables.handler(VOICE_MINT_METHOD)!
      const mintReply = await mint(mintReq, context)
      expect(hi.HostVoiceMintResultSchema.safeParse(mintReply).success, at("mint refusal result shape")).toBe(true)

      const retired = { ...mintReq, delegation: "client" }
      expect(hi.HostVoiceMintRequestSchema.safeParse(retired).success, at("retired delegation field")).toBe(false)
      expect(await mint(retired, context)).toMatchObject({
        kind: "refused",
        reason: "Voice mint contains an unrecognized field.",
      })

      const closeReq = {
        workspaceId: "ws_contract",
        roomId: "room_1",
        callerMemberId: "mem_caller_1",
        sessionKey: "voice_contract_1",
      }
      expect(hi.HostVoiceCloseRequestSchema.safeParse(closeReq).success, at("close request shape")).toBe(true)
      const closeReply = await tables.handler(VOICE_CLOSE_METHOD)!(closeReq, {
        notify: () => {},
        linkUp: () => true,
        meta: { agentMemberId: "mem_agent_1" },
        requestId: "host-request:2",
      })
      expect(hi.HostVoiceCloseResultSchema.safeParse(closeReply).success, at("close result shape")).toBe(true)
    } finally {
      voice.close()
    }
  })
})
