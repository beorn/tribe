/**
 * @failure #43321: inbox-stale paged @chief about once an hour on 2026-12-09 for live push seats whose unread row was an
 *          answer: @dev/2's page at 06:14Z named c434cf3d, a response from @cto/hightea to @dev/2's own request, which
 *          the socket had written into its pane with the body. Only a receipted fetch or a turn-end receipt retired
 *          it, and that seat had no turn-end receipt (turnReceiptKnown=false). @cto ca910efd item 2: a response or verdict
 *          the socket wrote WITH its body to a push seat counts as read, which needs a per-row fact
 *          (`messages.delivered_at`) because `sessions.last_delivered_seq` is a high-water mark: a focus-skipped row
 *          and the bodyless catch-up on attach sit under it without ever reaching the pane with a body.
 * @level l1
 * @consumer with-broadcast.ts toConnected (the direct write stamps delivered_at) and acted-after.ts
 *           actedSinceDeliverySql via readAttentionProjection (inbox-status unread_ids, the Stop hook, inbox-stale).
 * @testonly the recipient's socket is an in-memory writer; the registry, the fanout, SQLite and the projection are real.
 */
import { Socket } from "node:net"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"
import { createScope } from "tribe-wire"

import { createTribeContext, type MessageInsertedInfo, type TribeContext } from "../context.ts"
import { createStatements, openDatabase, type TribeStatements } from "../database.ts"
import { readAttentionProjection } from "../handlers.ts"
import { sendMessage } from "../messaging.ts"
import { registerSession } from "../session.ts"
import { createBaseTribe } from "./base.ts"
import { withBroadcast } from "./with-broadcast.ts"
import { withClientRegistry, type ClientSession } from "./with-client-registry.ts"

const HOUR = 3_600_000

type Harness = {
  db: import("bun:sqlite").Database
  stmts: TribeStatements
  worker: TribeContext
  peer: TribeContext
  inserted: Map<string, MessageInsertedInfo>
  writes: string[]
  /** The fanout as the daemon's message tap runs it, awaited. */
  fanout(id: string): Promise<void>
  /** The worker's push transport registers (a fresh attach runs the catch-up). */
  attachWorker(): void
  close(): void
}

const open: Harness[] = []
afterEach(() => {
  for (const h of open.splice(0)) h.close()
})

function harness(): Harness {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-43321-"))
  const scope = createScope("43321-delivered-answer")
  const db = openDatabase(join(dir, "tribe.sqlite"))
  const stmts = createStatements(db)
  const inserted = new Map<string, MessageInsertedInfo>()
  const mk = (id: string, name: string, role: "member" | "daemon" = "member") =>
    createTribeContext({
      db,
      stmts,
      sessionId: id,
      initialName: name,
      sessionRole: role,
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
      onMessageInserted: (info) => inserted.set(info.id, info),
    })
  const daemonCtx = mk("daemon-43321", "daemon", "daemon")
  const worker = mk("sess-worker", "@worker")
  const peer = mk("sess-peer", "@peer")
  let pid = 4_332_100
  for (const ctx of [worker, peer]) {
    registerSession(ctx, ctx.getName(), () => true, null, pid++, "push", dir, null, "claude", null, null)
  }
  // Both stand for a terminal Claude agent, whose client shows message text (#45845).
  db.prepare("UPDATE sessions SET started_at = ?, shows_text = 1 WHERE id IN ('sess-worker', 'sess-peer')").run(
    Date.now() - 2 * HOUR,
  )
  const base = withClientRegistry()(createBaseTribe({ scope }))
  const { broadcast, registry } = withBroadcast()({ ...base, db, stmts, daemonCtx })
  const writes: string[] = []
  const connectionId = "conn-worker"
  const socket = new Socket()
  socket.write = (payload: string | Uint8Array) => {
    writes.push(String(payload))
    return true
  }
  const client: ClientSession = {
    socket,
    id: connectionId,
    name: "@worker",
    role: "member",
    domains: [],
    delivery: "push",
    pid: 4_332_199,
    launchId: null,
    launchParentPid: null,
    project: dir,
    projectName: "43321",
    projectId: "43321",
    claudeSessionId: null,
    peerSocket: null,
    conn: "socket",
    ctx: worker,
    registeredAt: Date.now(),
    lastActivityAt: Date.now(),
    recall: { sessionId: null, claudePid: null },
    protocolVersion: 11,
  }
  const h: Harness = {
    db,
    stmts,
    worker,
    peer,
    inserted,
    writes,
    async fanout(id) {
      const info = inserted.get(id)
      if (info === undefined) throw new Error(`no insert observed for ${id}`)
      await broadcast.toConnected(info)
    },
    attachWorker() {
      registry.attachTransport(connectionId, client)
    },
    close() {
      void scope[Symbol.asyncDispose]?.()
      socket.destroy()
      db.close()
      safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
    },
  }
  open.push(h)
  return h
}

const unread = (h: Harness) => readAttentionProjection(h.worker, "@worker").unreadRows.map((row) => row.id)
const deliveredAt = (h: Harness, id: string) =>
  (h.db.prepare("SELECT delivered_at AS at FROM messages WHERE id = ?").get(id) as { at: number | null }).at

/** The worker asks the peer; the peer answers with a response or verdict correlated to that request. */
function answerTo(h: Harness, type: "response" | "verdict") {
  const request = sendMessage(h.worker, "@peer", "review the change", "request")
  return sendMessage(h.peer, "@worker", "approved", type, undefined, undefined, "direct", {}, { reply: request.id })
}

describe("an answer the socket wrote with its body is read (#43321, @cto ca910efd item 2)", () => {
  for (const type of ["response", "verdict"] as const) {
    it(`a ${type} written to the push seat's socket is read with no act, no fetch and no turn end`, async () => {
      const h = harness()
      h.attachWorker()
      const answer = answerTo(h, type)
      expect(unread(h)).toContain(answer.id)
      await h.fanout(answer.id)
      expect(h.writes.some((line) => line.includes(answer.id))).toBe(true)
      expect(deliveredAt(h, answer.id)).not.toBeNull()
      expect(unread(h)).not.toContain(answer.id)
    })
  }

  // Under focus every attention response or verdict is delivered (an answer to the seat's own request settles it; a
  // verdict is actionable), so a skipped response is never an unread row today. What this pins is the per-row fact:
  // the cursor passes the skipped row, its delivered_at never does.
  it("a response the focus filter skipped gets no delivered_at, though a later write raises the seat's cursor past it", async () => {
    const h = harness()
    h.attachWorker()
    h.db.prepare("UPDATE sessions SET filter_mode = 'focus' WHERE id = 'sess-worker'").run()
    // Not an answer to the worker's own request, so focus does not wake it.
    const skipped = sendMessage(h.peer, "@worker", "an unsolicited answer", "response")
    await h.fanout(skipped.id)
    expect(h.writes.some((line) => line.includes(skipped.id))).toBe(false)
    const later = answerTo(h, "verdict")
    await h.fanout(later.id)
    const seq = h.db.prepare("SELECT last_delivered_seq AS seq FROM sessions WHERE id = 'sess-worker'").get() as {
      seq: number
    }
    expect(seq.seq).toBeGreaterThan(skipped.rowid)
    expect(deliveredAt(h, skipped.id)).toBeNull()
    expect(unread(h)).not.toContain(later.id)
  })

  it("rows the bodyless catch-up on attach covers stay unread: the wakeup carried no body", async () => {
    const h = harness()
    const first = answerTo(h, "response")
    const second = answerTo(h, "verdict")
    h.attachWorker()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const seq = h.db.prepare("SELECT last_delivered_seq AS seq FROM sessions WHERE id = 'sess-worker'").get() as {
      seq: number | null
    }
    expect(seq.seq ?? 0).toBeGreaterThanOrEqual(second.rowid)
    expect(deliveredAt(h, first.id)).toBeNull()
    expect(deliveredAt(h, second.id)).toBeNull()
    expect(unread(h)).toEqual(expect.arrayContaining([first.id, second.id]))
  })

  it("a request written to the socket is still unread until a fetch or the seat's own answer", async () => {
    const h = harness()
    h.attachWorker()
    const request = sendMessage(h.peer, "@worker", "do the thing", "request")
    await h.fanout(request.id)
    expect(unread(h)).toContain(request.id)
  })

  it("a pull seat is unchanged: an answer queued for it stays unread", async () => {
    const h = harness()
    h.db.prepare("UPDATE sessions SET delivery = 'pull' WHERE id = 'sess-worker'").run()
    const answer = answerTo(h, "response")
    await h.fanout(answer.id)
    expect(unread(h)).toContain(answer.id)
  })
})
