/**
 * @failure #42902: an answer to a seat's own request (a verdict or response correlated to it) was written to the seat's
 *          socket with its body, the seat acted on it and its turn ended, yet the row stayed unread: the acted-after
 *          rule excluded own replies from every kind of act, so only a receipted fetch cleared them. In 3 h on
 *          2026-12-09, 408 of 685 own replies to push seats were never fetched, and inbox-stale paged chief for seats
 *          working normally. A turn boundary after the daemon's write retires one now; an unrelated send still does not
 *          (320c7e3d), and a reply the socket never carried, or carried after the boundary, stays unread. The first cure
 *          compared the newest turn end with the newest delivery, so any later row un-retired every reply (13:07
 *          2026-12-09: all 12 stale rows were on seats with a delivery after their last turn end); the point a turn end
 *          retires through is now stored and never lowered (@cto 3ee51b01).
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

import { readActedAfterBind, recordTurnEndReceipt } from "./acted-after.ts"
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
    // A push seat here is a terminal Claude agent: its client shows message text (#45845).
    db.prepare(
      "UPDATE sessions SET shows_text = 1, started_at = ?, launch_id = ?, launch_parent_pid = ? WHERE id = ?",
    ).run(Date.now() - 2 * HOUR, LAUNCH.id, LAUNCH.parentPid, id)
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

  /** The dispatcher's cli_turn_end_receipt_by_launch_v1 write, at the daemon time `at`. */
  function turnEnded(at: number): void {
    recordTurnEndReceipt(db, {
      session: "@worker",
      launchId: LAUNCH.id,
      launchParentPid: LAUNCH.parentPid,
      receivedAt: at,
    })
  }

  const actedThrough = () =>
    (
      db.prepare("SELECT acted_through_seq AS seq FROM sessions WHERE id = ?").get("sess-worker") as {
        seq: number | null
      }
    ).seq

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
    expect(readActedAfterBind(db, "@worker").$actedThroughSeq).toBe(verdict.rowid)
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
    expect(readActedAfterBind(db, "@worker").$actedThroughSeq).toBe(0)
    expect(unread(worker)).toContain(verdict.id)
    // A join resets the offsets to the tail without writing to the socket, so it clears the delivery time too.
    delivered(verdict.rowid, verdict.ts, verdict.ts + 5)
    stmts.resetSessionDeliveryOffsets.run({ $id: "sess-worker", $seq: verdict.rowid, $ts: verdict.ts + 20 })
    turnEnded(verdict.ts + 30)
    expect(actedThrough()).toBeNull()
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

  it("an ambient delivery after a turn end leaves an earlier-retired own reply retired (the 13:07 measured case)", () => {
    const worker = makeSeat("sess-worker", "@worker")
    const reviewer = makeSeat("sess-reviewer", "@reviewer")
    const verdict = ownReply(worker, reviewer)
    const writtenAt = verdict.ts + 5
    delivered(verdict.rowid, verdict.ts, writtenAt)
    turnEnded(writtenAt + 1)
    expect(unread(worker)).not.toContain(verdict.id)
    // A later row is written to the socket: the verdict was in an earlier, finished turn.
    const ambient = sendMessage(reviewer, "@worker", "fyi", "notify")
    delivered(ambient.rowid, ambient.ts, writtenAt + 10)
    expect(unread(worker)).not.toContain(verdict.id)
  })

  it("a reply written in the same instant as the turn-end receipt stays unread until the next turn end", () => {
    const worker = makeSeat("sess-worker", "@worker")
    const reviewer = makeSeat("sess-reviewer", "@reviewer")
    const verdict = ownReply(worker, reviewer)
    const writtenAt = verdict.ts + 5
    delivered(verdict.rowid, verdict.ts, writtenAt)
    // The receipt carries no time after the write, so the write may have missed the turn.
    turnEnded(writtenAt)
    expect(unread(worker)).toContain(verdict.id)
    turnEnded(writtenAt + 30)
    expect(unread(worker)).not.toContain(verdict.id)
  })

  it("acted_through_seq never decreases: a turn end after a lower delivered seq keeps the higher one", () => {
    const worker = makeSeat("sess-worker", "@worker")
    const reviewer = makeSeat("sess-reviewer", "@reviewer")
    const first = ownReply(worker, reviewer)
    const second = ownReply(worker, reviewer)
    delivered(second.rowid, second.ts, second.ts + 5)
    turnEnded(second.ts + 6)
    expect(actedThrough()).toBe(second.rowid)
    // A delivery recorded at a lower seq (a cursor rewound by an older writer), then another turn end.
    delivered(first.rowid, first.ts, second.ts + 10)
    turnEnded(second.ts + 11)
    expect(actedThrough()).toBe(second.rowid)
    expect(unread(worker)).not.toContain(first.id)
  })
})
