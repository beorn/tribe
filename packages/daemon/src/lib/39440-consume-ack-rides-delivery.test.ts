/**
 * @failure 39440 — a consuming inbox read retired the rows it never delivered. `tribe inbox --consume` sent
 *          `cli_self_inbox_v1`, the daemon spent the client's 10 s deadline blocked in a SQLite write, the CLI
 *          gave up (TRIBE_DAEMON_CALL_TIMEOUT, @dev/18's hosted-0146-inbox.json), and the next read came back
 *          empty while the verdict row it had "received" only appeared in that second read's event window.
 *          The fetch handler advanced `mailbox_cursors.last_actionable_seq` inside itself, before the response
 *          was written; `socket.destroyed` cannot see a caller whose close is queued behind the same stall.
 * @level l2
 * @consumer tribe inbox --consume (cli_self_inbox_v1 → handleFetch), with-dispatcher delivery queue.
 * @testonly none: exercises the real SQLite statements through handleToolCall.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { handleToolCall, TRIBE_COORD_METHODS, type HandlerOpts } from "./handlers.ts"
import { registerSession } from "./session.ts"

const NOW = Date.now()

function parseToolResult(result: ReturnType<typeof handleToolCall>): Record<string, unknown> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>
}

function actionableIds(result: Record<string, unknown>): string[] {
  const attention = result.attention as { actionable_unread?: Array<{ id?: string }> } | null | undefined
  return (attention?.actionable_unread ?? []).map((row) => row.id ?? "").filter((id) => id.length > 0)
}

describe("39440 — a mailbox acknowledgement rides delivery of the response that carries the rows", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements
  let seat: TribeContext

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-39440-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
    seat = createTribeContext({
      db,
      stmts,
      sessionId: "sess-dev1",
      initialName: "@dev/1",
      sessionRole: "member",
      domains: ["silvercode"],
      claudeSessionId: null,
      claudeSessionName: null,
    })
    registerSession(seat, "@dev/1", () => true, undefined, process.pid, "push", tmpDir)
    insertRow({ id: "row-verdict", type: "verdict", sender: "yrd", recipient: "@dev/1" })
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeOpts(onDelivered?: (acknowledge: () => void) => void): HandlerOpts {
    const active = new Set([seat.sessionId])
    return {
      cleanup: () => {},
      userRenamed: false,
      setUserRenamed: () => {},
      getActiveSessionIds: () => new Set(active),
      hasActiveTransport: (id) => active.has(id),
      isReconnectGraceProtected: () => false,
      getActiveSessionInfo: () => [],
      ...(onDelivered === undefined ? {} : { onDelivered }),
    }
  }

  function insertRow(args: { id: string; type: string; sender: string; recipient: string }): number {
    const res = stmts.insertMessage.run({
      $id: args.id,
      $type: args.type,
      $sender: args.sender,
      $recipient: args.recipient,
      $kind: "direct",
      $content: `body-${args.id}`,
      $bead_id: null,
      $ref: null,
      $ts: NOW - 1_000,
      $delivery: "push",
      $topic: null,
      $room_id: null,
      $request: null,
      $reply: null,
      $summary: `summary-${args.id}`,
      $attention_required: 1,
      $wakes_owner: 0,
      $is_incident: 0,
      $incident_data: null,
      $between_personas: 1,
      $sender_authority: "verified",
      $session_id: "sess-yrd",
    })
    return Number(res.lastInsertRowid)
  }

  function cursor(): number {
    const row = db.prepare("SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = ?").get("@dev/1") as {
      last_actionable_seq: number | null
    } | null
    return row?.last_actionable_seq ?? 0
  }

  function consume(opts: HandlerOpts): Record<string, unknown> {
    return parseToolResult(handleToolCall(seat, TRIBE_COORD_METHODS.fetch, { limit: 50 }, opts))
  }

  it("retires nothing until the queued acknowledgement is delivered, then retires it once", () => {
    const queued: Array<() => void> = []
    const first = consume(makeOpts((acknowledge) => queued.push(acknowledge)))

    expect(actionableIds(first)).toContain("row-verdict")
    // One acknowledgement for the cursor, one for the "this mailbox was read" stamp.
    expect(queued).toHaveLength(2)
    expect(cursor()).toBe(0)

    // The caller never received the response: nothing was acknowledged, so the row is still its mail.
    expect(actionableIds(consume(makeOpts()))).toContain("row-verdict")

    // The response was delivered: the queued acknowledgement retires exactly that row.
    for (const acknowledge of queued) acknowledge()
    expect(cursor()).toBeGreaterThan(0)
    expect(actionableIds(consume(makeOpts()))).not.toContain("row-verdict")
  })

  it("leaves the rows unread when the delivery queue is dropped (a timed-out caller)", () => {
    consume(makeOpts(() => {}))
    expect(cursor()).toBe(0)
    expect(actionableIds(consume(makeOpts()))).toContain("row-verdict")
  })

  it("keeps the immediate acknowledgement for callers with no socket (MCP tools/call, tests)", () => {
    expect(actionableIds(consume(makeOpts()))).toContain("row-verdict")
    expect(cursor()).toBeGreaterThan(0)
    expect(actionableIds(consume(makeOpts()))).not.toContain("row-verdict")
  })
})
