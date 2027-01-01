import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"
import { logEvent } from "./messaging.ts"
import { nearestLiveName, parseDeliveryFallbackPolicy } from "./delivery-resolution.ts"
import { registerSession } from "./session.ts"
import { DEFAULT_MAX_SILENCE_SEC } from "./session-transport-state.ts"
import tribeHabModule from "../../../../hab.projects.ts"

const PROJECT_ID = "delivery-resolution"

function makeContext(db: Database, stmts: TribeStatements, name: string, sessionId: string): TribeContext {
  return createTribeContext({
    db,
    stmts,
    sessionId,
    sessionRole: "member",
    initialName: name,
    domains: [],
    claudeSessionId: null,
    claudeSessionName: null,
  })
}

function resultJson(result: ReturnType<typeof handleToolCall>): Record<string, unknown> {
  if (result instanceof Promise) throw new Error("delivery-resolution test expected a synchronous tool result")
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>
}

describe("generic direct-message delivery resolution", () => {
  it("names the live seat a mistyped recipient most likely meant, and nothing when none is close (25807 row 1)", () => {
    const live = ["@chief", "@cto", "@dev/1", "@dev/review-adhoc5"]
    expect(nearestLiveName("review-adhoc5", live)).toBe("@dev/review-adhoc5")
    expect(nearestLiveName("@review-adhoc5", live)).toBe("@dev/review-adhoc5")
    expect(nearestLiveName("@dev/revew-adhoc5", live)).toBe("@dev/review-adhoc5")
    expect(nearestLiveName("@chef", live)).toBeUndefined()
    expect(nearestLiveName("@cpo", live)).toBeUndefined()
    expect(nearestLiveName("@cto/hightea", ["@cpo/hightea"])).toBeUndefined()
    expect(nearestLiveName("@dev/14", live)).toBeUndefined()
    expect(nearestLiveName("@hightea", ["@cpo/hightea", "@cto/hightea"])).toBeUndefined()
    expect(nearestLiveName("@ci", live)).toBeUndefined()
    expect(nearestLiveName("@never-seen", live)).toBeUndefined()
  })

  it("validates one declared-order prefix fallback table and never infers hierarchy", () => {
    const resolve = parseDeliveryFallbackPolicy(
      JSON.stringify([
        { prefix: "@worker/special/", to: "@special-manager" },
        { prefix: "@worker/", to: "@manager" },
      ]),
    )?.resolveDelivery
    expect(resolve?.({ recipient: "@worker/special/1", answerableNames: new Set() })).toMatchObject({
      status: "accepted",
      state: "bounced",
      to: "@special-manager",
    })
    expect(resolve?.({ recipient: "@other/1", answerableNames: new Set() })).toEqual({
      status: "accepted",
      state: "offline",
    })
    expect(resolve?.({ recipient: "@worker/1", answerableNames: new Set(["@worker/1"]) })).toEqual({
      status: "accepted",
      state: "online",
    })
  })

  it("supports and trims an exact-name fallback without matching descendants", () => {
    const resolve = parseDeliveryFallbackPolicy(
      JSON.stringify([{ name: " @yrd ", to: " @chief ", action: "bounce" }]),
    )?.resolveDelivery
    expect(resolve?.({ recipient: "@yrd", answerableNames: new Set(["@chief"]) })).toMatchObject({
      status: "accepted",
      state: "bounced",
      to: "@chief",
    })
    expect(resolve?.({ recipient: "@yrd/next", answerableNames: new Set(["@chief"]) })).toEqual({
      status: "accepted",
      state: "offline",
    })
  })

  it("routes the intentionally unstaffed CI coordinator role to its declared holder", () => {
    const raw = tribeHabModule.wire.env.TRIBE_DELIVERY_FALLBACKS
    const resolve = parseDeliveryFallbackPolicy(raw)?.resolveDelivery
    expect(resolve?.({ recipient: "@ci", answerableNames: new Set(["@chief"]) })).toMatchObject({
      status: "accepted",
      state: "bounced",
      to: "@chief",
    })
  })

  // 32959 and 48537 seat renames: old and new names are both live through the overlap, so each old name's row is a
  // bounce, never a refuse, and it fires only when the old name has no connected, PID-live transport.
  it.each([
    ["@cpo/terminal", "@cpo/term"],
    ["@cpo/plat", "@cpo/infra"],
  ])(
    "keeps mail on live renamed seat %s and bounces to %s only when it has no live transport",
    (old, successor) => {
      const policy = parseDeliveryFallbackPolicy(tribeHabModule.wire.env.TRIBE_DELIVERY_FALLBACKS)
      expect(policy?.resolveDelivery({ recipient: old, answerableNames: new Set([old, successor]) })).toEqual({
        status: "accepted",
        state: "online",
      })
      expect(policy?.resolveDelivery({ recipient: old, answerableNames: new Set([successor]) })).toEqual({
        status: "accepted",
        state: "bounced",
        to: successor,
        reason: `no answer-capable transport observed for ${old}; matched exact name ${old}`,
      })
      expect(policy?.retiredNames.has(old)).toBe(false)
    },
  )

  // @yrd retired 2026-08-31; the declaration moved from a bounce row to a
  // refuse row alongside @fleet (@ag/tribe/tribe-membership-projection-
  // counts-permanent-history-as-degraded), so it belongs with the other
  // terminal identity below, not with @ci's live bounce.
  it("refuses the retired Yrd identity even when a stale transport is answer-capable", () => {
    const raw = tribeHabModule.wire.env.TRIBE_DELIVERY_FALLBACKS
    const resolve = parseDeliveryFallbackPolicy(raw)?.resolveDelivery
    expect(resolve?.({ recipient: "@yrd", answerableNames: new Set(["@yrd", "@chief"]) })).toEqual({
      status: "refused",
      reason: '"@yrd" is retired; send to successor "@chief"',
    })
    // @fable/0 and @fable/1: ruled retired 2026-08-10 (operator), their launch
    // rows are the two live legacy rows no departure fact can ever finish.
    for (const retired of ["@fable/0", "@fable/1"]) {
      expect(resolve?.({ recipient: retired, answerableNames: new Set([retired, "@chief"]) })).toEqual({
        status: "refused",
        reason: `"${retired}" is retired; send to successor "@chief"`,
      })
    }
  })

  it("refuses the retired Fleet identity even when a stale transport is answer-capable", () => {
    const raw = tribeHabModule.wire.env.TRIBE_DELIVERY_FALLBACKS
    const resolve = parseDeliveryFallbackPolicy(raw)?.resolveDelivery
    expect(resolve?.({ recipient: "@fleet", answerableNames: new Set(["@fleet", "@chief"]) })).toEqual({
      status: "refused",
      reason: '"@fleet" is retired; send to successor "@chief"',
    })
  })

  it("projects only exact refused identities as retired", () => {
    const policy = parseDeliveryFallbackPolicy(
      JSON.stringify([
        { name: " @fleet ", to: " @chief ", action: "refuse" },
        { name: "@yrd", to: "@chief", action: "bounce" },
        { prefix: "@dev/", to: "@dev" },
      ]),
    )

    expect([...policy!.retiredNames]).toEqual(["@fleet"])
    expect(policy!.resolveDelivery({ recipient: "@fleet", answerableNames: new Set(["@fleet"]) })).toEqual({
      status: "refused",
      reason: '"@fleet" is retired; send to successor "@chief"',
    })
    expect(policy!.resolveDelivery({ recipient: "@yrd", answerableNames: new Set() })).toMatchObject({
      status: "accepted",
      state: "bounced",
      to: "@chief",
    })
  })

  it("does not retire an exact refusal shadowed by an earlier matching prefix", () => {
    const policy = parseDeliveryFallbackPolicy(
      JSON.stringify([
        { prefix: "@", to: "@chief" },
        { name: "@fleet", to: "@chief", action: "refuse" },
      ]),
    )

    expect([...policy!.retiredNames]).toEqual([])
    expect(policy!.resolveDelivery({ recipient: "@fleet", answerableNames: new Set() })).toMatchObject({
      status: "accepted",
      state: "bounced",
      to: "@chief",
    })
  })

  it.each([
    ["not-json", /must be JSON/],
    [JSON.stringify({ prefix: "@worker/", to: "@manager" }), /JSON array/],
    [JSON.stringify([{ prefix: "@worker/", to: "@manager", parent: true }]), /unknown keys/],
    [
      JSON.stringify([
        { prefix: "@worker/", to: "@manager" },
        { prefix: "@worker/", to: "@other" },
      ]),
      /duplicate matchers/,
    ],
    [JSON.stringify([{ name: "@yrd", prefix: "@yrd/", to: "@chief" }]), /exactly one/],
    [JSON.stringify([{ name: "@fleet", to: "@chief", action: "drop" }]), /action must be/],
    [JSON.stringify([{ prefix: "@fleet", to: "@chief", action: "refuse" }]), /exact name/],
  ])("fails loud on an invalid prefix fallback table", (raw, expected) => {
    expect(() => parseDeliveryFallbackPolicy(raw)).toThrow(expected)
  })

  let dir: string
  let db: Database
  let stmts: TribeStatements
  let sender: TribeContext
  let manager: TribeContext

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tribe-delivery-resolution-"))
    db = openDatabase(join(dir, "tribe.db"))
    stmts = createStatements(db)
    sender = makeContext(db, stmts, "@sender", "sess-sender")
    manager = makeContext(db, stmts, "@dev", "sess-manager")
    registerSession(sender, PROJECT_ID, () => true, null, 1001, "pull", "/repo", null, "codex", null, null)
    // A readable mailbox: the sid its verified identity token recorded on the row (25074 3d-3).
    db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
      `sid-${sender.sessionId}`,
      sender.sessionId,
    )
    registerSession(manager, PROJECT_ID, () => true, null, 1002, "pull", "/repo", null, "codex", null, null)
    // A readable mailbox: the sid its verified identity token recorded on the row (25074 3d-3).
    db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
      `sid-${manager.sessionId}`,
      manager.sessionId,
    )
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function opts(): HandlerOpts {
    return {
      cleanup: () => undefined,
      userRenamed: false,
      setUserRenamed: () => undefined,
      getActiveSessionIds: () => new Set(["sess-sender", "sess-manager"]),
      hasActiveTransport: (sessionId) => sessionId === "sess-sender" || sessionId === "sess-manager",
      isReconnectGraceProtected: () => false,
      getActiveSessionInfo: () => [
        {
          id: "sess-sender",
          name: "@sender",
          pid: process.pid,
          cwd: "/repo",
          role: "member",
          claudeSessionId: null,
          registeredAt: 1,
          launchId: null,
          launchParentPid: null,
          transportPids: [process.pid],
          pushTransportPids: [],
        },
        {
          id: "sess-manager",
          name: "@dev",
          pid: process.pid,
          cwd: "/repo",
          role: "member",
          claudeSessionId: null,
          registeredAt: 1,
          launchId: null,
          launchParentPid: null,
          transportPids: [process.pid],
          pushTransportPids: [],
        },
      ],
      resolveDelivery: ({ recipient, answerableNames }) =>
        recipient.startsWith("@dev/") && !answerableNames.has(recipient)
          ? {
              status: "accepted",
              state: "bounced",
              to: "@dev",
              reason: "declared child has no live transport",
            }
          : { status: "accepted", state: answerableNames.has(recipient) ? "online" : "offline" },
    }
  }

  it("persists the original mail, makes the parent own its original ball, and preserves correlation on the bounce", () => {
    const sent = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        {
          to: "@dev/s2-gone",
          message: "hello",
          type: "request",
          request: "req-dead-child",
          ref: "correlation-7",
        },
        opts(),
      ),
    )

    expect(sent).toMatchObject({
      sent: true,
      request_id: "req-dead-child",
      delivery: {
        state: "bounced",
        original_target: "@dev/s2-gone",
        recipient: "@dev",
        reason: "declared child has no live transport",
      },
    })

    const rows = db
      .prepare(
        "SELECT id, type, sender, recipient, content, ref, request, attention_required FROM messages WHERE kind = 'direct' ORDER BY rowid",
      )
      .all() as Array<{
      id: string
      type: string
      sender: string
      recipient: string
      content: string
      ref: string | null
      request: string | null
      attention_required: number
    }>
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      id: sent.id,
      type: "request",
      sender: "@sender",
      recipient: "@dev/s2-gone",
      content: "hello",
      ref: "correlation-7",
      request: "req-dead-child",
    })
    expect(rows[1]).toMatchObject({
      type: "dead-letter",
      sender: "@sender",
      recipient: "@dev",
      content: "hello",
      ref: "correlation-7",
      request: "req-dead-child",
      attention_required: 1,
    })

    expect(db.prepare("SELECT request_id, recipient, sender, message_id FROM pending_request").get()).toEqual({
      request_id: "req-dead-child",
      recipient: "@dev",
      sender: "@sender",
      message_id: sent.id,
    })

    const fetched = resultJson(handleToolCall(manager, "tribe.fetch", { limit: 10 }, opts())) as {
      attention?: { actionable_unread?: Array<Record<string, unknown>> }
    }
    expect(fetched.attention?.actionable_unread).toContainEqual(
      expect.objectContaining({
        type: "dead-letter",
        from: "@sender",
        to: "@dev",
        content: "hello",
        ref: "correlation-7",
      }),
    )

    const replied = resultJson(
      handleToolCall(
        manager,
        "tribe.send",
        { to: "@sender", message: "child unavailable; request parked", type: "response", reply: "req-dead-child" },
        opts(),
      ),
    )
    expect(replied.tracker).toEqual({ request_id: "req-dead-child", closed: 1 })
    expect(db.prepare("SELECT request_id FROM pending_request").get()).toBeNull()
  })

  it("writes the dead-letter under its own id when the bounced send carries a client message id (34683)", () => {
    // The wire CLI mints a message_id on every send (34062). The dead-letter is a second row, so it must not
    // reuse that id: the daemon dedupes on it, and the fallback owner would get no attention row.
    const messageId = "8f0c2b7e-34ad-4a8e-9c61-34683dead001"
    const send = () =>
      resultJson(
        handleToolCall(
          sender,
          "tribe.send",
          { to: "@dev/s2-gone", message: "hello", type: "request", request: "req-dead-id", message_id: messageId },
          opts(),
        ),
      )
    const sent = send()
    expect(sent).toMatchObject({ sent: true, id: messageId, delivery: { state: "bounced", recipient: "@dev" } })
    send()

    const rows = db
      .prepare("SELECT id, type, recipient, request FROM messages WHERE kind = 'direct' ORDER BY rowid")
      .all() as Array<{ id: string; type: string; recipient: string; request: string | null }>
    expect(rows.map(({ type, recipient, request }) => ({ type, recipient, request }))).toEqual([
      { type: "request", recipient: "@dev/s2-gone", request: "req-dead-id" },
      { type: "dead-letter", recipient: "@dev", request: "req-dead-id" },
    ])
    expect(rows[0]?.id).toBe(messageId)
    expect(rows[1]?.id).not.toBe(messageId)
  })

  it.each(["invalid", "unresolved"] as const)("refuses a %s target without persisting mail", (status) => {
    const refused = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: "@bad", message: "nope", type: "request" },
        {
          ...opts(),
          resolveDelivery: () => ({ status, reason: `${status} test target` }),
        },
      ),
    )

    expect(refused.error).toContain(`${status} test target`)
    expect(db.prepare("SELECT id FROM messages WHERE kind = 'direct' AND content = 'nope'").get()).toBeNull()
    expect(db.prepare("SELECT request_id FROM pending_request").get()).toBeNull()
  })

  it.each(["invalid", "unresolved"] as const)("keeps explicit pull overriding a generic %s policy result", (status) => {
    const request = `req-pull-${status}`
    const sent = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        {
          to: "@dev",
          message: `explicit pull despite ${status}`,
          type: "request",
          request,
          delivery: "pull",
        },
        {
          ...opts(),
          resolveDelivery: () => ({ status, reason: `${status} policy result` }),
        },
      ),
    )

    // @dev is a live pull seat with no wait parked: the ball lands in its
    // mailbox, and the report says it reads at its next tick (24664).
    expect(sent).toMatchObject({
      sent: true,
      request_id: request,
      delivery: { state: "offline", recipient: "@dev", reason: "connected-no-consumer" },
    })
    expect(db.prepare("SELECT request_id, recipient FROM pending_request WHERE request_id = ?").get(request)).toEqual({
      request_id: request,
      recipient: "@dev",
    })
  })

  it("refuses a tracked offline owner, journals the terminal disposition, and preserves untracked offline mail", () => {
    const refused = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        {
          to: "@ci",
          message: "run the integration gate",
          type: "request",
          request: "req-offline-ci",
          ref: "carrier-17",
        },
        opts(),
      ),
    )

    expect(refused).toMatchObject({
      error: "tribe.send: failed to deliver to @ci - nobody named @ci is connected or on record",
      delivery_failure_id: expect.any(String),
      observed_at: expect.any(String),
    })
    expect(refused.detail).toContain(
      'nobody named "@ci" is connected or on record (no-session-record): it is switched off, or the name is wrong',
    )
    expect(refused.detail).toContain("ask whoever runs the team, or retry later")
    expect(db.prepare("SELECT request_id FROM pending_request WHERE request_id = 'req-offline-ci'").get()).toBeNull()
    expect(
      db.prepare("SELECT id FROM messages WHERE kind = 'direct' AND content = 'run the integration gate'").get(),
    ).toBeNull()
    expect(db.prepare("SELECT id, ref FROM messages WHERE type = 'event.message.delivery-failed'").get()).toEqual({
      id: refused.delivery_failure_id,
      ref: "carrier-17",
    })

    const refusedUnknownPull = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        {
          to: "@never-seen",
          message: "do not create an unknown mailbox",
          type: "request",
          request: "req-unknown-pull",
          delivery: "pull",
        },
        opts(),
      ),
    )
    expect(refusedUnknownPull).toMatchObject({
      error: "tribe.send: failed to deliver to @never-seen - nobody named @never-seen is connected or on record",
      delivery_failure_id: expect.any(String),
    })
    expect(refusedUnknownPull.detail).toContain(
      'nobody named "@never-seen" is connected or on record (no-session-record)',
    )

    // 25807 row 1: an unknown name close to a live seat names it; @never-seen above is close to none, so its
    // refusal is unchanged.
    const refusedBareName = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: "dev", message: "typo", type: "request", request: "req-bare" },
        opts(),
      ),
    )
    expect(refusedBareName.error).toBe(
      "tribe.send: failed to deliver to dev - nobody named dev is connected or on record; did you mean @dev?",
    )
    expect(db.prepare("SELECT request_id FROM pending_request WHERE request_id = 'req-unknown-pull'").get()).toBeNull()

    const dev24 = makeContext(db, stmts, "@dev/24", "sess-dev24")
    registerSession(dev24, PROJECT_ID, () => true, null, 1003, "pull", "/repo", null, "codex", null, null)
    db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
      `sid-${dev24.sessionId}`,
      dev24.sessionId,
    )
    const withDev24 = (): HandlerOpts => {
      const base = opts()
      return {
        ...base,
        getActiveSessionIds: () => new Set(["sess-sender", "sess-manager", "sess-dev24"]),
        hasActiveTransport: (sessionId) =>
          sessionId === "sess-sender" || sessionId === "sess-manager" || sessionId === "sess-dev24",
        getActiveSessionInfo: () => [
          ...base.getActiveSessionInfo(),
          {
            id: "sess-dev24",
            name: "@dev/24",
            pid: process.pid,
            cwd: "/repo",
            role: "member",
            claudeSessionId: null,
            registeredAt: 1,
            launchId: null,
            launchParentPid: null,
            transportPids: [process.pid],
            pushTransportPids: [],
          },
        ],
      }
    }
    const refusedNoAt = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: "dev/24", message: "typo without the at-sign", type: "request", request: "req-bare-dev24" },
        withDev24(),
      ),
    )
    expect(refusedNoAt.error).toBe(
      "tribe.send: failed to deliver to dev/24 - nobody named dev/24 is connected or on record; did you mean @dev/24?",
    )
    expect(refusedNoAt.detail).toContain(
      'nobody named "dev/24" is connected or on record (no-session-record): it is switched off, or the name is wrong',
    )
    expect(refusedNoAt.detail).toContain(
      'address "@dev/24" only if that is who you meant; ask whoever runs the team, or retry later',
    )
    expect(db.prepare("SELECT request_id FROM pending_request WHERE request_id = 'req-bare-dev24'").get()).toBeNull()

    const offlineNotice = resultJson(
      handleToolCall(sender, "tribe.send", { to: "@ci", message: "informational", type: "notify" }, opts()),
    )
    expect(offlineNotice).toMatchObject({ sent: true, delivery: { state: "offline", recipient: "@ci" } })
    expect(db.prepare("SELECT id FROM messages WHERE kind = 'direct' AND content = 'informational'").get()).toEqual({
      id: offlineNotice.id,
    })
  })

  it.each([undefined, "pull"] as const)(
    "refuses retired Fleet before persisting tracked mail (delivery=%s)",
    (delivery) => {
      const recentRecipient = makeContext(db, stmts, "@fleet", "departed-fleet-session")
      logEvent(recentRecipient, "session.left", undefined, { name: "@fleet", reason: "peer-close" })

      const resolveDelivery = parseDeliveryFallbackPolicy(
        tribeHabModule.wire.env.TRIBE_DELIVERY_FALLBACKS,
      )?.resolveDelivery

      const refused = resultJson(
        handleToolCall(
          sender,
          "tribe.send",
          {
            to: "@fleet",
            message: "inspect the runtime alarm",
            type: "request",
            request: "req-recent-fleet",
            ...(delivery === undefined ? {} : { delivery }),
          },
          { ...opts(), resolveDelivery },
        ),
      )

      expect(refused.error).toContain('"@fleet" is retired; send to successor "@chief"')
      expect(
        db.prepare("SELECT request_id FROM pending_request WHERE request_id = ?").get("req-recent-fleet"),
      ).toBeNull()
      expect(
        db.prepare("SELECT id FROM messages WHERE kind = 'direct' AND content = ?").get("inspect the runtime alarm"),
      ).toBeNull()
    },
  )

  it("refuses untracked Fleet mail before creating a direct-message row", () => {
    const resolveDelivery = parseDeliveryFallbackPolicy(
      tribeHabModule.wire.env.TRIBE_DELIVERY_FALLBACKS,
    )?.resolveDelivery
    const refused = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: "@fleet", message: "retired notify", type: "notify" },
        { ...opts(), resolveDelivery },
      ),
    )

    expect(refused.error).toContain('"@fleet" is retired; send to successor "@chief"')
    expect(db.prepare("SELECT id FROM messages WHERE kind = 'direct' AND content = ?").get("retired notify")).toBeNull()
  })

  it.each([
    ["request", ["@fleet", "@dev"]],
    ["request", ["@dev", "@fleet"]],
    ["notify", ["@fleet", "@dev"]],
    ["notify", ["@dev", "@fleet"]],
  ] as const)("refuses mixed %s recipients atomically in order %j", (type, to) => {
    const content = `mixed retired ${type} ${to.join(" then ")}`
    const request = `req-mixed-${type}-${to[0] === "@fleet" ? "retired-first" : "retired-last"}`
    const resolveDelivery = parseDeliveryFallbackPolicy(
      tribeHabModule.wire.env.TRIBE_DELIVERY_FALLBACKS,
    )?.resolveDelivery
    const refused = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        {
          to: [...to],
          message: content,
          type,
          ...(type === "request" ? { request, fanout: "all" } : {}),
        },
        { ...opts(), resolveDelivery },
      ),
    )

    expect(refused.error).toContain("failed to deliver to @fleet")
    expect(refused.error).toContain('"@fleet" is retired; send to successor "@chief"')
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM messages WHERE kind = 'direct' AND content = ?").get(content),
    ).toEqual({ count: 0 })
    expect(db.prepare("SELECT COUNT(*) AS count FROM pending_request").get()).toEqual({ count: 0 })
  })

  it("accepts a tracked mailbox row for a disconnected recipient with recent journal activity", () => {
    const recentRecipient = makeContext(db, stmts, "@recent", "departed-recent-session")
    logEvent(recentRecipient, "session.left", undefined, { name: "@recent", reason: "peer-close" })

    const sent = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        {
          to: "@recent",
          message: "inspect the runtime alarm",
          type: "request",
          request: "req-recent-recipient",
        },
        opts(),
      ),
    )

    expect(sent).toMatchObject({
      sent: true,
      request_id: "req-recent-recipient",
      delivery: { state: "offline", recipient: "@recent" },
    })
    expect(
      db
        .prepare("SELECT request_id, recipient, sender FROM pending_request WHERE request_id = ?")
        .get("req-recent-recipient"),
    ).toEqual({ request_id: "req-recent-recipient", recipient: "@recent", sender: "@sender" })
  })

  it("accepts a tracked mailbox row for a durable launch without a connected transport", () => {
    const durableRecipient = makeContext(db, stmts, "@durable", "departed-durable-session")
    registerSession(
      durableRecipient,
      PROJECT_ID,
      () => true,
      null,
      1003,
      "pull",
      "/repo",
      null,
      "codex",
      "durable-launch",
      2003,
    )
    // A readable mailbox: the sid its verified identity token recorded on the row (25074 3d-3).
    db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
      `sid-${durableRecipient.sessionId}`,
      durableRecipient.sessionId,
    )

    const sent = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: "@durable", message: "read this on the next pull", type: "request", request: "req-durable" },
        opts(),
      ),
    )

    expect(sent).toMatchObject({
      sent: true,
      request_id: "req-durable",
      delivery: { state: "offline", recipient: "@durable" },
    })
  })

  it("keeps explicit pull on the named mailbox when its configured fallback is disconnected", () => {
    const yrd = makeContext(db, stmts, "@yrd", "departed-yrd-session")
    registerSession(yrd, PROJECT_ID, () => true, null, 1004, "pull", "/repo", null, "codex", "yrd-launch", 2004)
    // A readable mailbox: the sid its verified identity token recorded on the row (25074 3d-3).
    db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
      `sid-${yrd.sessionId}`,
      yrd.sessionId,
    )
    const pullOpts = {
      ...opts(),
      resolveDelivery: parseDeliveryFallbackPolicy(JSON.stringify([{ name: "@yrd", to: "@chief" }]))?.resolveDelivery,
    }

    const sent = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        {
          to: "@yrd",
          message: "queue this for the named mailbox",
          type: "request",
          request: "req-pull-yrd",
          delivery: "pull",
        },
        pullOpts,
      ),
    )

    expect(sent).toMatchObject({
      sent: true,
      request_id: "req-pull-yrd",
      delivery: { state: "offline", recipient: "@yrd" },
    })
    expect(db.prepare("SELECT recipient FROM pending_request WHERE request_id = ?").get("req-pull-yrd")).toEqual({
      recipient: "@yrd",
    })
  })

  it("does not treat stale journal activity as a live mailbox identity", () => {
    const staleRecipient = makeContext(db, stmts, "@stale", "departed-stale-session")
    logEvent(
      staleRecipient,
      "session.left",
      undefined,
      { name: "@stale", reason: "peer-close" },
      { ts: Date.now() - (DEFAULT_MAX_SILENCE_SEC + 1) * 1_000 },
    )

    const refused = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: "@stale", message: "do not strand this", type: "request", request: "req-stale" },
        opts(),
      ),
    )

    expect(refused).toMatchObject({
      error: "tribe.send: failed to deliver to @stale - nobody named @stale is connected or on record",
      delivery_failure_id: expect.any(String),
    })
    expect(refused.detail).toContain(
      'nobody named "@stale" is connected or on record (no-session-record): it is switched off, or the name is wrong',
    )
    expect(db.prepare("SELECT request_id FROM pending_request WHERE request_id = ?").get("req-stale")).toBeNull()
  })

  it("accepts a tracked mailbox row for a registered, connection-scoped pull seat quiet longer than the silence window", () => {
    // CLI-rail seats (delivery=pull, no live push socket) join with a plain
    // registration: no launch_id/launch_parent_pid (connection-scoped, not
    // durable-launch). `registerSession` itself logs a "session.joined" event
    // with sender = the new seat's own name, so a *freshly* joined seat rides
    // the recent-activity union for free. The real gap is a seat that joined
    // long ago and has done nothing tribe-visible since (a long-lived worker
    // quietly running tool calls, never sending) — it ages out of the
    // recent-activity union while still holding a live `sessions` row. It is
    // nonetheless a currently-known session, so a tracked send must enqueue
    // into its mailbox, not refuse.
    const quietPull = makeContext(db, stmts, "@quiet-pull", "sess-quiet-pull")
    registerSession(quietPull, PROJECT_ID, () => true, null, 1005, "pull", "/repo", null, "codex", null, null)
    // A readable mailbox: the sid its verified identity token recorded on the row (25074 3d-3).
    db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
      `sid-${quietPull.sessionId}`,
      quietPull.sessionId,
    )
    db.prepare("UPDATE messages SET ts = ? WHERE sender = ?").run(
      Date.now() - (DEFAULT_MAX_SILENCE_SEC + 1) * 1_000,
      "@quiet-pull",
    )

    const sent = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        {
          to: "@quiet-pull",
          message: "first request in hours to this seat",
          type: "request",
          request: "req-quiet-pull",
        },
        opts(),
      ),
    )

    expect(sent).toMatchObject({
      sent: true,
      request_id: "req-quiet-pull",
      delivery: { state: "offline", recipient: "@quiet-pull" },
    })
    expect(
      db.prepare("SELECT request_id, recipient FROM pending_request WHERE request_id = ?").get("req-quiet-pull"),
    ).toEqual({ request_id: "req-quiet-pull", recipient: "@quiet-pull" })
  })

  it("refuses instead of bouncing a tracked request to an unavailable fallback", () => {
    const unavailableFallback = {
      ...opts(),
      getActiveSessionIds: () => new Set(["sess-sender"]),
      hasActiveTransport: (sessionId: string) => sessionId === "sess-sender",
      isReconnectGraceProtected: () => false,
      getActiveSessionInfo: () =>
        opts()
          .getActiveSessionInfo()
          .filter((session) => session.name === "@sender"),
    }
    const refused = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: "@dev/gone", message: "do work", type: "request", request: "req-dead-fallback" },
        unavailableFallback,
      ),
    )

    expect(refused.error).toBe("tribe.send: failed to deliver to @dev/gone - not online (no connected transport)")
    expect(refused.detail).toContain('configured fallback "@dev"')
    expect(refused.detail).toContain("no connected, PID-live transport")
    expect(db.prepare("SELECT request_id FROM pending_request WHERE request_id = 'req-dead-fallback'").get()).toBeNull()
    expect(db.prepare("SELECT id FROM messages WHERE kind = 'direct' AND content = 'do work'").get()).toBeNull()
  })

  /**
   * @failure Multi-send admission rereads activity changed by a policy callback.
   * @level l2
   * @consumer Senders relying on one pre-resolution admission snapshot.
   */
  it.each(["hot", "archived"] as const)(
    "keeps the pre-resolution sender directory for multi-send with %s activity",
    (tier) => {
      const recent = makeContext(db, stmts, "@recent", "departed-recent-snapshot")
      logEvent(recent, "session.left", undefined, { name: "@recent", reason: "peer-close" })
      logEvent(sender, "snapshot.ready", undefined, {})
      if (tier === "archived") {
        db.prepare(`INSERT INTO messages_archive (seq,id,type,sender,recipient,kind,content,ref,ts,archived_at)
          SELECT rowid,id,type,sender,recipient,kind,content,ref,ts,? FROM messages WHERE sender=?`).run(
          Date.now(),
          "@recent",
        )
        db.prepare("DELETE FROM messages WHERE sender=?").run("@recent")
      }
      const observed: Array<{ recipient: string; written: number }> = []
      const message = `multi-snapshot-${tier}`
      const sent = resultJson(
        handleToolCall(
          sender,
          "tribe.send",
          { to: ["@recent", "@sender"], message, type: "request", request: `req-${message}`, fanout: "all" },
          {
            ...opts(),
            resolveDelivery: ({ recipient }) => {
              // The send's directory already includes @recent. A policy
              // callback changing the journal must not change that snapshot.
              if (recipient === "@recent") {
                db.prepare("DELETE FROM messages WHERE sender=?").run("@recent")
                db.prepare("DELETE FROM messages_archive WHERE sender=?").run("@recent")
              }
              const row = db.prepare("SELECT COUNT(*) AS count FROM messages WHERE content=?").get(message) as {
                count: number
              }
              observed.push({ recipient, written: row.count })
              return { status: "accepted", state: "offline" }
            },
          },
        ),
      )

      expect(sent.sent).toBe(true)
      expect(observed).toEqual([
        { recipient: "@recent", written: 0 },
        { recipient: "@sender", written: 0 },
      ])
      expect(sent.deliveries).toEqual([
        expect.objectContaining({ state: "offline", recipient: "@recent" }),
        expect.objectContaining({ state: "offline", recipient: "@sender" }),
      ])
      expect(db.prepare("SELECT recipient FROM messages WHERE content=? ORDER BY rowid").all(message)).toEqual([
        { recipient: "@recent" },
        { recipient: "@sender" },
      ])
    },
  )

  /**
   * @failure Required send admission SQL errors disappear into successful delivery.
   * @level l2
   * @consumer Senders who need the real directory-read failure and no delivery.
   */
  it("propagates a required sender-directory read failure without delivering mail", () => {
    const prepare = db.prepare.bind(db)
    const failure = new Error("sender directory unavailable")
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql, ...params) => {
      // Fault the directory read itself; earlier presence and authority reads
      // must still succeed so this cannot pass on an unrelated DB failure.
      if (sql.includes("SELECT sender AS name FROM messages")) throw failure
      return prepare(sql, ...params)
    })
    try {
      expect(() =>
        handleToolCall(sender, "tribe.send", { to: "@sender", message: "directory-failure", type: "request" }, opts()),
      ).toThrow(failure)
    } finally {
      spy.mockRestore()
    }
    expect(db.prepare("SELECT id FROM messages WHERE content='directory-failure'").get()).toBeNull()
  })

  it("preflights every multi-recipient target before persistence and reports each accepted disposition", () => {
    const refused = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: ["@dev/good", "@bad"], message: "multi-refusal", type: "request", fanout: "all" },
        {
          ...opts(),
          resolveDelivery: ({ recipient }) =>
            recipient === "@bad"
              ? { status: "invalid", reason: "invalid multi target" }
              : { status: "accepted", state: "bounced", to: "@dev", reason: "child unavailable" },
        },
      ),
    )
    expect(refused.error).toContain("invalid multi target")
    expect(db.prepare("SELECT id FROM messages WHERE content = 'multi-refusal'").get()).toBeNull()

    const sent = resultJson(
      handleToolCall(
        sender,
        "tribe.send",
        { to: ["@dev/one", "@sender"], message: "multi-ok", type: "request", request: "req-multi", fanout: "all" },
        opts(),
      ),
    )
    expect(sent.deliveries).toEqual([
      {
        state: "bounced",
        original_target: "@dev/one",
        recipient: "@dev",
        reason: "declared child has no live transport",
      },
      {
        state: "offline",
        recipient: "@sender",
        reason: "connected-no-consumer",
        last_mailbox_read_age_ms: null,
        last_send_age_ms: null,
      },
    ])
  })

  it("33867 — a tracked request to a silent pull seat names its last read and its last send", () => {
    const now = 1_000_000_000
    db.prepare(
      "INSERT INTO mailbox_cursors(recipient, updated_at, last_attention_read_at) VALUES (?, ?, ?) ON CONFLICT(recipient) DO UPDATE SET last_attention_read_at = excluded.last_attention_read_at",
    ).run("@dev", now - 45 * 60_000, now - 45 * 60_000)
    db.prepare(
      "INSERT INTO messages(id, type, sender, recipient, content, ts) VALUES (?, 'notify', ?, '@sender', 'x', ?)",
    ).run("dev-sent-2m-ago", "@dev", now - 2 * 60_000)
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now)
    try {
      const sent = resultJson(
        handleToolCall(
          sender,
          "tribe.send",
          { to: "@dev", message: "take next item", type: "request", request: "req-both-ages" },
          opts(),
        ),
      )
      expect(sent.delivery).toMatchObject({
        recipient: "@dev",
        reason: "connected-no-consumer",
        last_mailbox_read_age_ms: 45 * 60_000,
        last_send_age_ms: 2 * 60_000,
      })
      expect(sent.warning).toContain("@dev: not reading (last read 45m ago, last sent 2m ago); read its pane")
    } finally {
      nowSpy.mockRestore()
    }
  })
})
