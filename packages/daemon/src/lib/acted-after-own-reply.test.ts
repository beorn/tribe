/**
 * @failure #42902: an answer to a seat's own request (a verdict or response correlated to it) was written to the seat's
 *          socket with its body, the seat acted on it and its turn ended, yet the row stayed unread: the acted-after
 *          rule excluded own replies from every kind of act, so only a receipted fetch cleared them. In 3 h on
 *          2026-12-09, 408 of 685 own replies to push seats were never fetched, and inbox-stale paged chief for seats
 *          working normally. A turn boundary after the daemon's write retires one now; an unrelated send still does not
 *          (320c7e3d), and a reply the socket never carried, or carried after the boundary, stays unread.
 * @level l1
 * @consumer acted-after.ts actedSinceDeliverySql via readAttentionProjection (inbox-status unread_ids, the Stop hook,
 *           default fetch) and the health page's inbox-stale reading.
 * @testonly none: real SQLite statements, real sendMessage reply correlation and readAttentionProjection.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { readActedAfterBind } from "./acted-after.ts"
import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { readAttentionProjection } from "./handlers.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

const HOUR = 3_600_000
const LAUNCH = { id: "launch-worker@1", parentPid: 4242 }

describe("an own reply handed inline is retired by a turn boundary after its delivery, never by a send (#42902)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-own-reply-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeSeat(id: string, name: string, delivery: "push" | "pull" = "push"): TribeContext {
    const ctx = createTribeContext({
      db,
      stmts,
      sessionId: id,
      initialName: name,
      sessionRole: "member",
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
    registerSession(ctx, name, () => true, undefined, process.pid, delivery, tmpDir)
    db.prepare("UPDATE sessions SET started_at = ?, launch_id = ?, launch_parent_pid = ? WHERE id = ?").run(
      Date.now() - 2 * HOUR,
      LAUNCH.id,
      LAUNCH.parentPid,
      id,
    )
    return ctx
  }

  /** The worker asks, the reviewer answers with a verdict correlated to that request. */
  function ownReply(worker: TribeContext, reviewer: TribeContext) {
    const request = sendMessage(worker, "@reviewer", "review the change", "request")
    const verdict = sendMessage(
      reviewer,
      "@worker",
      "approved",
      "verdict",
      undefined,
      undefined,
      "direct",
      {},
      {
        reply: request.id,
      },
    )
    expect(verdict.tracker?.closed).toBe(1)
    return verdict
  }

  /** The daemon's socket write to the worker, as persistDeliveredCursor records it. */
  function delivered(rowid: number, ts: number, at: number): void {
    stmts.updateLastDelivered.run({ $id: "sess-worker", $ts: ts, $seq: rowid, $at: at })
  }

  function turnEnded(at: number): void {
    db.prepare(
      `INSERT INTO turn_end_receipts (session, launch_id, launch_parent_pid, received_at) VALUES (?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET received_at = MAX(turn_end_receipts.received_at, excluded.received_at)`,
    ).run("@worker", LAUNCH.id, LAUNCH.parentPid, at)
  }

  const unread = (worker: TribeContext) => readAttentionProjection(worker, "@worker").unreadRows.map((row) => row.id)

  it("a turn end after the daemon's write retires it; an unrelated send alone does not (320c7e3d)", () => {
    const worker = makeSeat("sess-worker", "@worker")
    const reviewer = makeSeat("sess-reviewer", "@reviewer")
    const verdict = ownReply(worker, reviewer)
    const writtenAt = verdict.ts + 5
    delivered(verdict.rowid, verdict.ts, writtenAt)
    expect(unread(worker)).toContain(verdict.id)
    // An unrelated outbound send is not evidence the model read the verdict.
    sendMessage(worker, "@other", "unrelated", "notify")
    expect(unread(worker)).toContain(verdict.id)
    // A turn ended after the write: the envelope was in the model's context.
    turnEnded(writtenAt + 1)
    expect(readActedAfterBind(db, "@worker")).toMatchObject({ $turnAfter: writtenAt + 1, $deliveredAt: writtenAt })
    expect(unread(worker)).not.toContain(verdict.id)
  })

  it("a turn end before the daemon's write retires nothing: a reply queued while offline waits for a fetch", () => {
    const worker = makeSeat("sess-worker", "@worker")
    const reviewer = makeSeat("sess-reviewer", "@reviewer")
    const verdict = ownReply(worker, reviewer)
    // The turn ended while the reply sat queued; the socket wrote it later (a catch-up on attach stamps its own time).
    turnEnded(verdict.ts + 1)
    delivered(verdict.rowid, verdict.ts, verdict.ts + 60_000)
    expect(unread(worker)).toContain(verdict.id)
  })

  it("a seat with no recorded delivery time retires no own reply, and a join's offset reset clears the time", () => {
    const worker = makeSeat("sess-worker", "@worker")
    const reviewer = makeSeat("sess-reviewer", "@reviewer")
    const verdict = ownReply(worker, reviewer)
    // Rows from before the column existed: the seq covers the row, the delivery time is NULL.
    db.prepare(
      "UPDATE sessions SET last_delivered_seq = ?, last_delivered_ts = ?, last_delivered_at = NULL WHERE id = ?",
    ).run(verdict.rowid, verdict.ts, "sess-worker")
    turnEnded(verdict.ts + 10)
    expect(readActedAfterBind(db, "@worker").$deliveredAt).toBe(0)
    expect(unread(worker)).toContain(verdict.id)
    // A join resets the offsets to the tail without writing to the socket, so it clears the delivery time too.
    delivered(verdict.rowid, verdict.ts, verdict.ts + 5)
    stmts.resetSessionDeliveryOffsets.run({ $id: "sess-worker", $seq: verdict.rowid, $ts: verdict.ts + 20 })
    expect(readActedAfterBind(db, "@worker").$deliveredAt).toBe(0)
    expect(unread(worker)).toContain(verdict.id)
  })

  it("a pull seat is unchanged: nothing was handed inline, so a turn end retires nothing", () => {
    const worker = makeSeat("sess-worker", "@worker", "pull")
    const reviewer = makeSeat("sess-reviewer", "@reviewer")
    const verdict = ownReply(worker, reviewer)
    delivered(verdict.rowid, verdict.ts, verdict.ts + 5)
    turnEnded(verdict.ts + 10)
    expect(unread(worker)).toContain(verdict.id)
  })
})
