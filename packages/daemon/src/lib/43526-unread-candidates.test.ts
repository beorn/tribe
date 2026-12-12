/**
 * @failure #43526: the fleet unread read enumerated every direct recipient and walked every direct row per mailbox
 *          (59 MB of page reads per health call on a 2.8 GB copy). @cto 72857997 ruled it the first target: an exact
 *          recipient/count parity against the old enumeration, counted through a partial index of only the
 *          actionable/attention direct rows, before growth and response scans are addressed.
 * @level l1
 * @consumer getAllUnreadDms (tribe.health unread) and getUnreadDms (inbox status/fetch) via unreadAttentionSql
 * @testonly none: real SQLite, real sendMessage rows, the real projections; the plan is pinned with EXPLAIN QUERY PLAN.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, GET_ALL_UNREAD_DMS_SQL, openDatabase, type TribeStatements } from "./database.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

describe("the fleet unread read counts through the partial candidate index (#43526, @cto 72857997)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-43526-unread-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
  })

  afterEach(() => {
    db.close()
    safeRemoveSync(tmpDir, { within: realpathSync(tmpdir()), allowMissing: true })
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

  it("names exactly the old recipient list with the same counts, including an archived tracked ball", () => {
    const a = makeSeat("sess-a", "@a")
    const b = makeSeat("sess-b", "@b")
    const c = makeSeat("sess-c", "@c")

    sendMessage(b, "@a", "do the thing", "request")
    sendMessage(b, "@a", "fyi", "notify")
    sendMessage(b, "@a", "look here", "notify", undefined, undefined, "direct", { attentionRequired: true })
    sendMessage(a, "@a", "self note", "notify", undefined, undefined, "direct", { attentionRequired: true })
    sendMessage(b, "*", "fleet", "notify", undefined, undefined, "broadcast", { attentionRequired: true })
    sendMessage(c, "@b", "fyi b", "notify")
    const trackedToC = sendMessage(b, "@c", "answer me", "request")

    // The ball outlives its hot row (the retention comment on the qualifying-tail predicate):
    // archive and drop only the @c original, leaving pending_request to carry the mailbox.
    db.run("UPDATE messages SET ts = 0 WHERE id = ?", [trackedToC.id])
    stmts.archiveExpiredMessages.run({ $cutoff: 1, $archived_at: Date.now() })
    stmts.deleteExpiredMessages.run({ $cutoff: 1 })
    expect(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE recipient = '@c'").get()).toEqual({ n: 0 })

    const actual = (stmts.getAllUnreadDms.all() as Array<{ recipient: string; count: number }>).sort((left, right) =>
      left.recipient.localeCompare(right.recipient),
    )
    expect(actual).toEqual([
      { recipient: "@a", count: 2 },
      { recipient: "@c", count: 1 },
    ])

    // Parity with the enumeration this change replaced: every mailbox the full list named
    // (idx_messages_recipient_kind over messages UNION pending_request) still counts the same.
    const oldRecipients = (
      db
        .prepare(
          `SELECT DISTINCT recipient FROM messages INDEXED BY idx_messages_recipient_kind
           WHERE recipient != '*' AND kind = 'direct'
           UNION SELECT recipient FROM pending_request`,
        )
        .all() as Array<{ recipient: string }>
    ).map((row) => row.recipient)
    const expected = oldRecipients
      .map((recipient) => ({
        recipient,
        count: (stmts.getUnreadDms.get({ $name: recipient }) as { count: number }).count,
      }))
      .filter((row) => row.count > 0)
      .sort((left, right) => left.recipient.localeCompare(right.recipient))
    expect(expected).toEqual(actual)
  })

  it("pins the plan to the partial index on both the enumeration and each per-mailbox count", () => {
    const rows = db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${GET_ALL_UNREAD_DMS_SQL}`)).all() as Array<{
      detail: string
    }>
    const details = rows.map((row) => row.detail)
    expect(details).toMatchInlineSnapshot(`
      [
        "MATERIALIZE unread",
        "CO-ROUTINE recipients",
        "MERGE (UNION)",
        "LEFT",
        "SCAN messages USING INDEX idx_messages_unread_candidates",
        "RIGHT",
        "SCAN pending_request USING COVERING INDEX idx_pending_recipient",
        "SCAN n",
        "CORRELATED SCALAR SUBQUERY 18",
        "CO-ROUTINE (subquery-17)",
        "MERGE (UNION)",
        "LEFT",
        "SEARCH m USING COVERING INDEX idx_messages_unread_counts (recipient=? AND rowid>?)",
        "CORRELATED SCALAR SUBQUERY 9",
        "SEARCH mailbox_cursors USING INDEX sqlite_autoindex_mailbox_cursors_1 (recipient=?)",
        "CORRELATED SCALAR SUBQUERY 3",
        "SEARCH reply_message USING COVERING INDEX idx_messages_reply_retire (sender=? AND recipient=? AND reply=? AND rowid>?)",
        "CORRELATED SCALAR SUBQUERY 4",
        "SEARCH taking_request_message USING INDEX idx_messages_answer_ref_read (sender=? AND recipient=? AND ref=? AND rowid>?)",
        "CORRELATED SCALAR SUBQUERY 5",
        "SEARCH taking_message_message USING INDEX idx_messages_answer_ref_read (sender=? AND recipient=? AND ref=? AND rowid>?)",
        "CORRELATED SCALAR SUBQUERY 6",
        "SEARCH mr USING COVERING INDEX sqlite_autoindex_message_reads_1 (recipient=? AND message_id=?)",
        "CORRELATED SCALAR SUBQUERY 7",
        "SEARCH pending_ball USING INDEX idx_pending_recipient (recipient=?)",
        "CORRELATED SCALAR SUBQUERY 8",
        "MULTI-INDEX OR",
        "INDEX 1",
        "SEARCH pending_request USING INDEX idx_pending_recipient (recipient=?)",
        "INDEX 2",
        "SEARCH pending_request USING INDEX idx_pending_sender (sender=?)",
        "USE TEMP B-TREE FOR ORDER BY",
        "RIGHT",
        "SEARCH p USING INDEX idx_pending_recipient (recipient=?)",
        "SEARCH m USING INDEX sqlite_autoindex_messages_1 (id=?) LEFT-JOIN",
        "SEARCH a USING INDEX sqlite_autoindex_messages_archive_1 (id=?) LEFT-JOIN",
        "CORRELATED SCALAR SUBQUERY 11",
        "SEARCH taking_request_message USING INDEX idx_messages_answer_ref_read (sender=? AND recipient=? AND ref=? AND rowid>?)",
        "CORRELATED SCALAR SUBQUERY 12",
        "SEARCH taking_message_message USING INDEX idx_messages_answer_ref_read (sender=? AND recipient=? AND ref=? AND rowid>?)",
        "CORRELATED SCALAR SUBQUERY 13",
        "SEARCH taking_request_archived USING INDEX idx_messages_archive_answer_ref_read (sender=? AND recipient=? AND ref=?)",
        "CORRELATED SCALAR SUBQUERY 14",
        "SEARCH taking_message_archived USING INDEX idx_messages_archive_answer_ref_read (sender=? AND recipient=? AND ref=?)",
        "CORRELATED SCALAR SUBQUERY 15",
        "SEARCH mailbox_cursors USING INDEX sqlite_autoindex_mailbox_cursors_1 (recipient=?)",
        "CORRELATED SCALAR SUBQUERY 16",
        "SEARCH mr USING COVERING INDEX sqlite_autoindex_message_reads_1 (recipient=? AND message_id=?)",
        "USE TEMP B-TREE FOR ORDER BY",
        "SCAN (subquery-17)",
        "SCAN unread",
      ]
    `)
    expect(details).not.toContain("SCAN messages")
    expect(details.filter((detail) => detail.includes("idx_messages_recipient_kind"))).toEqual([])
  })
})
