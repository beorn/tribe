/**
 * @failure #33867: a seat that sent a message but had not read its inbox was paged as never-reading, because
 *          nothing named when that seat itself last sent. `inbox-status` now carries `own_send_ts`.
 * @level l1
 * @consumer tribe daemon `cli_inbox_status` (`own_send_ts`), `tribe inbox-status`, coordination-watch.
 * @testonly the query plan is read from a fresh database with no sqlite_stat1, like the live one.
 */
import { assertSingleStatement } from "@bearly/sqlite"
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"

import { createStatements, openDatabase } from "./database.ts"

const dirs: string[] = []
const dbs: Database[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
})

function fresh(): { db: Database; stmts: ReturnType<typeof createStatements> } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tribe-33867-"))
  dirs.push(dir)
  const db = openDatabase(join(dir, "tribe.sqlite"))
  dbs.push(db)
  return { db, stmts: createStatements(db) }
}

describe("#33867 own_send_ts names when a seat last sent, cheaply", () => {
  it("answers the newest send of that seat only, and null for a seat that sent nothing", () => {
    const { db, stmts } = fresh()
    const insert = db.prepare(
      "INSERT INTO messages(id, type, sender, recipient, content, ts) VALUES (?, 'response', ?, '@chief', 'x', ?)",
    )
    insert.run("m1", "@dev/5", 1_000)
    insert.run("m2", "@dev/5", 9_000)
    insert.run("m3", "@others", 5_000)
    db.prepare(
      "INSERT INTO messages(id, type, sender, recipient, content, ts, kind) VALUES (?, 'event.session.joined', ?, '*', 'x', ?, 'event')",
    ).run("e1", "@dev/nobody", 9_500)
    expect((stmts.getOwnSendTs.get({ $name: "@dev/5" }) as { ts: number } | null)?.ts).toBe(9_000)
    expect(stmts.getOwnSendTs.get({ $name: "@dev/nobody" })).toBeNull()
  })

  it("is served by idx_messages_sender_ts, so no new index is needed", () => {
    const { db } = fresh()
    const plan = (
      db
        .prepare(
          assertSingleStatement(
            "EXPLAIN QUERY PLAN SELECT ts FROM (SELECT ts, kind FROM messages WHERE sender = ? ORDER BY ts DESC LIMIT 64) WHERE kind != 'event' ORDER BY ts DESC LIMIT 1",
          ),
        )
        .all("@dev/5") as { detail: string }[]
    )
      .map((row) => row.detail)
      .join(" | ")
    expect(plan).toContain("idx_messages_sender_ts")
    expect(plan).not.toContain("SCAN messages")
  })

  it("stays fast for a service name whose 100,000 rows are all events", () => {
    const { db, stmts } = fresh()
    const insert = db.prepare(
      "INSERT INTO messages(id, type, sender, recipient, content, ts, kind) VALUES (?, 'event.x', 'approve-run', '*', 'x', ?, 'event')",
    )
    db.transaction(() => {
      for (let index = 0; index < 100_000; index += 1) insert.run(`bulk-${index}`, index)
    })()
    const started = performance.now()
    expect(stmts.getOwnSendTs.get({ $name: "approve-run" })).toBeNull()
    expect(performance.now() - started).toBeLessThan(5)
  })
})
