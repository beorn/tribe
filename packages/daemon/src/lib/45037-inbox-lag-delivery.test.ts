/**
 * #45037 (@cto b535023c): `cadence.inbox_lag` publishes each seat's delivery class. A pull seat legitimately holds no
 * live transport between calls, so coordination-watch's bridge reader needs the class to tell a dropped push bridge
 * from a pull seat that is working.
 * @level l1
 * @consumer inboxLagProjection (cli_health / tribe.health cadence.inbox_lag)
 * @testonly none: real SQLite, real session rows, real createHealthCadenceMemo().project()
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase } from "./database.ts"
import { createHealthCadenceMemo } from "./health-cadence.ts"
import { registerSession } from "./session.ts"

describe("cadence.inbox_lag publishes the seat's delivery class (#45037)", () => {
  let tmpDir: string
  let db: Database

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-inbox-lag-delivery-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
  })

  afterEach(() => {
    db.close()
    safeRemoveSync(tmpDir, { within: realpathSync(tmpdir()), allowMissing: true })
  })

  function makeSeat(id: string, name: string, delivery: "push" | "pull"): TribeContext {
    const ctx = createTribeContext({
      db,
      stmts: createStatements(db),
      sessionId: id,
      initialName: name,
      sessionRole: "member",
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
    registerSession(ctx, name, () => true, undefined, process.pid, delivery, tmpDir)
    return ctx
  }

  function lagRow(projected: ReturnType<ReturnType<typeof createHealthCadenceMemo>["project"]>, seat: string) {
    const row = projected.inbox_lag.find((entry) => entry.session === seat)
    if (row === undefined) throw new Error(`no inbox_lag row for ${seat}`)
    return row
  }

  it("reads push and pull from the durable session rows", () => {
    makeSeat("sess-push", "@push-seat", "push")
    makeSeat("sess-pull", "@pull-seat", "pull")
    const projected = createHealthCadenceMemo().project(
      db,
      { now: Date.now(), connectedSessionNames: ["@push-seat", "@pull-seat"] },
      true,
    )
    expect(lagRow(projected, "@push-seat").delivery).toBe("push")
    expect(lagRow(projected, "@pull-seat").delivery).toBe("pull")
  })

  it("never invents pull for a value outside the class", () => {
    makeSeat("sess-legacy", "@legacy-seat", "push")
    db.prepare("UPDATE sessions SET delivery = 'legacy' WHERE name = ?").run("@legacy-seat")
    const projected = createHealthCadenceMemo().project(
      db,
      { now: Date.now(), connectedSessionNames: ["@legacy-seat"] },
      true,
    )
    expect(lagRow(projected, "@legacy-seat").delivery).toBe("push")
  })
})
