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

const OWN_SEND_QUERY =
  "SELECT ts FROM (SELECT ts, kind FROM messages WHERE sender = ? ORDER BY ts DESC LIMIT 64) WHERE kind != 'event' ORDER BY ts DESC LIMIT 1"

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
      db.prepare(assertSingleStatement(`EXPLAIN QUERY PLAN ${OWN_SEND_QUERY}`)).all("@dev/5") as { detail: string }[]
    )
      .map((row) => row.detail)
      .join(" | ")
    expect(plan).toContain("idx_messages_sender_ts")
    expect(plan).not.toContain("SCAN messages")
  })

  it("reads only the newest 64 index rows of that name, so 64 later events hide an older message", () => {
    const { db, stmts } = fresh()
    const event = db.prepare(
      "INSERT INTO messages(id, type, sender, recipient, content, ts, kind) VALUES (?, 'event.x', '@dev/5', '*', 'x', ?, 'event')",
    )
    db.prepare(
      "INSERT INTO messages(id, type, sender, recipient, content, ts, kind) VALUES (?, 'response', '@dev/5', '@chief', 'x', ?, 'message')",
    ).run("m1", 1_000)
    db.transaction(() => {
      for (let index = 0; index < 63; index += 1) event.run(`e-${index}`, 2_000 + index)
    })()
    expect((stmts.getOwnSendTs.get({ $name: "@dev/5" }) as { ts: number } | null)?.ts).toBe(1_000)
    event.run("e-63", 3_000)
    expect(stmts.getOwnSendTs.get({ $name: "@dev/5" })).toBeNull()
  })
})
