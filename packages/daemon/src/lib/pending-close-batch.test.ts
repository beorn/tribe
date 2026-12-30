/**
 * Draining a ball backlog cost one round trip per ball. With a standing rule
 * of at most five open balls and 200 parked, that is 200 spawn+connect+RPC
 * cycles against a rail where one send per 1.5s already saturates it — the
 * reason the rule is currently unsatisfiable.
 *
 * Measured first, because the brief's hypothesis was that each close pays a
 * full pending snapshot, making an n-ball drain O(n^2). It does not: a close
 * that HITS is flat at ~0.047ms whether 20 or 400 balls are open (both lookups
 * are keyed on the primary key), and a full drain is linear. What IS linear
 * per call is the MISS path, which reads the whole pile to build a warning
 * naming every open ball — 877 chars at 20 balls, 16,757 at 400. So the batch
 * close is worth having for round-trip collapse, not for handler complexity,
 * and the miss warning needs a bound of its own.
 *
 * Semantics under test: many ids in ONE call and ONE transaction, a result row
 * per id so nothing is silently skipped, and no all-or-nothing failure.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"
import { ballDeadline } from "./messaging.ts"

const OWNER = "@chief"

const opts = {
  getActiveSessionIds: () => new Set<string>(),
  getActiveSessionInfo: () => [],
  hasActiveTransport: () => false,
  isReconnectGraceProtected: () => false,
  userRenamed: false,
  setUserRenamed: () => {},
} as unknown as HandlerOpts

describe("closing a ball backlog in one call", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements
  let ctx: TribeContext

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pending-close-batch-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
    ctx = createTribeContext({
      db,
      stmts,
      sessionId: "closer",
      sessionRole: "member",
      initialName: OWNER,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function openBall(requestId: string, recipient = OWNER, sender = "@fleet"): void {
    db.prepare(
      assertSingleStatement(
        "INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, summary, request) " +
          "VALUES ($mid, 'request', $sender, $recipient, 'direct', 'q', 1000, 'push', 'sum', $rid)",
      ),
    ).run({ $mid: `msg-${requestId}`, $sender: sender, $recipient: recipient, $rid: requestId })
    db.prepare(
      assertSingleStatement(
        "INSERT INTO pending_request (request_id, recipient, sender, opened_at, expires_at, message_id, fanout) " +
          "VALUES ($rid, $recipient, $sender, 1000, NULL, $mid, 'first')",
      ),
    ).run({ $rid: requestId, $recipient: recipient, $sender: sender, $mid: `msg-${requestId}` })
  }

  function caller(name: string): TribeContext {
    return createTribeContext({
      db,
      stmts,
      sessionId: `caller-${name}`,
      sessionRole: "member",
      initialName: name,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
  }

  function callCloseAs(context: TribeContext, close: unknown): Record<string, unknown> {
    const result = handleToolCall(context, "tribe.pending", { owner: OWNER, close }, opts)
    const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
    return JSON.parse(text) as Record<string, unknown>
  }

  function callClose(close: unknown): Record<string, unknown> {
    return callCloseAs(ctx, close)
  }

  it("takes the first 8 characters of an id when only one open ball starts with them", () => {
    openBall("aaaaaaaa-1111")
    openBall("bbbbbbbb-1111")
    openBall("bbbbbbbb-2222")
    openBall("cccccccc-1111")
    openBall("dddddddd-1111", "@dev/1")

    expect(callClose("aaaaaaaa")).toMatchObject({ request_id: "aaaaaaaa-1111", closed: 1 })
    expect(callClose(["cccccccc", "bbbbbbbb", "dddddddd"])).toMatchObject({ closed: 1 })
    expect(callClose("bbbbbbb")).toMatchObject({ closed: 0 })
    expect(callClose("aaaaaaaa-1111"), "closed before").toMatchObject({ closed: 0 })
    expect(openCount()).toBe(3)
  })

  it("never takes a settled ball's own id for the start of a longer one", () => {
    openBall("alarm-0001")
    callClose("alarm-0001")
    openBall("alarm-0001-next")
    expect(callClose("alarm-0001")).toMatchObject({ closed: 0 })
    expect(openCount()).toBe(1)
  })

  const openCount = (): number => (db.prepare("SELECT count(*) AS c FROM pending_request").get() as { c: number }).c

  /**
   * @failure Supplied incident evidence is silently ignored on another operation.
   * @level l2
   * @consumer tribe.pending callers attaching close_evidence (28159).
   */
  it.each([{}, { prune: true, stale_ms: 0 }, { close: ["req-a"] }, { close: "req-a" }])(
    "refuses close_evidence on every pending operation (removed with incident balls): %j",
    (operation) => {
      openBall("req-a")
      const result = handleToolCall(
        ctx,
        "tribe.pending",
        { owner: OWNER, ...operation, close_evidence: "qualified clear" },
        opts,
      )
      const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as {
        error?: string
      }
      expect(payload.error).toMatch(/evidence/i)
      expect(openCount()).toBe(1)
      expect(db.prepare("SELECT count(*) AS c FROM messages WHERE type = 'event.ball.settled'").get()).toEqual({ c: 0 })
    },
  )

  it("closes many balls in one call", () => {
    for (let i = 0; i < 25; i++) openBall(`req-${i}`)
    const ids = Array.from({ length: 25 }, (_, i) => `req-${i}`)

    const payload = callClose(ids)

    expect(payload.closed).toBe(25)
    expect(openCount()).toBe(0)
  })

  it("returns a result row per id so nothing is silently skipped", () => {
    openBall("req-a")
    openBall("req-b")

    const payload = callClose(["req-a", "req-missing", "req-b"])
    const results = payload.results as Array<{ request_id: string; closed: number }>

    // Three ids in, three rows out — a caller can always tell which of its ids
    // did what, which a bare total can never express.
    expect(results.map((row) => row.request_id)).toEqual(["req-a", "req-missing", "req-b"])
    expect(results.map((row) => row.closed)).toEqual([1, 0, 1])
    expect(payload.closed).toBe(2)
  })

  it("is not all-or-nothing: a bad id never rolls back the good ones", () => {
    openBall("req-a")
    openBall("req-b")

    callClose(["req-a", "req-missing", "req-b"])

    expect(openCount()).toBe(0)
  })

  it("names the misses rather than reporting a quiet partial success", () => {
    openBall("req-a")

    const payload = callClose(["req-a", "req-ghost"])
    const results = payload.results as Array<{ request_id: string; closed: number; reason?: string }>
    const miss = results.find((row) => row.request_id === "req-ghost")

    expect(miss?.closed).toBe(0)
    expect(typeof miss?.reason).toBe("string")
    expect(miss?.reason).toMatch(/no open ball|not found|closed 0/i)
  })

  it("refuses a batch that is empty or not a list of non-empty strings", () => {
    // A silently-ignored malformed batch would report "closed 0" and read as
    // "there was nothing to close".
    expect(String(callClose([]).error ?? "")).toMatch(/close/i)
    expect(String(callClose(["ok", ""]).error ?? "")).toMatch(/close/i)
    expect(String(callClose([1, 2]).error ?? "")).toMatch(/close/i)
  })

  it("does not close another owner's ball through a batch", () => {
    openBall("req-mine", OWNER)
    openBall("req-theirs", "@dev/1")

    const payload = callClose(["req-mine", "req-theirs"])
    const results = payload.results as Array<{ request_id: string; closed: number }>

    expect(results.find((row) => row.request_id === "req-theirs")?.closed).toBe(0)
    expect(
      (db.prepare("SELECT count(*) AS c FROM pending_request WHERE recipient = '@dev/1'").get() as { c: number }).c,
    ).toBe(1)
  })

  it("refuses the whole batch before mutation when one existing row is outside sender authority", () => {
    openBall("req-sender-can-withdraw", OWNER, "@fleet")
    openBall("req-third-persona-cannot-close", OWNER, "@agent/7")

    const payload = callCloseAs(caller("@fleet"), ["req-sender-can-withdraw", "req-third-persona-cannot-close"])

    expect(payload).toMatchObject({
      refusal: {
        kind: "pending-close-caller-unauthorized",
        caller: "@fleet",
        owner: OWNER,
        request_id: "req-third-persona-cannot-close",
        original_sender: "@agent/7",
        batch_size: 2,
      },
      refusal_event_id: expect.any(String),
    })
    expect(String(payload.error)).toContain("the entire 2-id close batch remains open")
    expect(openCount()).toBe(2)
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM messages WHERE type = 'event.ball.settled'").get() as { c: number }).c,
    ).toBe(0)
    const event = db
      .prepare("SELECT id, kind, content FROM messages WHERE type = 'event.ball.close-refused'")
      .get() as { id: string; kind: string; content: string }
    expect(event.id).toBe(payload.refusal_event_id)
    expect(event.kind).toBe("event")
    expect(JSON.parse(event.content)).toMatchObject({
      reason: "caller-not-owner-or-original-sender",
      caller: "@fleet",
      owner: OWNER,
      request_id: "req-third-persona-cannot-close",
      pending_mutation: "none",
    })
  })

  it("keeps the single-id response shape unchanged", () => {
    openBall("req-solo")
    const payload = callClose("req-solo")

    // Existing callers read `request_id` + `closed` off a string close; the
    // batch form is additive and must not have moved them.
    expect(payload.request_id).toBe("req-solo")
    expect(payload.closed).toBe(1)
    expect(payload.results).toBeUndefined()
  })

  // @failure Chief cannot settle expired requests after their owner and sender retire (#22798).
  // @level l2
  // @consumer Authenticated pending close and the original ball's settlement history
  it.each([
    { name: "expired offline owner", actor: "@chief", live: false, departed: true, deadline: -1000, closed: 1 },
    { name: "live owner", actor: "@chief", live: true, departed: true, deadline: -1000, closed: 0 },
    { name: "before deadline", actor: "@chief", live: false, departed: true, deadline: 60_000, closed: 0 },
    { name: "other caller", actor: "@dev/2", live: false, departed: true, deadline: -1000, closed: 0 },
    // 44592: a seat stopped so long ago that no departure fact remains, its
    // mailbox unread past the deadline, and a sender that cannot withdraw.
    {
      name: "no departure evidence, sender down",
      actor: "@chief",
      live: false,
      departed: false,
      deadline: -1000,
      closed: 1,
    },
    {
      name: "no departure evidence, live sender",
      actor: "@chief",
      live: false,
      departed: false,
      deadline: -1000,
      senderLive: true,
      closed: 0,
    },
    // 25057: no structured expiry derives opened_at + default TTL (opened_at=1000 here, long past).
    {
      name: "no structured deadline, derived deadline passed",
      actor: "@chief",
      live: false,
      departed: true,
      deadline: null,
      closed: 1,
    },
  ])("admits dispatcher closure only for $name", ({ actor, live, departed, deadline, closed, senderLive = false }) => {
    const owner = "@retired/reviewer"
    const now = Date.now()
    openBall("offline-custody", owner, "@retired/sender")
    db.prepare("UPDATE pending_request SET expires_at = $deadline WHERE request_id = 'offline-custody'").run({
      $deadline: deadline === null ? null : now + deadline,
    })
    db.prepare(`INSERT INTO sessions (id, name, role, domains, pid, started_at, updated_at)
      VALUES ('retired-owner', $owner, 'member', '[]', $pid, $at, $at)`).run({
      $owner: owner,
      $pid: process.pid,
      $at: now - 2000,
    })
    if (departed) {
      db.prepare(`INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, ref)
        VALUES ('owner-left', 'event.session.left', $owner, '*', 'event', '{}', $at, 'pull', 'retired-owner')`).run({
        $owner: owner,
        $at: now - 1500,
      })
    }
    if (senderLive) {
      db.prepare(`INSERT INTO sessions (id, name, role, domains, pid, started_at, updated_at)
        VALUES ('retired-sender', '@retired/sender', 'member', '[]', $pid, $at, $at)`).run({
        $pid: process.pid,
        $at: now,
      })
    }
    const ownerEntry = {
      id: "retired-owner",
      name: owner,
      role: "member",
      pid: process.pid,
      cwd: tmpDir,
      claudeSessionId: null,
      registeredAt: now,
      launchId: null,
      launchParentPid: null,
      transportPids: [process.pid],
      pushTransportPids: [],
    }
    const senderEntry = { ...ownerEntry, id: "retired-sender", name: "@retired/sender" }
    const closeOpts: HandlerOpts = {
      ...opts,
      getActiveSessionInfo: () => [...(live ? [ownerEntry] : []), ...(senderLive ? [senderEntry] : [])],
    }
    const close = () =>
      JSON.parse(
        (
          handleToolCall(
            caller(actor),
            "tribe.pending",
            {
              owner,
              close: "offline-custody",
            },
            closeOpts,
          ) as { content: Array<{ text: string }> }
        ).content[0]!.text,
      ) as { closed?: number; warning?: string; error?: string }
    const result = close()
    expect(result.closed ?? 0).toBe(closed)
    expect(openCount()).toBe(1 - closed)
    const facts = db.prepare("SELECT content FROM messages WHERE type = 'event.ball.settled'").all() as Array<{
      content: string
    }>
    expect(facts).toHaveLength(closed)
    if (!closed) expect(result.error).toContain(actor)
    if (closed) {
      expect(JSON.parse(facts[0]!.content)).toMatchObject({
        request_id: "offline-custody",
        recipient: owner,
        settlement: "offline-owner-close",
        settled_by: "@chief",
      })
      const again = close()
      expect(again.closed).toBe(0)
      expect(again.warning).toContain("offline")
      expect(again.warning).toContain("@chief")
      expect(db.prepare("SELECT count(*) AS c FROM messages WHERE type = 'event.ball.settled'").get()).toEqual({ c: 1 })
    }
    expect(db.prepare("SELECT count(*) AS c FROM messages WHERE type = 'response'").get()).toEqual({ c: 0 })
    // M1 (25057): an offline-owner close is never silent to its original sender.
    const notices = db
      .prepare("SELECT recipient, content FROM messages WHERE type = 'notify' AND kind = 'direct'")
      .all() as Array<{ recipient: string; content: string }>
    expect(notices).toHaveLength(closed)
    if (closed) {
      expect(notices[0]!.recipient).toBe("@retired/sender")
      expect(notices[0]!.content).toContain("offline-custody")
      expect(notices[0]!.content).toContain("closed it because the owner was offline past its deadline")
    }
  })

  // @failure A past-deadline ball whose owner holds a live transport nobody reads can be
  // closed by no one, while delivery already calls that owner offline (30621).
  // @level l2
  // @consumer tribe.pending offline-owner-close and coordination-watch's close advice
  it.each([
    { name: "no mailbox read since the deadline closes", readAfterDeadline: -60_000, closed: 1 },
    { name: "one mailbox read after the deadline refuses", readAfterDeadline: 30_000, closed: 0 },
  ])("a live owner whose answers are not observed: $name", ({ readAfterDeadline, closed }) => {
    const owner = "@adhoc/0"
    const now = Date.now()
    const deadline = now - 120_000
    openBall("unread-custody", owner, "page-mailbox-projection")
    db.prepare("UPDATE pending_request SET expires_at = $deadline WHERE request_id = 'unread-custody'").run({
      $deadline: deadline,
    })
    db.prepare(`INSERT INTO sessions (id, name, role, domains, pid, started_at, updated_at)
      VALUES ('rc-owner', $owner, 'member', '[]', $pid, $at, $at)`).run({
      $owner: owner,
      $pid: process.pid,
      $at: now - 200_000,
    })
    db.prepare(`INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at)
      VALUES ($owner, 0, $at, $at)`).run({ $owner: owner, $at: deadline + readAfterDeadline })
    const closeOpts: HandlerOpts = {
      ...opts,
      getActiveSessionInfo: () => [
        {
          id: "rc-owner",
          name: owner,
          role: "member",
          pid: process.pid,
          cwd: tmpDir,
          claudeSessionId: null,
          registeredAt: now - 200_000,
          launchId: null,
          launchParentPid: null,
          transportPids: [process.pid],
          pushTransportPids: [],
        },
      ],
    }
    const result = JSON.parse(
      (
        handleToolCall(caller("@chief"), "tribe.pending", { owner, close: "unread-custody" }, closeOpts) as {
          content: Array<{ text: string }>
        }
      ).content[0]!.text,
    ) as { closed?: number; error?: string }
    expect(result.closed ?? 0).toBe(closed)
    expect(openCount()).toBe(1 - closed)
    const facts = db.prepare("SELECT content FROM messages WHERE type = 'event.ball.settled'").all() as Array<{
      content: string
    }>
    expect(facts).toHaveLength(closed)
    if (!closed) expect(result.error).toContain("@chief")
    if (closed) {
      // The close says why a ball owed by a connected seat closed unanswered.
      expect(JSON.parse(facts[0]!.content)).toMatchObject({
        recipient: owner,
        settlement: "offline-owner-close",
        settled_by: "@chief",
        offline_owner: {
          deadline,
          answer_capability: "not-observed",
          transport_reason: expect.any(String),
        },
      })
      const age = (JSON.parse(facts[0]!.content) as { offline_owner: { last_mailbox_read_age_ms: number } })
        .offline_owner.last_mailbox_read_age_ms
      expect(age).toBeGreaterThan(now - deadline)
    }
  })

  // @failure A legacy ball with no structured expiry refuses chief closure
  // forever, or closes before its derived deadline (25057).
  // @level l2
  // @consumer tribe.pending offline-owner-close and the roster gc sweep
  it("derives one deadline for a null-expiry ball: within it refuses, past it closes", () => {
    expect(ballDeadline({ expires_at: null, opened_at: 1000 })).toBe(1000 + 20 * 60_000)
    expect(ballDeadline({ expires_at: 4242, opened_at: 1000 })).toBe(4242)
    const owner = "@retired/reviewer"
    const now = Date.now()
    openBall("legacy-no-deadline", owner, "@retired/sender")
    db.prepare(`INSERT INTO sessions (id, name, role, domains, pid, started_at, updated_at)
      VALUES ('retired-owner', $owner, 'member', '[]', $pid, $at, $at)`).run({
      $owner: owner,
      $pid: process.pid,
      $at: now - 2000,
    })
    db.prepare(`INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, ref)
      VALUES ('owner-left', 'event.session.left', $owner, '*', 'event', '{}', $at, 'pull', 'retired-owner')`).run({
      $owner: owner,
      $at: now - 1500,
    })
    const close = () =>
      JSON.parse(
        (
          handleToolCall(caller("@chief"), "tribe.pending", { owner, close: "legacy-no-deadline" }, opts) as {
            content: Array<{ text: string }>
          }
        ).content[0]!.text,
      ) as { closed?: number }
    // Opened a minute ago: inside the derived 20-minute deadline, so refused.
    db.prepare("UPDATE pending_request SET opened_at = $at WHERE request_id = 'legacy-no-deadline'").run({
      $at: now - 60_000,
    })
    expect(close().closed ?? 0).toBe(0)
    expect(openCount()).toBe(1)
    // Opened at the epoch fixture instant: derived deadline long past, so closed.
    db.prepare("UPDATE pending_request SET opened_at = 1000 WHERE request_id = 'legacy-no-deadline'").run()
    expect(close().closed).toBe(1)
    expect(openCount()).toBe(0)
  })

  // @failure An offline-owner close settles silently while the ORIGINAL SENDER
  // is still live and waiting: its request vanishes with nothing delivered
  // (25057 M1, @cto d856b55e).
  // @level l2
  // @consumer tribe.pending offline-owner-close; the sender's tribe.fetch
  it("delivers the offline-owner-close notice to a live sender through its normal fetch", async () => {
    const owner = "@retired/reviewer"
    const sender = "@live/sender"
    const now = Date.now()
    openBall("live-sender-notice", owner, sender)
    db.prepare(`INSERT INTO sessions (id, name, role, domains, pid, started_at, updated_at)
      VALUES ('retired-owner', $owner, 'member', '[]', $pid, $at, $at), ('live-sender', $sender, 'member', '[]', $pid, $at, $at)`).run(
      {
        $owner: owner,
        $sender: sender,
        $pid: process.pid,
        $at: now - 2000,
      },
    )
    db.prepare(`INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, ref)
      VALUES ('owner-left', 'event.session.left', $owner, '*', 'event', '{}', $at, 'pull', 'retired-owner')`).run({
      $owner: owner,
      $at: now - 1500,
    })
    const closeOpts: HandlerOpts = {
      ...opts,
      getActiveSessionInfo: () => [
        {
          id: "live-sender",
          name: sender,
          role: "member",
          pid: process.pid,
          cwd: tmpDir,
          claudeSessionId: null,
          registeredAt: now,
          launchId: null,
          launchParentPid: null,
          transportPids: [process.pid],
          pushTransportPids: [],
        },
      ],
    }
    const result = JSON.parse(
      (
        handleToolCall(caller("@chief"), "tribe.pending", { owner, close: "live-sender-notice" }, closeOpts) as {
          content: Array<{ text: string }>
        }
      ).content[0]!.text,
    ) as { closed?: number }
    expect(result.closed).toBe(1)
    // The live sender's own normal read carries the notice: request id,
    // summary and the settlement cause, so it can re-route.
    const fetched = await handleToolCall(caller(sender), "tribe.fetch", { limit: 50, receipt: false }, closeOpts)
    const fetchedText = (fetched as { content: Array<{ text: string }> }).content.map((c) => c.text).join("\n")
    expect(fetchedText).toContain("live-sender-notice")
    expect(fetchedText).toContain("sum")
    expect(fetchedText).toContain("closed it because the owner was offline past its deadline")
  })

  /**
   * The batch reused the SINGLE-id miss template, whose text hardcodes
   * "closed 0 rows", and passed a count string ("1 of 4") where the template
   * expects a request id. A drain that WORKED therefore announced its own
   * failure: closing 4 ids against a pile of 3 emptied the pile and emitted
   * "reply/close 1 of 4 closed 0 rows; @chief owns no open balls". Loud, on
   * the primary path, and triggered precisely BECAUSE the close succeeded —
   * the inverse of a silent error and just as damaging to trust.
   */
  describe("batch warning tells the truth about a partial drain", () => {
    it("reports what actually closed instead of 'closed 0 rows'", () => {
      openBall("req-a")
      openBall("req-b")
      openBall("req-c")

      const payload = callClose(["req-a", "req-b", "req-c", "req-stale"])
      const warning = String(payload.warning ?? "")

      expect(payload.closed).toBe(3)
      expect(openCount()).toBe(0)
      // The drain worked. The warning must say so.
      expect(warning).not.toMatch(/closed 0 rows/)
      expect(warning).toMatch(/3/)
      expect(warning).toMatch(/4/)
    })

    it("does not claim the owner holds no balls when it just emptied the pile", () => {
      openBall("req-a")

      const payload = callClose(["req-a", "req-stale"])
      const warning = String(payload.warning ?? "")

      // "owns no open balls" was literally true after the drain and utterly
      // misleading as an explanation for why an id missed.
      expect(payload.closed).toBe(1)
      expect(warning).not.toMatch(/owns no open balls/)
      expect(warning).toMatch(/req-stale/)
    })

    it("handles a duplicate id honestly rather than as a failed drain", () => {
      openBall("req-x")

      const payload = callClose(["req-x", "req-x"])
      const results = payload.results as Array<{ request_id: string; closed: number }>

      expect(payload.closed).toBe(1)
      expect(results.map((row) => row.closed)).toEqual([1, 0])
      expect(String(payload.warning ?? "")).not.toMatch(/closed 0 rows/)
      expect(openCount()).toBe(0)
    })

    it("stays silent when every id in the batch closed", () => {
      openBall("req-a")
      openBall("req-b")

      const payload = callClose(["req-a", "req-b"])

      expect(payload.closed).toBe(2)
      expect(payload.warning).toBeUndefined()
    })
  })

  describe("batch size is capped", () => {
    it("refuses an oversized batch loudly, naming the cap and the submitted count", () => {
      // One call holds ONE write transaction across every id, on a branch whose
      // whole subject is event-loop starvation. An unbounded list is a wedge
      // waiting to be submitted.
      const ids = Array.from({ length: 101 }, (_, i) => `req-${i}`)
      const payload = callClose(ids)
      const error = String(payload.error ?? "")

      expect(error).toMatch(/100/)
      expect(error).toMatch(/101/)
      expect(openCount()).toBe(0)
    })

    it("accepts a batch exactly at the cap", () => {
      for (let i = 0; i < 100; i++) openBall(`req-${i}`)
      const ids = Array.from({ length: 100 }, (_, i) => `req-${i}`)

      expect(callClose(ids).closed).toBe(100)
      expect(openCount()).toBe(0)
    })
  })

  it("refuses an empty single-form close instead of printing a listing", () => {
    // "" fell through the batch branch (not an array) AND the single branch
    // (length 0), landing on the plain pending listing — a close that closed
    // nothing and never said so.
    openBall("req-a")
    const payload = callClose("")

    expect(String(payload.error ?? "")).toMatch(/close/i)
    expect(openCount()).toBe(1)
  })

  it("bounds the miss warning instead of listing every open ball", () => {
    // Measured on main: the warning names every open ball, so it grew from 877
    // chars at 20 balls to 16,757 at 400 — an unbounded response body on the
    // path an operator hits most while draining a stale backlog.
    for (let i = 0; i < 400; i++) openBall(`req-${i}`)

    const payload = callClose("req-nope")
    const warning = String(payload.warning ?? "")

    expect(warning).not.toBe("")
    expect(warning.length).toBeLessThan(2_000)
    // Still says how many there were — bounding must not cost the count.
    expect(warning).toContain("400")
  })
})
