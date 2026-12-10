/**
 * @failure #43321: inbox-stale paged @chief 6 times in 40 minutes on 2026-12-09 for seats that had read a request as a
 *          pushed channel delivery and answered it inline (response with reply, or status with ref), but never ran a
 *          receipted fetch. The answer settled the ball, yet the request row stayed unread, so the seat's inbox-status
 *          and the health page's inbox-stale reading both kept counting it. @cto d40262fd rule (a): a request, query or
 *          assign counts as read on a receipted fetch OR on the seat's own reply, status or response naming its id.
 *          A row nobody answered, an answer naming another id, and another seat's answer still leave it unread.
 * @level l1
 * @consumer readAttentionProjection (inbox-status unread_ids, default fetch, the Stop hook) and projectHealthCadence
 *           inbox_lag.actionable_rows (health:inbox-stale).
 * @testonly none: real SQLite statements, real sendMessage reply and ref correlation, the real projections.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { readAttentionProjection } from "./handlers.ts"
import { projectHealthCadence } from "./health-cadence.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

const HOUR = 3_600_000
const DIRECTIVES = ["request", "query", "assign"] as const

describe("a seat's own answer naming a request reads it (#43321, @cto d40262fd rule a)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-43321-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeSeat(id: string, name: string): TribeContext {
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
    registerSession(ctx, name, () => true, undefined, process.pid, "push", tmpDir)
    db.prepare("UPDATE sessions SET started_at = ? WHERE id = ?").run(Date.now() - 2 * HOUR, id)
    return ctx
  }

  function seats() {
    return {
      worker: makeSeat("sess-worker", "@worker"),
      chief: makeSeat("sess-chief", "@chief"),
      other: makeSeat("sess-other", "@other"),
    }
  }

  /** The bodyless directive the socket carried: written to the worker's transport, as persistDeliveredCursor records. */
  function delivered(row: { rowid: number; ts: number }): void {
    stmts.updateLastDelivered.run({ $id: "sess-worker", $ts: row.ts, $seq: row.rowid, $at: row.ts + 5 })
  }

  const unread = (worker: TribeContext) => readAttentionProjection(worker, "@worker").unreadRows.map((row) => row.id)

  /** What health:inbox-stale pages on, read well past every grace window. */
  function staleRows(): number {
    const row = projectHealthCadence(db, {
      now: Date.now() + HOUR,
      connectedSessionNames: ["@worker", "@chief", "@other"],
    }).inbox_lag.find((each) => each.session === "@worker")
    if (row === undefined) throw new Error("no inbox_lag row for @worker")
    return row.actionable_rows
  }

  for (const type of DIRECTIVES) {
    it(`a ${type} answered by a response naming it (reply) is read, and inbox-stale stops counting it`, () => {
      const { worker, chief } = seats()
      const directive = sendMessage(chief, "@worker", `do the thing (${type})`, type)
      delivered(directive)
      expect(unread(worker)).toContain(directive.id)
      expect(staleRows()).toBe(1)
      const answer = sendMessage(
        worker,
        "@chief",
        "done",
        "response",
        undefined,
        undefined,
        "direct",
        {},
        {
          reply: directive.id,
        },
      )
      expect(answer.tracker?.closed).toBe(1)
      expect(unread(worker)).not.toContain(directive.id)
      expect(staleRows()).toBe(0)
    })

    it(`a ${type} taken with a status naming it (ref) is read, and inbox-stale stops counting it`, () => {
      const { worker, chief } = seats()
      const directive = sendMessage(chief, "@worker", `do the thing (${type})`, type)
      delivered(directive)
      expect(staleRows()).toBe(1)
      sendMessage(worker, "@chief", "TAKING, ETA 23:00", "status", undefined, directive.id)
      expect(unread(worker)).not.toContain(directive.id)
      expect(staleRows()).toBe(0)
    })
  }

  it("a response naming the id by ref (not reply) reads it too", () => {
    const { worker, chief } = seats()
    const directive = sendMessage(chief, "@worker", "do the thing", "request")
    delivered(directive)
    sendMessage(worker, "@chief", "progress", "response", undefined, directive.id)
    expect(unread(worker)).not.toContain(directive.id)
    expect(staleRows()).toBe(0)
  })

  it("a response by ref reads the request but never takes its ball: the ball stays owed until a TAKING or a reply", () => {
    const { worker, chief } = seats()
    const directive = sendMessage(chief, "@worker", "do the thing", "request")
    sendMessage(worker, "@chief", "progress", "response", undefined, directive.id)
    const afterResponse = readAttentionProjection(worker, "@worker")
    expect(afterResponse.unreadRows.map((row) => row.id)).not.toContain(directive.id)
    expect(afterResponse.untakenPendingBalls.map((ball) => ball.request_id)).toContain(directive.id)
    expect(afterResponse.owedPendingBalls.map((ball) => ball.request_id)).toContain(directive.id)
    sendMessage(worker, "@chief", "TAKING, ETA 23:00", "status", undefined, directive.id)
    const afterTaking = readAttentionProjection(worker, "@worker")
    expect(afterTaking.untakenPendingBalls.map((ball) => ball.request_id)).not.toContain(directive.id)
  })

  // @cto ca910efd item 1: notify and status carry no instruction, so an unread one never pages a working seat; a status
  // whose ref names an open ball the seat is party to stays in attention, as today.
  it("an unread plain notify or status never counts for inbox-stale", () => {
    const { worker, chief } = seats()
    const notify = sendMessage(chief, "@worker", "fyi", "notify")
    const status = sendMessage(chief, "@worker", "progress", "status")
    delivered(status)
    expect(unread(worker)).not.toEqual(expect.arrayContaining([notify.id]))
    expect(unread(worker)).not.toEqual(expect.arrayContaining([status.id]))
    expect(staleRows()).toBe(0)
  })

  it("a status whose ref names the seat's own open request stays in attention", () => {
    const { worker, chief } = seats()
    const asked = sendMessage(worker, "@chief", "review this", "request")
    const progress = sendMessage(chief, "@worker", "TAKING, ETA 23:00", "status", undefined, asked.id)
    expect(unread(worker)).toContain(progress.id)
  })

  it("a request nobody answered still pages, and so does one answered under another id or by another seat", () => {
    const { worker, chief, other } = seats()
    const unanswered = sendMessage(chief, "@worker", "first", "request")
    const answeredElsewhere = sendMessage(chief, "@worker", "second", "request")
    const answeredByOther = sendMessage(chief, "@worker", "third", "request")
    delivered(answeredByOther)
    // The worker answers a different row, and an unrelated seat names the third request: neither is the worker's read.
    sendMessage(worker, "@chief", "about something else", "status", undefined, "not-a-row-id")
    sendMessage(other, "@chief", "I saw it", "status", undefined, answeredByOther.id)
    const still = unread(worker)
    expect(still).toEqual(expect.arrayContaining([unanswered.id, answeredElsewhere.id, answeredByOther.id]))
    expect(staleRows()).toBe(3)
  })
})
