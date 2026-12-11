/**
 * @failure The inbox-lag alarms (`inbox-stale`, wait-watch `demand-unconsumed`) read `waking_rows`, which counted any
 *          row whose ref names an open ball the seat is party to. Focus-mode push deliberately never wakes a seat for
 *          a direct ref-bound status (#29535), so @chief was paged about rows that could never wake the seat:
 *          @dev/22 on @dev/hallo's status c0740d49 (2026-12-08 19:38 PST) and @dev/luna3 on TAKING 322763d1 (20:28).
 * @level l2 — real statements, the real send path (insert-time attention and settlement), the real push decision
 *         (`shouldDeliver`, fed exactly as the broadcast fanout feeds it) and the real health cadence projection.
 * @consumer #42663 part 1 — one wake rule for push and the alarm count.
 * @testonly none
 */
import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"

import { shouldDeliver } from "./compose/with-broadcast.ts"
import { createTribeContext, settlesRequestOpenedBy, type MessageInsertedInfo, type TribeContext } from "./context.ts"
import { ATTENTION_PREDICATE_SQL, createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { projectHealthCadence } from "./health-cadence.ts"
import { deriveReplyHint, sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

const SEAT = "@dev/22"
const PEER = "@dev/hallo"
const MODES = ["focus", "normal", "ambient"] as const
type Mode = (typeof MODES)[number]

type Fixture = {
  dir: string
  db: Database
  stmts: TribeStatements
  seat: TribeContext
  peer: TribeContext
  inserted: Map<string, MessageInsertedInfo>
}

const opened: Fixture[] = []

afterEach(() => {
  for (const f of opened.splice(0)) {
    f.db.close()
    safeRemoveSync(f.dir, { within: realpathSync(tmpdir()), allowMissing: true })
  }
})

function fixture(mode: Mode): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "tribe-42663-"))
  const db = openDatabase(join(dir, "tribe.db"))
  const stmts = createStatements(db)
  const inserted = new Map<string, MessageInsertedInfo>()
  const mk = (id: string, name: string) =>
    createTribeContext({
      db,
      stmts,
      sessionId: id,
      sessionRole: "member",
      initialName: name,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
      onMessageInserted: (info) => inserted.set(info.id, info),
    })
  const seat = mk("sess-seat", SEAT)
  const peer = mk("sess-peer", PEER)
  let pid = 4_266_300
  for (const ctx of [seat, peer]) {
    registerSession(ctx, "42663-one-wake-rule", () => true, null, pid++, "push", "/repo", null, "claude", null, null)
  }
  db.prepare("UPDATE sessions SET filter_mode = ? WHERE id = ?").run(mode, seat.sessionId)
  const f = { dir, db, stmts, seat, peer, inserted }
  opened.push(f)
  return f
}

/** The broadcast fanout's own decision for `SEAT`, fed exactly as with-broadcast.ts's toConnected feeds it. */
function pushWakes(f: Fixture, id: string): boolean {
  const info = f.inserted.get(id)
  if (info === undefined) throw new Error(`no insert observed for ${id}`)
  return shouldDeliver(
    {
      kind: info.kind,
      type: info.type,
      replyHint: deriveReplyHint({ kind: info.kind, recipient: info.recipient, senderRole: info.senderRole }),
      topic: info.topic,
      settlesOwnRequest: settlesRequestOpenedBy(info, SEAT),
      isIncident: info.isIncident,
      wakesOwner: info.wakesOwner,
      attentionRequired: info.attentionRequired,
    },
    f.stmts.getSessionFilter.get({ $id: f.seat.sessionId }) as
      | { filter_mode: string; filter_until: number | null; filter_mute: string | null }
      | undefined,
  )
}

function lag(f: Fixture) {
  const row = projectHealthCadence(f.db, { now: Date.now(), connectedSessionNames: [SEAT] }).inbox_lag.find(
    (each) => each.session === SEAT,
  )
  if (row === undefined) throw new Error(`no inbox_lag row for ${SEAT}`)
  return row
}

/** Unread work, independent of mode: the attention set the alarms' universe is drawn from. */
function isAttention(f: Fixture, id: string): boolean {
  const row = f.db
    .prepare(assertSingleStatement(`SELECT COUNT(*) AS n FROM messages WHERE id = ? AND ${ATTENTION_PREDICATE_SQL}`))
    .get(id) as { n: number }
  return row.n === 1
}

const BALL = "ball-42663"

/** The seat asks the peer something: an open ball the seat REQUESTED. */
function seatOpensBall(f: Fixture): void {
  sendMessage(
    f.seat,
    PEER,
    "when does production carry 7f8aaf97?",
    "request",
    undefined,
    undefined,
    "direct",
    {},
    {
      request: BALL,
    },
  )
}

/** The peer asks the seat something: an open ball the seat OWNS. Returns the request row id. */
function peerOpensBall(f: Fixture): string {
  return sendMessage(f.peer, SEAT, "please review", "request", undefined, undefined, "direct", {}, { request: BALL }).id
}

/** Each row class the seat can receive: the setup it needs (measured before the row), then the row under test. */
const ROW_CLASSES: Record<string, { setup?: (f: Fixture) => void; send: (f: Fixture) => string }> = {
  "request (opens a ball the seat owns)": { send: (f) => peerOpensBall(f) },
  query: { send: (f) => sendMessage(f.peer, SEAT, "q", "query").id },
  assign: { send: (f) => sendMessage(f.peer, SEAT, "yours", "assign").id },
  "verdict, unbound": { send: (f) => sendMessage(f.peer, SEAT, "GO", "verdict").id },
  "status ref-bound to a ball the seat requested (the #42663 specimen)": {
    setup: seatOpensBall,
    send: (f) => sendMessage(f.peer, SEAT, "TAKING fff2bc76", "status", undefined, BALL).id,
  },
  "notify ref-bound to a ball the seat requested": {
    setup: seatOpensBall,
    send: (f) => sendMessage(f.peer, SEAT, "fyi on your ball", "notify", undefined, BALL).id,
  },
  "status ref-bound to a ball the seat owns": {
    setup: (f) => void peerOpensBall(f),
    send: (f) => sendMessage(f.peer, SEAT, "precision: the branch is task/x", "status", undefined, BALL).id,
  },
  "response settling the seat's own request": {
    setup: seatOpensBall,
    send: (f) =>
      sendMessage(f.peer, SEAT, "answer", "response", undefined, undefined, "direct", {}, { reply: BALL }).id,
  },
  "verdict settling the seat's own request": {
    setup: seatOpensBall,
    send: (f) => sendMessage(f.peer, SEAT, "GO", "verdict", undefined, undefined, "direct", {}, { reply: BALL }).id,
  },
  "response settling nothing": { send: (f) => sendMessage(f.peer, SEAT, "unasked answer", "response").id },
  "status, no ref": { send: (f) => sendMessage(f.peer, SEAT, "working on it", "status").id },
  "notify, no ref": { send: (f) => sendMessage(f.peer, SEAT, "fyi", "notify").id },
}

describe("#42663 one wake rule: the alarm counts a row iff push would wake the seat for it", () => {
  it("focus: a direct status whose ref names a ball the seat opened neither pushes nor counts toward the alarm lag", () => {
    const f = fixture("focus")
    seatOpensBall(f)
    const before = lag(f)
    const status = sendMessage(f.peer, SEAT, "TAKING fff2bc76 — will tell you", "status", undefined, BALL)
    // The row is real unread work for the attention read (fetch, the Stop hook) …
    expect(status.attentionRequired).toBe(true)
    expect(lag(f).actionable_rows).toBe(before.actionable_rows + 1)
    // … but #29535 keeps it quiet: focus push never wakes the seat for it …
    expect(pushWakes(f, status.id)).toBe(false)
    // … so the alarm's lag must not count it either.
    expect(lag(f)).toMatchObject({ waking_rows: 0, waking_oldest_age_ms: 0, waking_oldest_id: null })

    // When a later waking request arrives behind the non-waking status, oldest_actionable keeps the status
    // while waking_oldest_id names the exact waking request whose age is waking_oldest_age_ms.
    const req = sendMessage(f.peer, SEAT, "please review this", "request")
    const afterReq = lag(f)
    expect(afterReq.oldest_actionable?.id).toBe(status.id)
    expect(afterReq.waking_rows).toBe(1)
    expect(afterReq.waking_oldest_id).toBe(req.id)
  })

  for (const [rowClass, { setup, send }] of Object.entries(ROW_CLASSES)) {
    for (const mode of MODES) {
      it(`${mode}: ${rowClass} — push-wakes iff alarm-counts (within unread work)`, () => {
        const f = fixture(mode)
        setup?.(f)
        const before = lag(f).waking_rows
        const id = send(f)
        const after = lag(f).waking_rows
        const counts = after - before
        expect(counts === 0 || counts === 1, `waking_rows moved by ${counts}`).toBe(true)
        const pushes = pushWakes(f, id)
        // The alarm never counts a row push would not wake the seat for, and counts every unread-work row it would.
        expect({ alarmCounts: counts === 1 }).toEqual({ alarmCounts: pushes && isAttention(f, id) })
      })
    }
  }
})
