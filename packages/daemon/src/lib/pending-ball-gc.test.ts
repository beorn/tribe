/**
 * @km/tribe/20008 — pending-ball GC + explicit repair.
 *
 * A `pending_request` ball that never gets a reply (dead recipient, out-of-band
 * close, bead-closed handoff) used to stay "open" forever and pollute
 * `tribe.pending` (@km/tribe/19996 — chief saw ~124 stale balls). Two paths:
 *  - periodic auto-GC in `cleanupOldData` (ball never outlives its message's 7d
 *    retention);
 *  - the scoped `gcStalePendingForRecipient` engine behind the explicit
 *    scoped `tribe.pending` prune/close operations.
 * Neither deletes message history; each production path records a typed
 * non-reply settlement before removing the ball-tracker row.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { assertSingleStatement } from "@bearly/sqlite"
import { incidentKey } from "tribe-wire"

import { createTribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import {
  handleToolCall,
  pendingExpiredRead,
  readAttentionProjection,
  type ActiveSessionInfo,
  type HandlerOpts,
} from "./handlers.ts"
import { logEvent, sendMessage, settlePendingRows, type PendingSettlementRow } from "./messaging.ts"
import { cleanupOldData, registerSession } from "./session.ts"

const DAY = 24 * 60 * 60 * 1000
const PROJECT_ID = "pending-ball-gc"
type ToolJson = Record<string, unknown>

function makeOpts(active: ActiveSessionInfo[] = []): HandlerOpts {
  return {
    cleanup: () => undefined,
    userRenamed: false,
    setUserRenamed: () => undefined,
    getActiveSessionIds: () => new Set(active.map((session) => session.id)),
    hasActiveTransport: (sessionId) => active.some((session) => session.id === sessionId),
    isReconnectGraceProtected: () => false,
    getActiveSessionInfo: () => active,
  }
}

function parseToolJson(result: ReturnType<typeof handleToolCall>): ToolJson {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
  return JSON.parse(text) as ToolJson
}

/** Seed a legacy `request_kind = 'incident'` ball directly for read-compat and retention-GC tests (#31086). */
function seedLegacyIncidentBall(
  ctx: ReturnType<typeof createTribeContext>,
  recipient: string,
  content: string,
  incident: { emitter: string; subject: string; condition: string },
  classification: { messageId?: string; summary?: string } = {},
) {
  const sent = sendMessage(ctx, recipient, content, "notify", undefined, undefined, "direct", classification)
  if (!sent.deduplicated) {
    ctx.db.prepare("UPDATE messages SET is_incident = 1, request = ? WHERE id = ?").run(incidentKey(incident), sent.id)
    ctx.stmts.openIncidentRequest.run({
      $request_id: incidentKey(incident),
      $recipient: recipient,
      $sender: ctx.getName(),
      $opened_at: sent.ts,
      $expires_at: null,
      $message_id: sent.id,
      $fanout: "first",
    })
  }
  return sent
}

/** Clear a seeded legacy incident ball through the daemon's own settlement helper (#31086). */
function clearLegacyIncidentBall(
  ctx: ReturnType<typeof createTribeContext>,
  incident: { emitter: string; subject: string; condition: string },
) {
  const id = incidentKey(incident)
  const rows = ctx.stmts.selectPendingSettlementsForRequest.all({ $request_id: id }) as PendingSettlementRow[]
  return { tracker: { request_id: id, closed: settlePendingRows(ctx, rows, "incident-cleared", ctx.getName()) } }
}

describe("pending-ball GC (@km/tribe/20008)", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pending-gc-"))
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function setup() {
    const db = openDatabase(join(tmpDir, "tribe.db"))
    const stmts = createStatements(db)
    return { db, stmts }
  }

  function makeContext(db: ReturnType<typeof openDatabase>, stmts: TribeStatements, initialName = "@chief") {
    return createTribeContext({
      db,
      stmts,
      sessionId: `sess-${initialName.slice(1).replaceAll("/", "-")}`,
      sessionRole: "member",
      initialName,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
  }

  function openBall(
    stmts: TribeStatements,
    o: {
      id: string
      recipient: string
      openedAt: number
      expiresAt?: number | null
      sender?: string
      fanout?: "first" | "all"
    },
  ): void {
    stmts.openPendingRequest.run({
      $request_id: o.id,
      $recipient: o.recipient,
      $sender: o.sender ?? "@chief",
      $opened_at: o.openedAt,
      $expires_at: o.expiresAt ?? null,
      $message_id: `${o.id}-msg`,
      $fanout: o.fanout ?? "first",
    })
  }

  function openIds(stmts: TribeStatements, recipient: string): string[] {
    return (stmts.selectPendingForRecipient.all({ $recipient: recipient }) as Array<{ request_id: string }>).map(
      (r) => r.request_id,
    )
  }

  /** One owner TAKING receipt: a direct status threaded on the ball's ref. */
  function insertTaking(
    stmts: TribeStatements,
    o: { id: string; ballId: string; owner: string; requester: string; ts: number },
  ): void {
    stmts.insertMessage.run({
      $id: o.id,
      $type: "status",
      $sender: o.owner,
      $recipient: o.requester,
      $kind: "direct",
      $content: `TAKING ${o.ballId} · owner ${o.owner} · ETA in an hour`,
      $bead_id: null,
      $ref: o.ballId,
      $ts: o.ts,
      $delivery: "push",
      $topic: null,
      $room_id: null,
      $request: null,
      $reply: null,
    })
  }

  /** The ball's originating message — the sequence a TAKING receipt must postdate. */
  function insertBallMessage(stmts: TribeStatements, o: { id: string; openedAt: number; recipient?: string }): void {
    stmts.insertMessage.run({
      $id: `${o.id}-msg`,
      $type: "request",
      $sender: "@chief",
      $recipient: o.recipient ?? "@agent/9",
      $kind: "direct",
      $content: `ball ${o.id}`,
      $bead_id: null,
      $ref: null,
      $ts: o.openedAt,
      $delivery: "push",
      $topic: null,
      $room_id: null,
      $request: o.id,
      $reply: null,
    })
  }

  function settlementFacts(db: ReturnType<typeof openDatabase>): Array<Record<string, unknown>> {
    return (
      db
        .prepare("SELECT content FROM messages WHERE kind = 'event' AND type = 'event.ball.settled' ORDER BY ts, id")
        .all() as Array<{ content: string }>
    ).map((row) => JSON.parse(row.content) as Record<string, unknown>)
  }

  // 30319: the full pending receipt fact preserves both tiers, both kinds and Hab's zero fallback.
  // Health's request-only, missing-original behavior must remain independent.
  it.each(
    ["request", "incident"].flatMap((kind) =>
      ["hot", "archived", "missing"].flatMap((original) =>
        ["hot", "archived"].map((receipt) => ({ kind, original, receipt })),
      ),
    ),
  )("full pending receipt: $kind original=$original receipt=$receipt", ({ kind, original, receipt }) => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const ctx = makeContext(db, stmts, "@agent/9")
      if (original !== "missing") insertBallMessage(stmts, { id: "subject", openedAt: now - 10_000 })
      const archive = (id: string) => {
        db.prepare(`INSERT INTO messages_archive (seq,id,type,sender,recipient,kind,content,ref,ts,archived_at)
          SELECT rowid,id,type,sender,recipient,kind,content,ref,ts,? FROM messages WHERE id=?`).run(now, id)
        db.prepare("DELETE FROM messages WHERE id=?").run(id)
      }
      if (original === "archived") archive("subject-msg")
      openBall(stmts, { id: "subject", recipient: "@agent/9", openedAt: now - 10_000, expiresAt: now - 1_000 })
      db.prepare("UPDATE pending_request SET request_kind=? WHERE request_id='subject'").run(kind)
      insertTaking(stmts, {
        id: "before-due",
        ballId: "subject",
        owner: "@agent/9",
        requester: "@chief",
        ts: now - 2_000,
      })
      if (receipt === "archived") archive("before-due")
      const before = parseToolJson(handleToolCall(ctx, "tribe.pending", { all: true }, makeOpts()))
      expect(before).toMatchObject({
        count: 1,
        pending: [{ request_id: "subject", taking_receipt_at_ms: now - 2_000 }],
      })
      insertTaking(stmts, { id: "after-due", ballId: "subject-msg", owner: "@agent/9", requester: "@chief", ts: now })
      if (receipt === "archived") archive("after-due")
      const all = parseToolJson(handleToolCall(ctx, "tribe.pending", { all: true }, makeOpts()))
      const own = parseToolJson(handleToolCall(ctx, "tribe.pending", {}, makeOpts()))
      expect(all).toMatchObject({ count: 1, owner_count: 1, pending: [{ taking_receipt_at_ms: now }] })
      expect(own).toMatchObject({ count: 1, pending: [{ taking_receipt_at_ms: now }] })
      expect((all.owners as Array<{ pending: unknown }>)[0]?.pending).toEqual(all.pending)
      const history = parseToolJson(pendingExpiredRead(ctx, makeOpts()))
      expect((history.pending as Array<Record<string, unknown>>)[0]).not.toHaveProperty("taking_receipt_at_ms")
      const health = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as {
        pending_balls: { requests: { owners: Array<{ pending: Array<{ taking_receipt_at_ms: number | null }> }> } }
      }
      const detailed = health.pending_balls.requests.owners.flatMap((owner) => owner.pending)
      expect(detailed).toEqual(
        kind === "incident"
          ? []
          : [expect.objectContaining({ taking_receipt_at_ms: original === "missing" ? null : now })],
      )
    } finally {
      db.close()
    }
  })

  /**
   * @failure Unrelated receipts slow empty reads, or notifications slow nonempty reads.
   * @level l2
   * @consumer Callers reading tribe.pending with or without an owned ball.
   * Empty reads skip enrichment; nonempty reads need transport facts, but not
   * the send-only directory of every recently active sender (33650).
   */
  // Syscall measurement needs Linux procfs; result and failure checks remain portable.
  it.skipIf(process.platform !== "linux").each([
    { scope: "empty owner", traffic: "status receipts", hasOwnBall: false },
    { scope: "nonempty owner", traffic: "notifications", hasOwnBall: true },
  ])("$scope pending read cost stays independent of unrelated $traffic", ({ hasOwnBall }) => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const owner = "@dev/read-cost"
      const ctx = makeContext(db, stmts, owner)
      const traffic = makeContext(db, stmts, "@agent/9")
      insertBallMessage(stmts, { id: "unrelated", openedAt: now - 1_000 })
      openBall(stmts, { id: "unrelated", recipient: "@agent/9", openedAt: now - 1_000 })
      if (hasOwnBall) {
        insertBallMessage(stmts, { id: "own", openedAt: now - 1_000, recipient: owner })
        openBall(stmts, { id: "own", recipient: owner, openedAt: now - 1_000 })
      }
      db.run("PRAGMA cache_size = 32")
      const reads = () => {
        const io = readFileSync("/proc/self/io", "utf8")
        const field = /syscr:\s*(\d+)/.exec(io)
        if (!field) throw new Error("/proc/self/io lacks syscr; pending read cost is unmeasured")
        return Number(field[1])
      }
      const readPending = () => {
        expect(parseToolJson(handleToolCall(ctx, "tribe.pending", {}, makeOpts()))).toMatchObject({
          owner,
          count: hasOwnBall ? 1 : 0,
          pending: hasOwnBall ? [expect.objectContaining({ request_id: "own", recipient: owner })] : [],
          expired: false,
        })
      }
      const cost = () => {
        readPending()
        const before = reads()
        for (let i = 0; i < 3; i++) readPending()
        return (reads() - before) / 3
      }
      const lean = cost()
      db.transaction(() => {
        for (let i = 0; i < 2_000; i++) {
          if (hasOwnBall) {
            // Notifications grow the sender directory without also growing
            // the separate, unchanged status-receipt queries.
            sendMessage(traffic, "*", `unrelated notification ${i}`, "notify")
          } else {
            insertTaking(stmts, {
              id: `unrelated-receipt-${i}`,
              ballId: "unrelated",
              owner: "@agent/9",
              requester: "@chief",
              ts: now,
            })
          }
        }
      })()
      const busy = cost()
      expect(busy, `read syscalls: owner ${lean}, with unrelated recent traffic ${busy}`).toBeLessThan(
        Math.max(lean, 1) * 1.5,
      )
    } finally {
      db.close()
    }
  })

  // AC1/AC4: full pending must expose absence and zero without letting timestamps
  // replace sequence, or unrelated status/reply messages manufacture attendance.
  it("full pending receipt rejects false matches, preserves zero and selects MAX after sequence", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const ctx = makeContext(db, stmts, "@agent/9")
      insertTaking(stmts, {
        id: "too-early",
        ballId: "subject",
        owner: "@agent/9",
        requester: "@chief",
        ts: now + 100_000,
      })
      insertBallMessage(stmts, { id: "subject", openedAt: now - 10_000 })
      openBall(stmts, { id: "subject", recipient: "@agent/9", openedAt: now - 10_000 })
      const invalid = [
        { column: "kind", value: "broadcast" },
        { column: "type", value: "notify" },
        { column: "sender", value: "@other" },
        { column: "recipient", value: "@other" },
        { column: "ref", value: "other" },
        { column: "ref", value: null },
      ]
      for (const [index, change] of invalid.entries()) {
        const id = `invalid-${index}`
        insertTaking(stmts, { id, ballId: "subject", owner: "@agent/9", requester: "@chief", ts: now + index })
        db.prepare(assertSingleStatement(`UPDATE messages SET ${change.column}=? WHERE id=?`)).run(change.value, id)
      }
      // A generic reply with no status/ref receipt is not attendance.
      db.prepare("UPDATE messages SET type='response', reply='subject' WHERE id='invalid-5'").run()
      const read = () => parseToolJson(handleToolCall(ctx, "tribe.pending", {}, makeOpts()))
      expect(read()).toMatchObject({ count: 1, pending: [{ taking_receipt_at_ms: null }] })
      insertTaking(stmts, { id: "zero", ballId: "subject", owner: "@agent/9", requester: "@chief", ts: 0 })
      expect(read()).toMatchObject({ count: 1, pending: [{ taking_receipt_at_ms: 0 }] })
      insertTaking(stmts, { id: "maximum", ballId: "subject-msg", owner: "@agent/9", requester: "@chief", ts: 12 })
      insertTaking(stmts, { id: "later-sequence", ballId: "subject", owner: "@agent/9", requester: "@chief", ts: 3 })
      expect(read()).toMatchObject({ count: 1, pending: [{ taking_receipt_at_ms: 12 }] })
      // A receipt for one fanout owner cannot attend the other owner's row.
      openBall(stmts, { id: "subject", recipient: "@agent/8", openedAt: now - 10_000 })
      const fleet = parseToolJson(handleToolCall(ctx, "tribe.pending", { all: true }, makeOpts()))
      expect(fleet).toMatchObject({ count: 2 })
      expect(fleet.pending).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ recipient: "@agent/8", taking_receipt_at_ms: null }),
          expect.objectContaining({ recipient: "@agent/9", taking_receipt_at_ms: 12 }),
        ]),
      )
      // Reopened message generations must not inherit an older receipt.
      insertBallMessage(stmts, { id: "replacement", openedAt: now })
      db.prepare(
        "UPDATE pending_request SET message_id='replacement-msg' WHERE request_id='subject' AND recipient='@agent/9'",
      ).run()
      expect(read()).toMatchObject({ count: 1, pending: [{ taking_receipt_at_ms: null }] })
    } finally {
      db.close()
    }
  })

  // A genuine read failure must escape through the existing error path, never
  // become a successful all-null pending projection.
  it("pending row and required receipt query failures remain explicit", () => {
    const { db, stmts } = setup()
    const failure = vi.spyOn(stmts.selectTakingReceiptsForPendingBalls, "all").mockImplementation(() => {
      throw new Error("receipt read unavailable")
    })
    try {
      const pendingFailure = vi.spyOn(stmts.selectPendingForRecipientWithContent, "all").mockImplementation(() => {
        throw new Error("pending rows unavailable")
      })
      try {
        expect(() => handleToolCall(makeContext(db, stmts, "@agent/9"), "tribe.pending", {}, makeOpts())).toThrow(
          "pending rows unavailable",
        )
      } finally {
        pendingFailure.mockRestore()
      }
      openBall(stmts, { id: "subject", recipient: "@agent/9", openedAt: Date.now() })
      expect(() => handleToolCall(makeContext(db, stmts, "@agent/9"), "tribe.pending", {}, makeOpts())).toThrow(
        "receipt read unavailable",
      )
    } finally {
      failure.mockRestore()
      db.close()
    }
  })

  // A second native WAL connection commits between the two reads. The first
  // projection must keep its original snapshot; the next read observes it.
  it("full pending rows and receipt facts share one SQLite read snapshot", () => {
    const { db, stmts } = setup()
    const writer = openDatabase(db.filename)
    const writerStmts = createStatements(writer)
    let interleaving: ReturnType<typeof vi.spyOn> | undefined
    try {
      const now = Date.now()
      insertBallMessage(stmts, { id: "subject", openedAt: now })
      openBall(stmts, { id: "subject", recipient: "@agent/9", openedAt: now })
      const originalRead = stmts.selectPendingForRecipientWithContent.all.bind(
        stmts.selectPendingForRecipientWithContent,
      )
      interleaving = vi.spyOn(stmts.selectPendingForRecipientWithContent, "all").mockImplementationOnce((...args) => {
        const rows = originalRead(...args)
        insertTaking(writerStmts, {
          id: "concurrent",
          ballId: "subject",
          owner: "@agent/9",
          requester: "@chief",
          ts: now,
        })
        return rows
      })
      const ctx = makeContext(db, stmts, "@agent/9")
      const first = parseToolJson(handleToolCall(ctx, "tribe.pending", {}, makeOpts()))
      expect(first).toMatchObject({ count: 1, pending: [{ taking_receipt_at_ms: null }] })
      const next = parseToolJson(handleToolCall(ctx, "tribe.pending", {}, makeOpts()))
      expect(next).toMatchObject({ count: 1, pending: [{ taking_receipt_at_ms: now }] })
    } finally {
      interleaving?.mockRestore()
      writer.close()
      db.close()
    }
  })

  it("cleanupOldData records gc-expired evidence before removing a stale ball", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-agent-2",
        sessionRole: "member",
        initialName: "@agent/2",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      sendMessage(
        ctx,
        "@chief",
        "stale review body",
        "request",
        undefined,
        undefined,
        "direct",
        {
          summary: "stale review summary",
        },
        { request: "stale" },
      )
      sendMessage(
        ctx,
        "@chief",
        "fresh review body",
        "request",
        undefined,
        undefined,
        "direct",
        {
          summary: "fresh review summary",
        },
        { request: "fresh" },
      )
      db.prepare("UPDATE pending_request SET opened_at = ? WHERE request_id = 'stale'").run(now - 8 * DAY)
      db.prepare("UPDATE pending_request SET opened_at = ? WHERE request_id = 'fresh'").run(now - 1 * DAY)

      cleanupOldData(ctx)

      expect(openIds(stmts, "@chief")).toEqual(["fresh"])
      expect(settlementFacts(db)).toEqual([
        expect.objectContaining({
          request_id: "stale",
          recipient: "@chief",
          sender: "@agent/2",
          summary: "stale review summary",
          settlement: "gc-expired",
        }),
      ])
    } finally {
      db.close()
    }
  })

  it("scoped prune deletes only the owner's balls older than the cutoff", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "chief-stale", recipient: "@chief", openedAt: now - 3 * DAY })
      openBall(stmts, { id: "chief-fresh", recipient: "@chief", openedAt: now - 30 * 60 * 1000 }) // 30m
      openBall(stmts, { id: "other-stale", recipient: "@agent/2", openedAt: now - 3 * DAY })

      const res = stmts.gcStalePendingForRecipient.run({ $recipient: "@chief", $cutoff: now - 1 * DAY })

      expect(res.changes).toBe(1) // only chief-stale
      expect(openIds(stmts, "@chief")).toEqual(["chief-fresh"]) // fresh preserved
      expect(openIds(stmts, "@agent/2")).toEqual(["other-stale"]) // other recipient untouched (scoped)
    } finally {
      db.close()
    }
  })

  it("a fresh request/reply ball is never GC'd and still closes on reply", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "live", recipient: "@chief", openedAt: now - 5 * 60 * 1000 }) // 5m old

      // Auto-GC + a scoped prune with a 1d threshold both leave it open.
      cleanupOldData(makeContext(db, stmts))
      stmts.gcStalePendingForRecipient.run({ $recipient: "@chief", $cutoff: now - 1 * DAY })
      expect(openIds(stmts, "@chief")).toEqual(["live"])

      // The normal reply path still closes it.
      stmts.closePendingRequest.run({ $request_id: "live", $recipient: "@chief" })
      expect(openIds(stmts, "@chief")).toEqual([])
    } finally {
      db.close()
    }
  })

  it("explicit close settles the whole fanout:first ball, and only that ball", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "done", recipient: "@chief", openedAt: now })
      openBall(stmts, { id: "keep", recipient: "@chief", openedAt: now })
      openBall(stmts, { id: "done", recipient: "@agent/2", openedAt: now })
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })

      const res = parseToolJson(handleToolCall(ctx, "tribe.pending", { close: "done-msg" }, makeOpts()))

      // 38650 — fanout:'first' is ONE ball with two owners: a close settles the
      // request, so the co-owner's copy is released in the same step (a reply
      // already did this; the close path was the leak).
      expect(res).toMatchObject({ owner: "@chief", request_id: "done", closed: 2 })
      expect(openIds(stmts, "@chief")).toEqual(["keep"])
      expect(openIds(stmts, "@agent/2")).toEqual([])
      expect(settlementFacts(db)).toHaveLength(2)
      expect(settlementFacts(db)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            request_id: "done",
            recipient: "@chief",
            settlement: "manual-close",
            settled_by: "@chief",
          }),
          expect.objectContaining({
            request_id: "done",
            recipient: "@agent/2",
            settlement: "manual-close",
            settled_by: "@chief",
          }),
        ]),
      )
    } finally {
      db.close()
    }
  })

  it("explicit close of a fanout:all ball closes only the closer's row", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "each", recipient: "@chief", openedAt: now, fanout: "all" })
      openBall(stmts, { id: "each", recipient: "@agent/2", openedAt: now, fanout: "all" })
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })

      const res = parseToolJson(handleToolCall(ctx, "tribe.pending", { close: "each-msg" }, makeOpts()))

      expect(res).toMatchObject({ owner: "@chief", request_id: "each", closed: 1 })
      expect(openIds(stmts, "@chief")).toEqual([])
      expect(openIds(stmts, "@agent/2")).toEqual(["each"])
    } finally {
      db.close()
    }
  })

  it("refuses incident close before any batch row settles and names the emitter remedy", () => {
    const { db, stmts } = setup()
    try {
      const emitter = makeContext(db, stmts, "@fleet")
      const owner = makeContext(db, stmts)
      const incident = { emitter: "health-monitor", subject: "@dev/5", condition: "transport-wedged" }
      const incidentId = incidentKey(incident)
      seedLegacyIncidentBall(emitter, "@chief", "transport remains wedged", incident)
      const listed = parseToolJson(handleToolCall(owner, "tribe.pending", {}, makeOpts())) as {
        pending: Array<Record<string, unknown>>
      }
      expect(listed.pending).toEqual([
        expect.objectContaining({
          request_id: incidentId,
          request_kind: "incident",
          expires_at: null,
          status: "active",
        }),
      ])
      const listedAll = parseToolJson(handleToolCall(owner, "tribe.pending", { all: true }, makeOpts())) as {
        pending: Array<Record<string, unknown>>
      }
      expect(listedAll.pending).toEqual([
        expect.objectContaining({
          request_id: incidentId,
          request_kind: "incident",
          expires_at: null,
          status: "active",
        }),
      ])
      openBall(stmts, { id: "ordinary", recipient: "@chief", openedAt: Date.now(), sender: "@agent/2" })

      const batch = parseToolJson(
        handleToolCall(owner, "tribe.pending", { close: ["ordinary", incidentId] }, makeOpts()),
      )
      expect(String(batch.error)).toContain("only the incident emitter can clear it")
      expect(String(batch.error)).toContain("--incident-cleared")
      expect(String(batch.error)).toContain(incidentId)
      expect(openIds(stmts, "@chief")).toEqual([incidentId, "ordinary"])
      expect(settlementFacts(db)).toEqual([])

      const single = parseToolJson(handleToolCall(owner, "tribe.pending", { close: incidentId }, makeOpts()))
      expect(String(single.error)).toContain("--evidence")
      expect(String(single.error)).toContain("--incident-cleared")
      expect(openIds(stmts, "@chief")).toEqual([incidentId, "ordinary"])
      expect(settlementFacts(db)).toEqual([])
    } finally {
      db.close()
    }
  })

  /**
   * @failure An attested incident cannot settle, loses its authenticated actor,
   * or becomes permanently muted after manual settlement (28159).
   * @level l2
   * @consumer Incident owner and dispatcher using tribe.pending.
   */
  it.each(["@dev/owner", "@chief"])("records attested incident clear by %s and preserves recurrence", (actor) => {
    const { db, stmts } = setup()
    try {
      const ownerName = "@dev/owner"
      const owner = makeContext(db, stmts, ownerName)
      const closer = makeContext(db, stmts, actor)
      const emitter = makeContext(db, stmts, "health-monitor")
      registerSession(owner, "pending-gc", () => true, null, process.pid, "push", "/repo", null, null, null, null)
      const opts = makeOpts([
        {
          id: owner.sessionId,
          name: ownerName,
          pid: process.pid,
          cwd: "/repo",
          role: "member",
          claudeSessionId: null,
          registeredAt: Date.now(),
          launchId: null,
          launchParentPid: null,
          transportPids: [process.pid],
          pushTransportPids: [],
        },
      ])
      const incident = { emitter: "health-monitor", subject: "service-a", condition: "red" }
      const id = incidentKey(incident)
      const evidence = "  nightly run-42 at descendant head abc123; no matching red bucket\nrecorded by closer  "
      const raise = (messageId: string) =>
        seedLegacyIncidentBall(emitter, ownerName, "red observed", incident, { messageId })
      const first = raise("28159-first")
      openBall(stmts, { id: "keep-ordinary", recipient: ownerName, openedAt: Date.now() })
      for (const close_evidence of [undefined, " \n\t "]) {
        const refused = parseToolJson(
          handleToolCall(closer, "tribe.pending", { owner: ownerName, close: id, close_evidence }, opts),
        )
        expect(typeof refused.error).toBe("string")
        expect(openIds(stmts, ownerName)).toEqual([id, "keep-ordinary"])
        expect(settlementFacts(db)).toEqual([])
      }
      const unauthorized = parseToolJson(
        handleToolCall(emitter, "tribe.pending", { owner: ownerName, close: id, close_evidence: evidence }, opts),
      )
      expect(typeof unauthorized.error).toBe("string")
      expect(openIds(stmts, ownerName)).toEqual([id, "keep-ordinary"])
      const result = parseToolJson(
        handleToolCall(closer, "tribe.pending", { owner: ownerName, close: id, close_evidence: evidence }, opts),
      )
      expect(result).toMatchObject({ owner: ownerName, request_id: id, closed: 1 })
      expect(openIds(stmts, ownerName)).toEqual(["keep-ordinary"])
      expect(settlementFacts(db)).toEqual([
        expect.objectContaining({
          schema_version: 1,
          request_id: id,
          recipient: ownerName,
          sender: "health-monitor",
          message_id: first.id,
          settlement: "manual-close",
          settled_by: actor,
          close_evidence: evidence,
        }),
      ])
      expect(raise("28159-first").id).toBe(first.id)
      expect(openIds(stmts, ownerName)).toEqual(["keep-ordinary"])
      const fresh = raise("28159-fresh")
      expect(openIds(stmts, ownerName)).toEqual(["keep-ordinary", id])
      expect(stmts.selectPendingSettlementForRecipient.get({ $request_id: id, $recipient: ownerName })).toMatchObject({
        message_id: fresh.id,
      })
      expect(settlementFacts(db)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  /** @failure A journal error releases incident custody without evidence. @level l2 @consumer tribe.pending. */
  it("rolls back attested incident clear when the settlement journal fails", () => {
    const { db, stmts } = setup()
    try {
      const owner = makeContext(db, stmts)
      const emitter = makeContext(db, stmts, "health-monitor")
      const incident = { emitter: "health-monitor", subject: "service-b", condition: "red" }
      const id = incidentKey(incident)
      seedLegacyIncidentBall(emitter, "@chief", "red observed", incident)
      db.exec(
        "CREATE TRIGGER fail_settlement BEFORE INSERT ON messages WHEN NEW.type = 'event.ball.settled' BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END",
      )
      expect(() =>
        handleToolCall(owner, "tribe.pending", { close: id, close_evidence: "qualified clear" }, makeOpts()),
      ).toThrow("journal unavailable")
      expect(openIds(stmts, "@chief")).toEqual([id])
      expect(settlementFacts(db)).toEqual([])
    } finally {
      db.close()
    }
  })

  it("owner response+reply on an incident-keyed ball leaves it open (27123)", () => {
    const { db, stmts } = setup()
    try {
      const emitter = makeContext(db, stmts, "@fleet")
      const owner = makeContext(db, stmts)
      registerSession(emitter, "pending-gc", () => true, null, 2001, "push", "/repo", null, "claude", null, null)
      registerSession(owner, "pending-gc", () => true, null, 2002, "push", "/repo", null, "claude", null, null)
      db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
        `sid-${emitter.sessionId}`,
        emitter.sessionId,
      )
      db.prepare("UPDATE sessions SET identity_sid = ?, identity_gen = 1 WHERE id = ?").run(
        `sid-${owner.sessionId}`,
        owner.sessionId,
      )
      const incident = { emitter: "quota-wall", subject: "xai bjorn@stabell.org 7d", condition: "warn" }
      const incidentId = incidentKey(incident)
      seedLegacyIncidentBall(emitter, "@chief", "xai weekly at 90%", incident)

      const reply = sendMessage(
        owner,
        "@fleet",
        "working the warn",
        "response",
        undefined,
        undefined,
        "direct",
        { summary: "working the warn" },
        { reply: incidentId },
      )
      expect(reply.tracker).toEqual({ request_id: incidentId, closed: 0 })
      expect(openIds(stmts, "@chief")).toEqual([incidentId])
      expect(settlementFacts(db)).toEqual([])

      const opts = makeOpts([
        {
          id: owner.sessionId,
          name: "@chief",
          pid: process.pid,
          cwd: "/repo",
          role: "member",
          claudeSessionId: null,
          registeredAt: Date.now(),
          launchId: null,
          launchParentPid: null,
          transportPids: [process.pid],
          pushTransportPids: [],
        },
        {
          id: emitter.sessionId,
          name: "@fleet",
          pid: process.pid,
          cwd: "/repo",
          role: "member",
          claudeSessionId: null,
          registeredAt: Date.now(),
          launchId: null,
          launchParentPid: null,
          transportPids: [process.pid],
          pushTransportPids: [],
        },
      ])
      const jsonReply = parseToolJson(
        handleToolCall(
          owner,
          "tribe.send",
          {
            to: "@fleet",
            message: "still working the warn",
            type: "response",
            reply: incidentId,
            summary: "still working the warn",
          },
          opts,
        ),
      )
      expect(jsonReply.sent).toBe(true)
      expect(jsonReply.reply_close_failed).toBeUndefined()
      expect(jsonReply.tracker).toEqual(expect.objectContaining({ request_id: incidentId, closed: 0 }))
      expect(String(jsonReply.warning)).toContain("--incident-cleared")
      expect(String((jsonReply.tracker as { cause?: string }).cause)).toContain("--incident-cleared")
      expect(openIds(stmts, "@chief")).toEqual([incidentId])

      const close = parseToolJson(handleToolCall(owner, "tribe.pending", { close: incidentId }, opts))
      expect(String(close.error)).toContain("--incident-cleared")
      expect(openIds(stmts, "@chief")).toEqual([incidentId])

      const cleared = clearLegacyIncidentBall(emitter, incident)
      expect(cleared.tracker?.closed).toBe(1)
      expect(openIds(stmts, "@chief")).toEqual([])
    } finally {
      db.close()
    }
  })

  it("closes an ordinary request whose explicit id has the same three-part spelling as an incident key", () => {
    const { db, stmts } = setup()
    try {
      const owner = makeContext(db, stmts)
      const requestId = "bay-handoff-ready:v1:0123456789abcdef0123"
      openBall(stmts, { id: requestId, recipient: "@chief", openedAt: Date.now(), sender: "@yrd" })

      const closed = parseToolJson(handleToolCall(owner, "tribe.pending", { close: requestId }, makeOpts()))

      expect(closed).toMatchObject({ owner: "@chief", request_id: requestId, closed: 1 })
      expect(openIds(stmts, "@chief")).toEqual([])
    } finally {
      db.close()
    }
  })

  it("records sender-withdrawn when the sender closes another persona's ball", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "withdraw", recipient: "@chief", openedAt: now, sender: "@agent/2" })
      const sender = createTribeContext({
        db,
        stmts,
        sessionId: "sess-agent-2",
        sessionRole: "member",
        initialName: "@agent/2",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })

      const result = parseToolJson(
        handleToolCall(sender, "tribe.pending", { owner: "@chief", close: "withdraw-msg" }, makeOpts()),
      )

      expect(result).toMatchObject({ owner: "@chief", request_id: "withdraw", closed: 1 })
      expect(settlementFacts(db)).toEqual([
        expect.objectContaining({
          request_id: "withdraw",
          recipient: "@chief",
          sender: "@agent/2",
          settlement: "sender-withdrawn",
          settled_by: "@agent/2",
        }),
      ])
    } finally {
      db.close()
    }
  })

  it("records gc-expired evidence for every scoped prune without touching another owner", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "chief-stale", recipient: "@chief", openedAt: now - 3 * DAY, sender: "@agent/2" })
      openBall(stmts, { id: "chief-fresh", recipient: "@chief", openedAt: now, sender: "@agent/2" })
      openBall(stmts, { id: "other-stale", recipient: "@agent/3", openedAt: now - 3 * DAY, sender: "@agent/2" })
      const chief = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })

      const result = parseToolJson(handleToolCall(chief, "tribe.pending", { prune: true, stale_ms: DAY }, makeOpts()))

      expect(result).toMatchObject({ owner: "@chief", pruned: 1 })
      expect(openIds(stmts, "@chief")).toEqual(["chief-fresh"])
      expect(openIds(stmts, "@agent/3")).toEqual(["other-stale"])
      expect(settlementFacts(db)).toEqual([
        expect.objectContaining({
          request_id: "chief-stale",
          recipient: "@chief",
          sender: "@agent/2",
          settlement: "gc-expired",
          settled_by: "@chief",
        }),
      ])
    } finally {
      db.close()
    }
  })

  it("refuses public prune from a third persona before mutation and journals only the attempt", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "chief-stale", recipient: "@chief", openedAt: now - 3 * DAY, sender: "@agent/2" })
      const thirdPersona = makeContext(db, stmts, "@agent/9")

      const result = parseToolJson(
        handleToolCall(thirdPersona, "tribe.pending", { owner: "@chief", prune: true, stale_ms: DAY }, makeOpts()),
      )

      expect(result).toMatchObject({
        refusal: { kind: "pending-prune-caller-unauthorized", caller: "@agent/9", owner: "@chief" },
        refusal_event_id: expect.any(String),
      })
      expect(String(result.error)).toContain("Public prune is owner-only")
      expect(openIds(stmts, "@chief")).toEqual(["chief-stale"])
      expect(settlementFacts(db)).toEqual([])
      const event = db
        .prepare("SELECT id, kind, content FROM messages WHERE type = 'event.ball.prune-refused'")
        .get() as { id: string; kind: string; content: string }
      expect(event.id).toBe(result.refusal_event_id)
      expect(event.kind).toBe("event")
      expect(JSON.parse(event.content)).toMatchObject({
        reason: "caller-not-owner",
        caller: "@agent/9",
        owner: "@chief",
        pending_mutation: "none",
      })
    } finally {
      db.close()
    }
  })

  it("explicit close miss warns with every open ball owned by the target", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "still-open", recipient: "@chief", openedAt: now, sender: "@agent/2" })
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })

      const res = parseToolJson(handleToolCall(ctx, "tribe.pending", { close: "missing" }, makeOpts()))

      expect(res).toMatchObject({ owner: "@chief", request_id: "missing", closed: 0 })
      expect(res.warning).toContain("closed 0")
      expect(res.warning).toContain("still-open")
      expect(res.warning).toContain("still-open-msg")
      expect(openIds(stmts, "@chief")).toEqual(["still-open"])
    } finally {
      db.close()
    }
  })

  it("keeps deadline-passed balls loud in close-miss warnings", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, {
        id: "deadline-passed",
        recipient: "@chief",
        openedAt: now - 60_000,
        expiresAt: now - 1,
        sender: "@agent/2",
      })
      openBall(stmts, {
        id: "still-owned",
        recipient: "@chief",
        openedAt: now - 60_000,
        expiresAt: now + 60_000,
        sender: "@agent/2",
      })
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })

      const res = parseToolJson(handleToolCall(ctx, "tribe.pending", { close: "missing" }, makeOpts()))
      const warning = String(res.warning)

      expect(warning.match(/\(message/gu)).toHaveLength(2)
      expect(warning).toContain("still-owned")
      expect(warning).toContain("deadline-passed")
      expect(warning).toContain("declared deadline passed, still open")
    } finally {
      db.close()
    }
  })

  it("records expiry at the daemon boundary without releasing ownership", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, {
        id: "expired-at-boundary",
        recipient: "@chief",
        openedAt: now - 60_000,
        expiresAt: now - 1,
        sender: "@agent/2",
      })
      openBall(stmts, {
        id: "still-owned-at-boundary",
        recipient: "@chief",
        openedAt: now - 60_000,
        expiresAt: now + 60_000,
        sender: "@agent/2",
      })
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })

      const result = parseToolJson(handleToolCall(ctx, "tribe.pending", {}, makeOpts()))

      expect(result.pending).toEqual([
        expect.objectContaining({ request_id: "expired-at-boundary", status: "expired" }),
        expect.objectContaining({ request_id: "still-owned-at-boundary", status: "active" }),
      ])
      expect(openIds(stmts, "@chief")).toEqual(["expired-at-boundary", "still-owned-at-boundary"])
    } finally {
      db.close()
    }
  })

  it("legacy deadline-stage dedup claims age out even while their source ball is open", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      openBall(stmts, { id: "still-open", recipient: "@chief", openedAt: now })
      stmts.claimDedup.run({
        $key: "ball-deadline:still-open:expired",
        $session_id: "still-open-msg",
        $ts: now - 2 * DAY,
      })

      cleanupOldData(makeContext(db, stmts))

      const row = db.prepare("SELECT COUNT(*) AS count FROM dedup WHERE key LIKE 'ball-deadline:%'").get() as {
        count: number
      }
      expect(row.count).toBe(0)
      expect(openIds(stmts, "@chief")).toEqual(["still-open"])
    } finally {
      db.close()
    }
  })

  it("all-owner projection catches obligations that an empty caller sample misses", () => {
    const { db, stmts } = setup()
    try {
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      const first = sendMessage(
        ctx,
        "@agent/2",
        "Review the immutable carrier before execute resumes",
        "notify",
        undefined,
        undefined,
        "direct",
        { summary: "review immutable carrier" },
        { request: "req-agent-2" },
      )
      const second = sendMessage(
        ctx,
        "@ci",
        "Run the focused acceptance gate",
        "notify",
        undefined,
        undefined,
        "direct",
        { summary: "focused acceptance gate" },
        { request: "req-ci" },
      )
      db.prepare("UPDATE pending_request SET opened_at = $opened_at WHERE request_id = $request_id").run({
        $opened_at: Date.now() - 3 * 60 * 60 * 1000,
        $request_id: "req-ci",
      })

      const caller = parseToolJson(handleToolCall(ctx, "tribe.pending", {}, makeOpts()))
      const all = parseToolJson(handleToolCall(ctx, "tribe.pending", { all: true }, makeOpts())) as {
        all?: boolean
        count?: number
        owner_count?: number
        oldest_age_ms?: number
        owners?: Array<{
          owner: string
          count: number
          oldest_age_ms: number
          pending: Array<{
            request_id: string
            recipient: string
            sender: string
            message_id: string
            summary: string | null
          }>
        }>
      }

      expect(caller).toMatchObject({ owner: "@chief", pending: [], count: 0 })
      expect(all.all).toBe(true)
      expect(all.count).toBe(2)
      expect(all.owner_count).toBe(2)
      expect(all.oldest_age_ms).toBeGreaterThanOrEqual(3 * 60 * 60 * 1000)
      expect(all.owners).toEqual([
        {
          owner: "@agent/2",
          count: 1,
          oldest_age_ms: expect.any(Number),
          pending: [
            expect.objectContaining({
              request_id: "req-agent-2",
              recipient: "@agent/2",
              sender: "@chief",
              message_id: first.id,
              summary: "review immutable carrier",
            }),
          ],
        },
        {
          owner: "@ci",
          count: 1,
          oldest_age_ms: expect.any(Number),
          pending: [
            expect.objectContaining({
              request_id: "req-ci",
              recipient: "@ci",
              sender: "@chief",
              message_id: second.id,
              summary: "focused acceptance gate",
            }),
          ],
        },
      ])
    } finally {
      db.close()
    }
  })

  it("projects PID-aware answer capability onto flat and grouped pending rows", () => {
    const { db, stmts } = setup()
    try {
      const ctx = makeContext(db, stmts)
      const live = makeContext(db, stmts, "@agent/live")
      const disconnected = makeContext(db, stmts, "@agent/disconnected")
      registerSession(live, PROJECT_ID, () => false, null, process.pid, "pull", "/repo", null, "codex")
      registerSession(disconnected, PROJECT_ID, () => false, null, 999_999_999, "pull", "/repo", null, "codex")
      // One shared timestamp for all three balls: the assertion below (line
      // ~599) requires the flat `all.pending` list — sorted by status, then
      // opened_at, then request_id — to equal the owner-grouped
      // `all.owners.flatMap(...)` list — sorted by owner name, then within
      // each owner by the same tiebreak. With one ball per owner and matching
      // status, that equality only holds when opened_at ties across all
      // three, which only the request_id tiebreak then resolves identically
      // in both orderings (both alphabetize to disconnected, live, unknown).
      // A fresh `Date.now()` per loop iteration made that tie a race: under
      // scheduler contention (e.g. other test files' real-daemon spawns
      // competing for CPU in a full-suite run) the three calls could land on
      // different milliseconds, breaking the tie and reordering the flat list
      // by real open time while the grouped list stayed alphabetical —
      // reproduced both by forcing a millisecond gap and, unforced, in an
      // isolated daemon-package run (@km/tribe/ci-red-pending-ball-gc).
      const openedAt = Date.now() - 1_000
      for (const [id, recipient] of [
        ["req-live", "@agent/live"],
        ["req-disconnected", "@agent/disconnected"],
        ["req-unknown", "@agent/unknown"],
      ] as const) {
        openBall(stmts, { id, recipient, openedAt })
      }
      const active: ActiveSessionInfo[] = [
        {
          id: live.sessionId,
          name: "@agent/live",
          pid: process.pid,
          cwd: "/repo",
          role: "member",
          claudeSessionId: null,
          registeredAt: Date.now(),
          launchId: null,
          launchParentPid: null,
          transportPids: [process.pid],
          pushTransportPids: [],
        },
      ]

      const all = parseToolJson(handleToolCall(ctx, "tribe.pending", { all: true }, makeOpts(active))) as {
        pending: Array<Record<string, unknown>>
        owners: Array<{ owner: string; pending: Array<Record<string, unknown>> }>
      }
      const byOwner = new Map(all.pending.map((row) => [row.recipient, row]))
      // @agent/live has a PID-live transport but registered no mailbox
      // authority, so nothing can read its mailbox: not able to answer, in the
      // same field (24664 folds 24576 in). The transport facts stay live.
      expect(byOwner.get("@agent/live")).toMatchObject({
        owner_transport_registered: true,
        owner_transport_state: "connected",
        owner_state: "live",
        owner_answer_capability: "not-observed",
        owner_transport_reason: "mailbox-read-unavailable",
        owner_last_mailbox_read_age_ms: null,
        owner_transport_observed_at: expect.any(String),
      })
      expect(byOwner.get("@agent/disconnected")).toMatchObject({
        owner_transport_registered: false,
        owner_transport_state: "disconnected",
        owner_state: "unknown",
        owner_answer_capability: "not-observed",
        owner_transport_reason: "owner-unknown-no-transport",
        owner_last_mailbox_read_age_ms: null,
      })
      expect(byOwner.get("@agent/unknown")).toMatchObject({
        owner_transport_registered: false,
        owner_transport_state: "disconnected",
        owner_state: "unknown",
        owner_answer_capability: "not-observed",
        owner_transport_reason: "no-session-record",
        owner_last_mailbox_read_age_ms: null,
      })
      expect(all.owners.flatMap((owner) => owner.pending)).toEqual(all.pending)
    } finally {
      db.close()
    }
  })

  it("keeps expired balls loud in live projections and retains an explicit durable outcome", () => {
    const { db, stmts } = setup()
    // The actionable-response SLA projection is opt-in via TRIBE_SLA_ROLE; name
    // @chief so tribe.health() surfaces the @chief open-ball count below.
    const savedSlaRole = process.env.TRIBE_SLA_ROLE
    process.env.TRIBE_SLA_ROLE = "@chief"
    try {
      const now = Date.now()
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      openBall(stmts, {
        id: "expired-review",
        recipient: "@chief",
        openedAt: now - 11 * 60_000,
        expiresAt: now - 1,
      })
      openBall(stmts, {
        id: "active-review",
        recipient: "@chief",
        openedAt: now - 60 * 60_000,
        expiresAt: now + 9 * 60_000,
      })

      const pending = parseToolJson(handleToolCall(ctx, "tribe.pending", {}, makeOpts())) as {
        pending: Array<{ request_id: string; status: string }>
      }
      const expired = parseToolJson(pendingExpiredRead(ctx, makeOpts())) as {
        expired: boolean
        pending: Array<{ request_id: string; settlement: string; settled_at: string }>
      }
      const attention = readAttentionProjection(ctx, "@chief", now, 0, makeOpts()).attention
      const health = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as {
        pending_balls?: { count: number }
        cadence?: {
          open_balls: { count: number }
          role_actionable_response: { open: { count: number } }
        }
      }

      expect(pending.pending).toEqual([
        expect.objectContaining({ request_id: "expired-review", status: "expired" }),
        expect.objectContaining({ request_id: "active-review", status: "active" }),
      ])
      expect(expired.expired).toBe(true)
      expect(expired.pending).toEqual([
        expect.objectContaining({
          request_id: "expired-review",
          status: "expired",
          settlement: null,
          settled_at: null,
        }),
      ])

      const archiveCutoff = Date.now() + 1_000
      stmts.archiveExpiredMessages.run({ $cutoff: archiveCutoff, $archived_at: archiveCutoff })
      stmts.deleteExpiredMessages.run({ $cutoff: archiveCutoff })
      const archived = parseToolJson(pendingExpiredRead(ctx, makeOpts(), { all: true })) as {
        pending: Array<{ request_id: string; settlement: string }>
        owners: Array<{ owner: string; pending: Array<{ request_id: string; settlement: string }> }>
      }
      expect(archived.pending).toEqual([
        expect.objectContaining({ request_id: "expired-review", status: "expired", settlement: null }),
      ])
      expect(archived.owners).toEqual([
        expect.objectContaining({
          owner: "@chief",
          pending: [expect.objectContaining({ request_id: "expired-review", status: "expired", settlement: null })],
        }),
      ])
      expect(attention.pending_balls).toEqual([
        expect.objectContaining({ request_id: "expired-review", status: "expired" }),
        expect.objectContaining({ request_id: "active-review", status: "active" }),
      ])
      expect(health.pending_balls?.count).toBe(2)
      expect(health.cadence?.open_balls.count).toBe(2)
      expect(health.cadence?.role_actionable_response.open.count).toBe(2)
    } finally {
      db.close()
      if (savedSlaRole === undefined) delete process.env.TRIBE_SLA_ROLE
      else process.env.TRIBE_SLA_ROLE = savedSlaRole
    }
  })

  it("derives every non-reply settlement reason and excludes a later answer", () => {
    const { db, stmts } = setup()
    try {
      const sender = makeContext(db, stmts, "@agent/2")
      const chief = makeContext(db, stmts)
      const track = (requestId: string, summary: string) =>
        sendMessage(
          sender,
          "@chief",
          summary,
          "request",
          undefined,
          undefined,
          "direct",
          { summary },
          {
            request: requestId,
          },
        )

      track("manual", "manually closed review")
      handleToolCall(chief, "tribe.pending", { close: "manual" }, makeOpts())

      track("withdrawn", "withdrawn by sender")
      handleToolCall(sender, "tribe.pending", { owner: "@chief", close: "withdrawn" }, makeOpts())

      track("gc", "never answered before retention")
      db.prepare("UPDATE pending_request SET opened_at = ? WHERE request_id = 'gc'").run(Date.now() - 8 * DAY)
      cleanupOldData(sender)

      const incident = { emitter: "test-monitor", subject: "yrd-runner", condition: "absent" }
      seedLegacyIncidentBall(sender, "@chief", "runner absent", incident)
      clearLegacyIncidentBall(sender, incident)

      track("late-answer", "answered after deadline")
      db.prepare("UPDATE pending_request SET expires_at = ? WHERE request_id = 'late-answer'").run(Date.now() - 1)
      pendingExpiredRead(chief, makeOpts())
      sendMessage(
        chief,
        "@agent/2",
        "late but valid",
        "response",
        undefined,
        undefined,
        "direct",
        {},
        {
          reply: "late-answer",
        },
      )

      const archiveCutoff = Date.now() + 1_000
      stmts.archiveExpiredMessages.run({ $cutoff: archiveCutoff, $archived_at: archiveCutoff })
      stmts.deleteExpiredMessages.run({ $cutoff: archiveCutoff })

      // 33650: no live rows must not hide journal-backed historical outcomes.
      expect(parseToolJson(handleToolCall(chief, "tribe.pending", { all: true }, makeOpts()))).toMatchObject({
        count: 0,
        pending: [],
      })
      const outcomes = parseToolJson(pendingExpiredRead(chief, makeOpts(), { all: true })) as {
        pending: Array<{ request_id: string; settlement: string | null; status: string }>
      }

      expect(outcomes.pending).toHaveLength(4)
      expect(outcomes.pending).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ request_id: "manual", status: "unanswered", settlement: "manual-close" }),
          expect.objectContaining({
            request_id: "withdrawn",
            status: "unanswered",
            settlement: "sender-withdrawn",
          }),
          expect.objectContaining({ request_id: "gc", status: "unanswered", settlement: "gc-expired" }),
          expect.objectContaining({
            request_id: "test-monitor:yrd-runner:absent",
            status: "unanswered",
            settlement: "incident-cleared",
          }),
        ]),
      )
      expect(outcomes.pending).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ request_id: "late-answer" })]),
      )
    } finally {
      db.close()
    }
  })

  it("archives request and reply correlation so answered remains distinct from expired", () => {
    const { db, stmts } = setup()
    try {
      const chief = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      const agent = createTribeContext({
        db,
        stmts,
        sessionId: "sess-agent",
        sessionRole: "member",
        initialName: "@agent/8",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      sendMessage(
        chief,
        "@agent/8",
        "answer before archival",
        "query",
        undefined,
        undefined,
        "direct",
        {},
        {
          request: "answered-before-archive",
        },
      )
      sendMessage(
        agent,
        "@chief",
        "answered",
        "response",
        undefined,
        undefined,
        "direct",
        {},
        {
          reply: "answered-before-archive",
        },
      )

      const archiveCutoff = Date.now() + 1_000
      stmts.archiveExpiredMessages.run({ $cutoff: archiveCutoff, $archived_at: archiveCutoff })
      stmts.deleteExpiredMessages.run({ $cutoff: archiveCutoff })

      expect(
        db.prepare("SELECT type, request, reply FROM messages_archive ORDER BY seq").all() as Array<{
          type: string
          request: string | null
          reply: string | null
        }>,
      ).toEqual([
        { type: "query", request: "answered-before-archive", reply: null },
        { type: "response", request: null, reply: "answered-before-archive" },
        { type: "event.ball.settled", request: null, reply: null },
      ])
    } finally {
      db.close()
    }
  })

  it("keeps journal identity and computes historical oldest age from openings, not settlement order", () => {
    const { db, stmts } = setup()
    try {
      const now = Date.now()
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      const fact = {
        schema_version: 1,
        request_id: "same-payload-distinct-events",
        recipient: "@chief",
        sender: "@sender",
        opened_at: now - 60 * 60_000,
        expires_at: now - 30 * 60_000,
        message_id: "same-payload-message",
        fanout: "first",
        summary: null,
        settlement: "expired",
        settled_at: now - 1_000,
      }
      logEvent(ctx, "ball.expired", undefined, fact, { sender: "daemon", ref: fact.request_id, ts: now - 1_000 })
      logEvent(ctx, "ball.expired", undefined, fact, { sender: "daemon", ref: fact.request_id, ts: now - 1_000 })
      logEvent(
        ctx,
        "ball.expired",
        undefined,
        {
          ...fact,
          request_id: "older-opening-later-settlement",
          opened_at: now - 2 * 60 * 60_000,
          message_id: "older-opening-message",
          settled_at: now,
        },
        { sender: "daemon", ref: "older-opening-later-settlement", ts: now },
      )

      const expired = parseToolJson(pendingExpiredRead(ctx, makeOpts(), { all: true })) as {
        count: number
        pending: Array<{ request_id: string; status: string; settlement: string | null }>
        owners: Array<{ owner: string; oldest_age_ms: number }>
      }
      // Journal identity stays in the journal; the VIEW shows one obligation
      // per (request_id, recipient) with duplicate generations disclosed via
      // superseded_count (the expired-view-collapse contract) — while the
      // owner's oldest age still derives from the earliest OPENING.
      expect(expired.count).toBe(2)
      expect(expired.pending).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            request_id: "same-payload-distinct-events",
            status: "unanswered",
            settlement: null,
            superseded_count: 1,
          }),
        ]),
      )
      expect(expired.owners).toEqual([
        expect.objectContaining({ owner: "@chief", oldest_age_ms: expect.closeTo(2 * 60 * 60_000, -3) }),
      ])
    } finally {
      db.close()
    }
  })

  it("fails loud when an expiry journal fact cannot be replayed", () => {
    const { db, stmts } = setup()
    try {
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      logEvent(ctx, "ball.expired", undefined, { request_id: "missing-evidence" }, { sender: "daemon" })

      expect(() => pendingExpiredRead(ctx, makeOpts())).toThrow(/invalid ball expiry fact.*missing-evidence/i)
    } finally {
      db.close()
    }
  })

  it("tribe.health retains compact owner aggregates and a complete per-request custody projection", () => {
    const { db, stmts } = setup()
    try {
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      openBall(stmts, {
        id: "stale-agent-8",
        recipient: "@agent/8",
        openedAt: Date.now() - 2 * 60 * 60 * 1000 - 1,
      })
      openBall(stmts, { id: "fresh-ci", recipient: "@ci", openedAt: Date.now() - 60_000 })
      for (let index = 0; index < 200; index += 1) {
        openBall(stmts, {
          id: `bulk-${String(index).padStart(3, "0")}`,
          recipient: "@agent/8",
          openedAt: Date.now() - 60_000,
        })
      }

      const health = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as {
        issues?: string[]
        pending_balls?: {
          count: number
          owner_count: number
          owners: Array<{ owner: string; count: number; oldest_age_ms: number; pending?: unknown }>
          stale: { count: number; owner_count: number; oldest_age_ms: number }
          requests: { count: number; owners: Array<{ count: number; pending: Array<{ request_id: string }> }> }
        }
      }

      expect(health.pending_balls).toMatchObject({
        count: 202,
        owner_count: 2,
        stale: { count: 1, owner_count: 1, oldest_age_ms: expect.any(Number) },
      })
      expect(health.pending_balls?.owners).toEqual([
        {
          owner: "@agent/8",
          count: 201,
          oldest_age_ms: expect.any(Number),
          oldest_deadline_at_ms: null,
          oldest_taking_receipt_at_ms: null,
          owed_count: 201,
        },
        {
          owner: "@ci",
          count: 1,
          oldest_age_ms: expect.any(Number),
          oldest_deadline_at_ms: null,
          oldest_taking_receipt_at_ms: null,
          owed_count: 1,
        },
      ])
      expect(health.pending_balls?.owners.every((owner) => owner.pending === undefined)).toBe(true)
      expect(health.issues).toEqual([expect.stringMatching(/1 stale pending ball.*1 owner.*remains open and owned/i)])
      // CTO-approved #22798 contract: the request projection is complete even
      // when the fleet has more than an attention preview's ten obligations.
      expect(health.pending_balls?.requests.count).toBe(202)
      expect(health.pending_balls?.requests.owners.map((owner) => owner.pending.length)).toEqual([201, 1])
      expect(
        health.pending_balls?.requests.owners.flatMap((owner) => owner.pending).map((ball) => ball.request_id),
      ).toContain("bulk-199")
    } finally {
      db.close()
    }
  })

  it("tribe.health reports an incomplete request projection instead of throwing the page away", () => {
    const { db, stmts } = setup()
    try {
      openBall(stmts, { id: "kept", recipient: "@agent/8", openedAt: Date.now() - 60_000 })
      openBall(stmts, { id: "dropped", recipient: "@agent/9", openedAt: Date.now() - 60_000 })
      // Simulate a projection that loses a row the tracker still holds: the
      // fleet count it reports is smaller than the stored open-ball set.
      const lossyStmts = {
        ...stmts,
        selectAllPendingRequests: {
          all: () => (stmts.selectAllPendingRequests.all() as unknown[]).slice(0, 1),
        },
      } as typeof stmts
      const ctx = createTribeContext({
        db,
        stmts: lossyStmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      const health = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as {
        issues?: string[]
        pending_balls?: { count: number; requests: { count: number } }
      }
      // @failure A projection that silently loses a row reports a smaller, wrong fleet.
      expect(health.pending_balls?.count).toBe(1)
      expect(health.pending_balls?.requests.count).toBe(1)
      expect(health.issues).toContainEqual(expect.stringMatching(/projection_incomplete.*expected 2.*projected 1/))
    } finally {
      db.close()
    }
  })

  it("tribe.health keeps a measured zero and names an unavailable stored count", () => {
    const { db, stmts } = setup()
    try {
      // A real COUNT of 0 is a measured empty queue, not missing evidence.
      const emptyCtx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-empty",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      const empty = parseToolJson(handleToolCall(emptyCtx, "tribe.health", {}, makeOpts())) as { issues?: string[] }
      expect(empty.issues ?? []).not.toContainEqual(expect.stringContaining("projection_incomplete"))

      openBall(stmts, { id: "kept", recipient: "@agent/8", openedAt: Date.now() - 60_000 })
      const blindStmts = {
        ...stmts,
        countPendingRequests: { get: () => undefined },
      } as typeof stmts
      const blindCtx = createTribeContext({
        db,
        stmts: blindStmts,
        sessionId: "sess-blind",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      const blind = parseToolJson(handleToolCall(blindCtx, "tribe.health", {}, makeOpts())) as {
        issues?: string[]
        pending_balls?: { count: number }
      }
      // @failure A missing count reads as a measured empty queue.
      expect(blind.pending_balls?.count).toBe(1)
      expect(blind.issues).toContainEqual(
        expect.stringMatching(/projection_incomplete.*count unavailable.*projected 1/),
      )
    } finally {
      db.close()
    }
  })

  /**
   * @failure The owner summary's deadline/receipt evidence is read off a
   * different ball than the one its age reports, a receipt is not seen, or
   * an incident replaces the oldest ordinary request (27735).
   * @level l0 @consumer tribe.health pending_balls owner summaries (27440/27735)
   */
  it("27440 binds the owner summary deadline and TAKING receipt to the OLDEST owned ball", () => {
    const { db, stmts } = setup()
    try {
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      const now = Date.now()
      const olderOpenedAt = now - 30 * 60_000
      const olderDeadline = now + 10 * 60_000
      const newerOpenedAt = now - 60_000
      const newerDeadline = now + 99 * 60_000
      // The ball's originating message is the sequence a TAKING receipt must postdate.
      insertBallMessage(stmts, { id: "older", openedAt: olderOpenedAt })
      insertBallMessage(stmts, { id: "newer", openedAt: newerOpenedAt })
      openBall(stmts, { id: "older", recipient: "@agent/9", openedAt: olderOpenedAt, expiresAt: olderDeadline })
      openBall(stmts, { id: "newer", recipient: "@agent/9", openedAt: newerOpenedAt, expiresAt: newerDeadline })
      // A receipt on the YOUNGER ball must never become the oldest ball's receipt.
      insertTaking(stmts, {
        id: "taking-newer",
        ballId: "newer",
        owner: "@agent/9",
        requester: "@chief",
        ts: now - 30_000,
      })

      const health = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as {
        pending_balls?: {
          owners: Array<{
            owner: string
            count: number
            oldest_age_ms: number
            oldest_deadline_at_ms: number | null
            oldest_taking_receipt_at_ms: number | null
          }>
        }
      }

      expect(health.pending_balls?.owners).toEqual([
        {
          owner: "@agent/9",
          count: 2,
          oldest_age_ms: expect.any(Number),
          oldest_deadline_at_ms: olderDeadline,
          oldest_taking_receipt_at_ms: null,
          // 31092: the taken younger ball's due is ahead, so only the untaken older one is owed.
          owed_count: 1,
        },
      ])

      // 27735: add an older emitter-owned incident through the real send path.
      // The original 27440 coverage had only ordinary requests, so it could
      // never catch an all-kind summary being used as request obligation age.
      const emitter = makeContext(db, stmts, "@agent/monitor")
      const incident = { emitter: "test-monitor", subject: "@agent/9", condition: "dark-work" }
      const incidentId = incidentKey(incident)
      seedLegacyIncidentBall(emitter, "@agent/9", "old condition remains", incident)
      db.prepare("UPDATE pending_request SET opened_at = ? WHERE request_id = ? AND recipient = ?").run(
        now - 60 * 60_000,
        incidentId,
        "@agent/9",
      )

      type OwnerSummary = {
        owner: string
        count: number
        oldest_age_ms: number
        oldest_deadline_at_ms: number | null
        oldest_taking_receipt_at_ms: number | null
        owed_count: number
      }
      type HealthSummary = {
        pending_balls: {
          count: number
          owner_count: number
          oldest_age_ms: number
          owners: OwnerSummary[]
          requests: { count: number; owner_count: number; oldest_age_ms: number; owners: OwnerSummary[] }
        }
      }
      const mixed = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as HealthSummary
      expect(mixed.pending_balls).toMatchObject({
        count: 3,
        owner_count: 1,
        owners: [
          {
            owner: "@agent/9",
            count: 3,
            oldest_deadline_at_ms: null,
            oldest_taking_receipt_at_ms: null,
            owed_count: 2,
          },
        ],
        requests: {
          count: 2,
          owner_count: 1,
          owners: [
            {
              owner: "@agent/9",
              count: 2,
              oldest_deadline_at_ms: olderDeadline,
              oldest_taking_receipt_at_ms: null,
              owed_count: 1,
            },
          ],
        },
      })
      expect(mixed.pending_balls.oldest_age_ms).toBeGreaterThanOrEqual(60 * 60_000)
      expect(mixed.pending_balls.requests.oldest_age_ms).toBeGreaterThanOrEqual(30 * 60_000)
      expect(mixed.pending_balls.requests.oldest_age_ms).toBeLessThan(mixed.pending_balls.oldest_age_ms)

      // A receipt on the OLDEST ball is the one the summary reports.
      insertTaking(stmts, {
        id: "taking-older",
        ballId: "older",
        owner: "@agent/9",
        requester: "@chief",
        ts: now - 20_000,
      })
      const receipted = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as HealthSummary
      expect(receipted.pending_balls.requests.owners[0]).toMatchObject({
        oldest_deadline_at_ms: olderDeadline,
        oldest_taking_receipt_at_ms: now - 20_000,
        owed_count: 0,
      })
      // The untaken incident is the one ball still owed.
      expect(receipted.pending_balls.owners[0]).toMatchObject({
        count: 3,
        oldest_deadline_at_ms: null,
        oldest_taking_receipt_at_ms: null,
        owed_count: 1,
      })

      // @failure One fanout-all recipient's TAKING hides another recipient's offline obligation (#22798).
      // @level contract
      // @consumer WATCH per-ball health facts
      // @testonly none
      openBall(stmts, { id: "older", recipient: "@agent/10", openedAt: olderOpenedAt, expiresAt: olderDeadline })
      db.prepare("UPDATE pending_request SET fanout = 'all' WHERE request_id = 'older'").run()
      const shared = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as {
        pending_balls: {
          requests: {
            owners: Array<{
              owner: string
              oldest_taking_receipt_at_ms: number | null
              pending: Array<{ request_id: string; taking_receipt_at_ms: number | null }>
            }>
          }
        }
      }
      expect(
        shared.pending_balls.requests.owners
          .find((row) => row.owner === "@agent/9")
          ?.pending.find((ball) => ball.request_id === "older")?.taking_receipt_at_ms,
      ).toBe(now - 20_000)
      expect(shared.pending_balls.requests.owners.find((row) => row.owner === "@agent/10")).toMatchObject({
        oldest_taking_receipt_at_ms: null,
        pending: [expect.objectContaining({ request_id: "older", taking_receipt_at_ms: null })],
      })
      // Dispose the second recipient through its real reply, retaining agent/9's own custody.
      const secondOwner = makeContext(db, stmts, "@agent/10")
      expect(
        sendMessage(
          secondOwner,
          "@chief",
          "review done",
          "response",
          undefined,
          undefined,
          "direct",
          {},
          { reply: "older" },
        ).tracker?.closed,
      ).toBe(1)

      // Settle the two ordinary requests through their real response path.
      // The incident remains open, visible in all-kind custody, with no owed
      // request owner. This guards the incident-only producer result.
      const owner = makeContext(db, stmts, "@agent/9")
      for (const reply of ["older", "newer"]) {
        const result = sendMessage(
          owner,
          "@chief",
          "review done",
          "response",
          undefined,
          undefined,
          "direct",
          {},
          { reply },
        )
        expect(result.tracker?.closed).toBe(1)
      }
      const incidentOnly = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as HealthSummary
      expect(incidentOnly.pending_balls).toMatchObject({
        count: 1,
        owner_count: 1,
        owners: [{ owner: "@agent/9", count: 1 }],
      })
      expect(incidentOnly.pending_balls.requests).toEqual({ count: 0, owner_count: 0, oldest_age_ms: 0, owners: [] })
    } finally {
      db.close()
    }
  })

  /**
   * @failure Health counts a taken ball as stale because it is old while the end its
   * receipt named is still ahead, or misses it once that end has passed (31092).
   * @level l0 @consumer tribe.health stale pending warning (31092)
   */
  it("31092 counts a taken ball as stale only once the end its receipt named has passed", () => {
    const { db, stmts } = setup()
    try {
      const ctx = createTribeContext({
        db,
        stmts,
        sessionId: "sess-chief",
        sessionRole: "member",
        initialName: "@chief",
        domains: [],
        claudeSessionId: null,
        claudeSessionName: null,
      })
      const now = Date.now()
      const openedAt = now - 3 * 60 * 60_000
      insertBallMessage(stmts, { id: "taken-old", openedAt })
      openBall(stmts, { id: "taken-old", recipient: "@agent/9", openedAt, expiresAt: now + 60 * 60_000 })
      insertTaking(stmts, {
        id: "taking-old",
        ballId: "taken-old",
        owner: "@agent/9",
        requester: "@chief",
        ts: now - 60_000,
      })
      type StaleHealth = { issues?: string[]; pending_balls?: { stale: { count: number } } }

      const taken = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as StaleHealth
      expect(taken.pending_balls?.stale.count).toBe(0)
      expect((taken.issues ?? []).some((issue) => /stale pending/.test(issue))).toBe(false)

      db.prepare("UPDATE pending_request SET expires_at = ? WHERE request_id = 'taken-old'").run(now - 1)
      const passed = parseToolJson(handleToolCall(ctx, "tribe.health", {}, makeOpts())) as StaleHealth
      expect(passed.pending_balls?.stale.count).toBe(1)
    } finally {
      db.close()
    }
  })
})
