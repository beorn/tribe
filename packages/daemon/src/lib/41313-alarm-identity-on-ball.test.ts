/**
 * @failure An alert page's ball id is a hash of its alarm key and generation, so once the page's ledger write is cut
 *          and the alarm clears, nothing can tell which alarm an open ball belongs to and it stays open forever
 *          (#41313, @cto e4d5208c). The page carries `alarm: {key, generation}`; the pending read hands it back.
 * @level l2
 * @consumer hab alert tick readAlertWireBalls (tribe.pending all)
 * @testonly none
 */
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"
import { sendMessage } from "./messaging.ts"
import { registerSession } from "./session.ts"

const SENDER = "@hab-alert-controller"
const SENDER_ID = "sess-41313-hab"
const RECIPIENT = "@dev/41313"
const RECIPIENT_ID = "sess-41313-dev"
const PROJECT_ID = "41313-proj"

type ToolJson = Record<string, unknown>
type PendingRow = { request_id: string; alarm?: unknown }

function makeContext(db: Database, stmts: TribeStatements, name: string, sessionId: string): TribeContext {
  return createTribeContext({
    db,
    stmts,
    sessionId,
    sessionRole: "member",
    initialName: name,
    domains: [],
    claudeSessionId: null,
    claudeSessionName: null,
  })
}

function makeOpts(): HandlerOpts {
  return {
    cleanup: () => undefined,
    userRenamed: false,
    setUserRenamed: () => undefined,
    getActiveSessionIds: () => new Set([SENDER_ID, RECIPIENT_ID]),
    hasActiveTransport: (sessionId) => sessionId === SENDER_ID || sessionId === RECIPIENT_ID,
    isReconnectGraceProtected: () => false,
    getActiveSessionInfo: () => [],
  }
}

function parseToolJson(result: ReturnType<typeof handleToolCall>): ToolJson {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
  return JSON.parse(text) as ToolJson
}

describe("an alert page's alarm identity rides its ball (#41313)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "alarm-41313-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
    const recipient = makeContext(db, stmts, RECIPIENT, RECIPIENT_ID)
    registerSession(recipient, PROJECT_ID, () => true, null, 1235, "push", "/repo", null, "claude")
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function send(args: Record<string, unknown>): ToolJson {
    const ctx = makeContext(db, stmts, SENDER, SENDER_ID)
    registerSession(ctx, PROJECT_ID, () => true, null, 1234, "push", "/repo", null, "claude")
    return parseToolJson(
      handleToolCall(
        ctx,
        "tribe.send",
        { to: RECIPIENT, type: "request", message: "Alert page: a seat went silent past its window.", ...args },
        makeOpts(),
      ),
    )
  }

  function pendingAll(): PendingRow[] {
    const ctx = makeContext(db, stmts, SENDER, SENDER_ID)
    return (parseToolJson(handleToolCall(ctx, "tribe.pending", { all: true, expired: false }, makeOpts())).pending ??
      []) as PendingRow[]
  }

  it("the ball a page opens lists its alarm; a ball without one lists none, and archiving keeps it", () => {
    // The row write goes through sendMessage; the send boundary that fills `classification.alarm` is pinned below.
    const ctx = makeContext(db, stmts, SENDER, SENDER_ID)
    const page = "Alert page: a seat went silent past its window."
    const alarm = { key: "@hh/tent/alarms|seat=@dev/9", generation: 1 }
    sendMessage(ctx, RECIPIENT, page, "request", undefined, undefined, "direct", { alarm }, { request: "hab-alarm-a" })
    sendMessage(ctx, RECIPIENT, page, "request", undefined, undefined, "direct", {}, { request: "plain-ball" })

    const byId = new Map(pendingAll().map((row) => [row.request_id, row]))
    expect(byId.get("hab-alarm-a")?.alarm).toEqual({ key: "@hh/tent/alarms|seat=@dev/9", generation: 1 })
    expect(byId.get("plain-ball")).not.toHaveProperty("alarm")

    const cutoff = Date.now() + 1_000
    stmts.archiveExpiredMessages.run({ $cutoff: cutoff, $archived_at: cutoff })
    stmts.deleteExpiredMessages.run({ $cutoff: cutoff })
    const archived = new Map(pendingAll().map((row) => [row.request_id, row]))
    expect(archived.get("hab-alarm-a")?.alarm).toEqual({ key: "@hh/tent/alarms|seat=@dev/9", generation: 1 })
  })

  it.each([
    [{ key: "", generation: 1 }, "alarm.key must be a non-empty string"],
    [{ key: "k", generation: 0 }, "alarm.generation must be a positive integer"],
    [{ key: "k", generation: 1.5 }, "alarm.generation must be a positive integer"],
    [{ key: "k", generation: 1, labels: {} }, "alarm carries unknown field(s): labels"],
    ["k:1", "alarm must be an object {key, generation}"],
  ])("refuses a malformed alarm %j by name and opens no ball", (alarm, why) => {
    expect(send({ request: "hab-alarm-bad", alarm }).error).toBe(`tribe.send: invalid alarm - ${why}`)
    expect(pendingAll()).toEqual([])
  })
})
