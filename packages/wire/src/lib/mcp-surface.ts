/**
 * What the tribe MCP server says about itself at `initialize` and `tools/list`: server info, capabilities,
 * instructions and the unjoined delivery capability, as one projection of the launch environment (#42077).
 *
 * Two processes serve this surface, and neither may keep its own copy (@cto 1074102d condition 1): the stdio
 * adapter, and the plugin supervisor while the daemon has published no landing root (it answers the host itself
 * then, and must never run adapter code from its own tree — 27531). So this module is data plus pure
 * projections of the launch env: no I/O, no state, no behaviour.
 */
import { createHash } from "node:crypto"
import { deliveryCapabilityInstruction, resolveDeliveryCapability, type TribeDeliveryCapability } from "./delivery.ts"
import type { TribeMcpTool } from "../command-descriptors.ts"
import { TRIBE_PROVIDER_ENV } from "./session-identity-env.ts"
import { toolListForDeliveryCapability } from "./tools-list.ts"

export const TRIBE_MCP_SERVER_INFO = { name: "tribe", version: "0.14.1" } as const

/** The delivery facts the launch environment fixes for the life of an adapter. */
export interface TribeLaunchDelivery {
  readonly delivery: "push" | "pull"
  /** Push delivery rides Claude Code's channel capability. */
  readonly channelEnabled: boolean
  /**
   * The channel is rendered, so a pushed message's text reaches the agent. Only a terminal Claude client renders it: a
   * hosted agent is reached by TRIBE_HOSTED_WAKE_ARGV alone, which names a row and carries no text, and not every
   * hosted launch hands its adapter that variable, so the provider label decides too. No label means it shows nothing.
   */
  readonly showsText: boolean
  readonly pullTransport: string | undefined
  readonly requireExplicitJoin: boolean
  /** The configured capability, before any join. */
  readonly configured: TribeDeliveryCapability
  /**
   * What a session that has not joined actually gets: the daemon holds it as pull, so that is what its model is
   * told.
   */
  readonly unjoined: TribeDeliveryCapability
}

export function tribeLaunchDelivery(env: Readonly<Record<string, string | undefined>>): TribeLaunchDelivery {
  // Codex and other pull hosts set TRIBE_DELIVERY=pull: tribe messages are read with tribe.fetch instead of fanned
  // out down a Claude-specific notification channel.
  const delivery = env.TRIBE_DELIVERY === "pull" ? "pull" : "push"
  const channelEnabled = delivery === "push"
  const pullTransport = env.TRIBE_PULL_TRANSPORT ?? env.TRIBE_WAIT_TRANSPORT
  const configured = resolveDeliveryCapability({ delivery, channel: channelEnabled, pullTransport })
  return {
    delivery,
    channelEnabled,
    showsText: channelEnabled && env[TRIBE_PROVIDER_ENV] === "claude" && env.TRIBE_HOSTED_WAKE_ARGV === undefined,
    pullTransport,
    requireExplicitJoin: env.TRIBE_REQUIRE_JOIN !== "0",
    configured,
    unjoined: channelEnabled
      ? resolveDeliveryCapability({ delivery: "pull", channel: false, pullTransport })
      : configured,
  }
}

/** The `initialize` capabilities. `experimental["claude/channel"]` makes this server a Claude Code channel source. */
export function tribeMcpCapabilities(launch: TribeLaunchDelivery): {
  readonly experimental?: { readonly "claude/channel": Record<string, never> }
  readonly tools: { readonly listChanged: true }
} {
  // listChanged: a session the supervisor answered while degraded is told to re-list when the landing catalog
  // differs (#42077).
  return { ...(launch.channelEnabled ? { experimental: { "claude/channel": {} } } : {}), tools: { listChanged: true } }
}

// The initialize instructions are re-read by the model on every turn, so they carry only what a session needs
// before its first tool call: how to join, how delivery works, and the turn-start inbox check. Everything else
// (ball rules, receipt semantics, transport vocabulary) lives in the plugin skill's tool reference, read on
// demand. They are fixed at initialize and remain conservative: the startup banner and tools/list report the
// acknowledged delivery afterwards.
const joinInstruction = `Call tribe.join with your launch name and no role: the daemon registers every session as a plain member, and chief is a hat the coordination layer assigns, never a daemon role.`
const channelEnvelopeIntro =
  'After the startup banner confirms acknowledged transportDelivery=push, tribe messages arrive inline as <channel source="tribe" from="..." type="..." message_id="..."> envelopes. A request, query or assign arrives as the read directive "read your tribe inbox now: <message id>" and carries NO body: its text, and whether it is still owed, come from your own read (tribe.fetch or tribe.inbox), never from the envelope. Verdict, response, notify and status rows keep their body inline.'
const attentionProjectionInstruction =
  "- A default fetch returns `attention.actionable_unread` (request/query/verdict/assign, direct responses, and a direct status/notify whose ref names an open ball you are party to) and up to 10 `attention.pending_balls` ahead of ambient events; `tribe.pending` returns the full pile. A row with `replay: true` was already shown: not new, never re-acknowledge it."

// Shared turn-start inbox guidance for every role variant. Kept deliberately
// SMALL: the turn-start call is a small catch-up drain, NOT a full replay. The
// old `limit: 50` window re-pulled already-seen ambient traffic on every turn
// and flooded long-running agent context. See km @km/tribe/19442.
function turnStartInboxCheckForDelivery(capability: TribeDeliveryCapability): string {
  const shared = `${attentionProjectionInstruction}
- Catch up with a SMALL drain, tribe.fetch({ limit: 10 }); never replay a large window every turn.
- For one peer's latest, tribe.fetch({ with: <your session name>, limit: 10 }) or tribe.fetch({ from: <peer>, limit: 10 }) returns the newest matching rows.
- Act only on actionable rows; ignore ambient joins, commits and notification-only events unless asked.`
  if (capability.idleStrategy === "channel") {
    return `Turn-start inbox check:
- New messages arrive inline as <channel> envelopes; read those first, no fetch is needed to receive them.
${shared}`
  }
  if (capability.idleStrategy === "host-stream") {
    return `Turn-start inbox check:
- Host-provided Tribe stream events may already be visible; handle actionable streamed rows first.
${shared}`
  }
  return `Turn-start inbox check:
- This session is pull-delivery: use the advertised inbox-wait cadence for idle waits, then a small catch-up drain.
${shared}`
}

const messagingInstruction = `Messaging:
- A message that needs an answer is a request, query or assign; notify and status carry no instruction. Settle a ball with reply: its request id.
- Send only what changes what someone else should know; progress belongs in the work's own record, never in a broadcast.
- Sub-agents share your tribe connection; they are not separate members.
- Keep messages short and plain text; markdown renders as escaped text.`

const userFacingOutputInstruction = `User-facing output: silent by default; never narrate "noted", "acknowledged" or "still waiting" for channel messages or reminder loops. When every <channel> tag in a turn carries the type prefix notification-only:do-not-acknowledge-or-respond-to:, the reply is zero characters: no tool calls, no text, no filler.`

/**
 * The `initialize` instructions. The role must be known synchronously: the daemon has not answered yet, so the
 * launch-time hint (`--role chief`) decides; members are the common case.
 */
export function tribeMcpInstructions(launch: TribeLaunchDelivery, role: string | undefined): string {
  const capability = launch.unjoined
  const turnStartInboxCheck = turnStartInboxCheckForDelivery(capability)
  const deliveryInstruction = `${deliveryCapabilityInstruction(capability)} Read your turn-start inbox until the startup banner confirms your acknowledged transportDelivery${launch.requireExplicitJoin ? "; push stays unavailable until tribe.join is acknowledged" : ""}. An unacknowledged banner names the cause.`
  if (!launch.channelEnabled) {
    return `Tribe coordination is available through MCP tools.

${turnStartInboxCheck}

${deliveryInstruction}

${messagingInstruction}`
  }
  const identity =
    role === "chief"
      ? "You are the chief of a tribe: the coordinator of the sessions working on this project. Assign work and answer queries with tribe.send; broadcast only what every session must know."
      : "You are a tribe member: a worker session coordinated by the chief."
  return `${channelEnvelopeIntro}

${identity}

${joinInstruction}

${deliveryInstruction}

${turnStartInboxCheck}

${messagingInstruction}

${userFacingOutputInstruction}`
}

/** The tool list an unjoined session is offered: what the supervisor serves while degraded, and what it hands over. */
export function tribeUnjoinedToolList(launch: TribeLaunchDelivery): TribeMcpTool[] {
  return toolListForDeliveryCapability(launch.unjoined)
}

/**
 * The digest of the part of a tool list a host caches: names, descriptions and input schemas. `_meta` carries the
 * session's live delivery capability and changes at join, so it is not part of the catalog. Two lists with the same
 * digest need no tools/list_changed (@cto 1074102d condition 4).
 */
export function tribeToolCatalogDigest(tools: readonly TribeMcpTool[]): string {
  const key = JSON.stringify(
    tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
  )
  return createHash("sha256").update(key).digest("hex").slice(0, 32)
}
