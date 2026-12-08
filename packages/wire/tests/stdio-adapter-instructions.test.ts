// Guards the turn-start inbox instruction against context-flood regressions.
//
// km @km/tribe/19442-turn-start-fetch-context-flood: the MCP server instructions
// told every chief/member/pull session to call `tribe.fetch({ limit: 50 })` on
// EVERY user turn. New messages already arrive inline as <channel> envelopes, so
// the 50-event window re-pulled already-seen ambient traffic each turn and burned
// long-running agent context. The fix routes all role variants through one shared
// `turnStartInboxCheck` constant and caps the turn-start drain at 10. Delivery
// capability variants live in one helper so channel/host-stream/pull wording can
// differ without reintroducing role-level drift.
//
// This is a grep-guard over lib/mcp-surface.ts, the one home of the initialize
// instructions since #42077 (the adapter and the degraded plugin supervisor both
// serve them), plus a check of the projected text for every role variant.
// @source-grep the turn-start-instruction contract — every role's turn-start
// inbox guidance routes through one shared `turnStartInboxCheck` constant capped
// at 10 events — is read from `lib/mcp-surface.ts` text.
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { tribeLaunchDelivery, tribeMcpInstructions } from "../src/lib/mcp-surface.ts"

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src/lib/mcp-surface.ts")
const src = readFileSync(SRC, "utf8")

describe("turn-start inbox instruction (km 19442 context-flood guard)", () => {
  it("defines the turn-start guidance through one shared delivery helper", () => {
    expect((src.match(/const turnStartInboxCheck\b/g) ?? []).length).toBe(1)
    expect((src.match(/function turnStartInboxCheckForDelivery\b/g) ?? []).length).toBe(1)
    // one literal per delivery mode: channel, host-stream, and pull
    expect((src.match(/Turn-start inbox check:/g) ?? []).length).toBe(3)
  })

  it("shares that one block across all three role variants (chief/member/pull)", () => {
    // Chief and member share the channel template; pull has its own: two interpolations, three variants.
    expect((src.match(/\$\{turnStartInboxCheck\}/g) ?? []).length).toBe(2)
    const variants = [
      { delivery: "push", role: "chief" },
      { delivery: "push", role: undefined },
      { delivery: "pull", role: undefined },
    ] as const
    for (const variant of variants) {
      const text = tribeMcpInstructions(tribeLaunchDelivery({ TRIBE_DELIVERY: variant.delivery }), variant.role)
      expect((text.match(/Turn-start inbox check:/g) ?? []).length, `${variant.delivery} ${variant.role}`).toBe(1)
      expect(text).toContain("tribe.fetch({ limit: 10 })")
    }
  })

  it("makes the attention projection the shared turn-start view", () => {
    expect((src.match(/const attentionProjectionInstruction\b/g) ?? []).length).toBe(1)
    expect(src).toContain("attention.actionable_unread")
    expect(src).toContain("attention.pending_balls")
    // One `shared` block carries the projection into every delivery variant (29143 E1b folded the three
    // per-variant copies into it); each variant interpolates the block exactly once.
    expect((src.match(/\$\{attentionProjectionInstruction\}/g) ?? []).length).toBe(1)
    expect((src.match(/\$\{shared\}/g) ?? []).length).toBe(3)
  })

  it("no longer tells sessions to replay a 50-event window every turn", () => {
    expect(src).not.toContain("At the start of each user turn, call tribe.fetch({ limit: 50 })")
    expect(src).not.toMatch(/tribe\.fetch\(\{ limit: 50 \}\)/)
  })

  it("caps every turn-start fetch instruction at <= 10", () => {
    // Instruction-form fetches only: `tribe.fetch({ ... limit: N ... })`.
    // The delivery-path drain `daemon?.call("tribe.fetch", { limit: 500 })` uses a
    // different call syntax and is intentionally NOT model guidance — it must not
    // match this pattern (regression canary: if it ever did, 500 would fail here).
    const limits = [...src.matchAll(/tribe\.fetch\(\{[^}]*limit:\s*(\d+)[^}]*\}\)/g)].map((m) => Number(m[1]))
    expect(limits.length).toBeGreaterThan(0)
    expect(Math.max(...limits)).toBeLessThanOrEqual(10)
  })

  it("preserves direct-message discoverability + snapshot-filter freshness", () => {
    // The `with:` / `from:` snapshot filters stay documented so peers remain
    // discoverable, and the "newest matching" intent is spelled out.
    expect(src).toMatch(/with: <your session name>/)
    expect(src).toMatch(/from: <peer>/)
    expect(src).toMatch(/newest matching/)
  })

  it("no longer tells sessions to broadcast every start, finish, claim or sub-agent (29143 E1b)", () => {
    // The instructions are re-read by every session on every turn; the old coordination protocol asked for a
    // broadcast on every task start/finish, bead claim and sub-agent, which is progress traffic, not a transition.
    for (const marker of [
      'message="starting:',
      'message="done:',
      'message="claimed:',
      'message="spawned:',
      "ci-fix:",
    ]) {
      expect(src, marker).not.toContain(marker)
    }
    expect((src.match(/const messagingInstruction\b/g) ?? []).length).toBe(1)
    expect((src.match(/\$\{messagingInstruction\}/g) ?? []).length).toBe(2)
    expect(src).toContain("notify and status carry no instruction")
  })

  it("points idle-wait policy at delivery capability metadata instead of hardcoded fetch loops", () => {
    expect(src).toContain("TRIBE_PULL_TRANSPORT")
    // Both the delivery and turn-start wording come from the capability the
    // session has at initialize: pull until tribe.join for an unjoined push session.
    expect(src).toContain("const capability = launch.unjoined")
    expect(src).toContain("deliveryCapabilityInstruction(capability)")
    expect(src).toContain("const turnStartInboxCheck = turnStartInboxCheckForDelivery(capability)")
    expect(src).not.toContain("native Codex should use CLI")
    expect(src).not.toContain("Silver UI/Silvercode")
  })
})
