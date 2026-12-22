/**
 * @failure #5242: health's response-latency series paired every reply with every
 *          request row carrying the same `request` key (`q.request = r.reply AND
 *          r.ts >= q.ts`). yrd-hightea writes its slow-route notices with ONE key
 *          per API route, a fresh row per notice, so each later reply paired
 *          against days-old notices of the same route: 165 of the 193 pairs over
 *          30m were phantom, and the member request p95 read 90m where fresh
 *          traffic reads 12m (@chief 5242b375).
 * @level l1
 * @consumer handleHealth -> projectHealthCadence (tribe health, --full)
 * @testonly none: real SQLite, the real send path (which opens and settles the
 *           ball and writes its event.ball.settled fact), the real projection.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { projectHealthCadence } from "./health-cadence.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

describe("response latency pairs on the ball opener, not on a re-used request key (#5242)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-5242-"))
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
    return ctx
  }

  function seats() {
    return { worker: makeSeat("sess-worker", "@worker"), chief: makeSeat("sess-chief", "@chief") }
  }

  /** A journal row with no ball behind it: what a detector's re-notice looks like. */
  function journalOnlyRow(row: { id: string; sender: string; recipient: string; request: string; ts: number }) {
    db.prepare(
      `INSERT INTO messages (id, type, sender, recipient, content, ts, delivery, request)
       VALUES ($id, 'request', $sender, $recipient, 'slow route notice', $ts, 'push', $request)`,
    ).run(row)
  }

  const options = (now: number) => ({ now, connectedSessionNames: ["@worker", "@chief"] })

  it("a notice from days ago with the same key does not pair with today's reply", () => {
    const { worker, chief } = seats()
    const key = "slow-route:@worker:GET /api/lists/:name/rows"
    const now = Date.now()
    journalOnlyRow({
      id: "notice-five-days-ago",
      sender: "yrd-hightea",
      recipient: "@worker",
      request: key,
      ts: now - 5 * DAY,
    })

    const error = Symbol("no error")
    try {
      sendMessage(chief, "@worker", "slow route probe", "request", undefined, undefined, "direct", {}, { request: key })
      sendMessage(worker, "@chief", "on it", "response", undefined, undefined, "direct", {}, { reply: key })
    } catch (caught) {
      throw caught === error ? caught : new Error(`send failed: ${String(caught)}`)
    }

    const latency = projectHealthCadence(db, options(now + MINUTE)).response_latency
    // The phantom pair would report five days; the ball itself settles in this process.
    expect(latency.count).toBe(1)
    expect(latency.max_ms).toBeLessThan(5 * MINUTE)
    expect(latency.p95_ms).toBeLessThan(5 * MINUTE)
  })

  it("two notices of one key pair each reply with its own ball", () => {
    const { worker, chief } = seats()
    const key = "slow-route:@worker:GET /api/catalogue"
    const now = Date.now()

    sendMessage(chief, "@worker", "first notice", "request", undefined, undefined, "direct", {}, { request: key })
    sendMessage(worker, "@chief", "first answer", "response", undefined, undefined, "direct", {}, { reply: key })
    sendMessage(chief, "@worker", "second notice", "request", undefined, undefined, "direct", {}, { request: key })
    sendMessage(worker, "@chief", "second answer", "response", undefined, undefined, "direct", {}, { reply: key })

    const latency = projectHealthCadence(db, options(now + MINUTE)).response_latency
    // Pairing on the key alone multiplies these into reply × earlier-notice rows.
    expect(latency.count).toBe(2)
    expect(latency.max_ms).toBeLessThan(MINUTE)
  })

  it("a request row with a reply but no ball behind it is not latency", () => {
    const { worker: _worker, chief: _chief } = seats()
    const key = "slow-route:@worker:POST /api/me/account-links"
    const now = Date.now()
    journalOnlyRow({
      id: "never-owed-request",
      sender: "yrd-hightea",
      recipient: "@worker",
      request: key,
      ts: now - 9 * DAY,
    })
    db.prepare(
      `INSERT INTO messages (id, type, sender, recipient, content, ts, delivery, reply)
       VALUES ('never-owed-reply', 'response', '@worker', 'yrd-hightea', 'ack', $ts, 'push', $reply)`,
    ).run({ $ts: now, $reply: key })

    const latency = projectHealthCadence(db, options(now)).response_latency
    expect(latency.count).toBe(0)
  })
})
