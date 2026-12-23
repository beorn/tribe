/**
 * @failure @chief 62ffe525-6a39-4598-96c6-766b7d446255
 * @level unit
 * @consumer Tribe daemon send, MCP tool and one-shot CLI alike
 *
 * A ruling without its "Checked · Assumed" line carries no authority, so a
 * @cto response or verdict that carries none is refused before it is stored.
 */

import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { TribeRole } from "tribe-wire/lib/config"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"

function makeContext(
  db: Database,
  stmts: TribeStatements,
  name: string,
  sessionId: string,
  role: TribeRole,
): TribeContext {
  return createTribeContext({
    db,
    stmts,
    sessionId,
    sessionRole: role,
    initialName: name,
    domains: [],
    claudeSessionId: null,
    claudeSessionName: null,
    onMessageInserted: () => undefined,
  })
}

function makeOpts(): HandlerOpts {
  return {
    cleanup: () => undefined,
    userRenamed: false,
    setUserRenamed: () => undefined,
    getActiveSessionIds: () => new Set(),
    hasActiveTransport: () => false,
    isReconnectGraceProtected: () => false,
    getActiveSessionInfo: () => [],
  }
}

function parseToolJson(result: ReturnType<typeof handleToolCall>): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
  return JSON.parse(text) as Record<string, unknown>
}

describe("a @cto ruling carries its Checked · Assumed line", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements
  let cto: TribeContext
  let peer: TribeContext

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-cto-ruling-line-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
    cto = makeContext(db, stmts, "@cto", "sess-cto", "member")
    peer = makeContext(db, stmts, "@agent/8", "sess-agent-8", "member")
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("refuses a @cto verdict without the line and stores nothing", () => {
    const res = parseToolJson(
      handleToolCall(
        cto,
        "tribe.send",
        { to: "@agent/7", message: "Looks right to me. Ship it.", type: "verdict" },
        makeOpts(),
      ),
    )

    expect(String(res.error)).toContain("must carry its ruling line")
    expect(String(res.error)).toContain("Checked: … · Assumed: …")
    expect(res.sent).toBeUndefined()
    const rows = db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }
    expect(rows.n).toBe(0)
  })

  it("sends the same verdict once the line is there, and leaves other seats and types alone", () => {
    const ruled = parseToolJson(
      handleToolCall(
        cto,
        "tribe.send",
        {
          to: "@agent/7",
          message: "Checked: handlers.ts:1160 takes the body the CLI sends · Assumed: no other producer. Ship it.",
          type: "verdict",
        },
        makeOpts(),
      ),
    )
    expect(ruled.sent).toBe(true)

    const peerVerdict = parseToolJson(
      handleToolCall(
        peer,
        "tribe.send",
        { to: "@agent/7", message: "Looks right to me.", type: "verdict" },
        makeOpts(),
      ),
    )
    expect(peerVerdict.sent).toBe(true)

    const ctoNote = parseToolJson(
      handleToolCall(
        cto,
        "tribe.send",
        { to: "@agent/7", message: "FYI, no ruling here.", type: "notify" },
        makeOpts(),
      ),
    )
    expect(ctoNote.sent).toBe(true)
  })

  it("sends a single-line ruling whose line sits mid-sentence", () => {
    const res = parseToolJson(
      handleToolCall(
        cto,
        "tribe.send",
        {
          to: "@agent/7",
          message:
            "This is right as written. Checked: the handlers.ts diff at 6cbf84fa. Assumed: nothing else calls it.",
          type: "response",
        },
        makeOpts(),
      ),
    )

    expect(res.sent).toBe(true)
  })

  it("refuses a body that says Checked but no Assumed, and names the half that is missing", () => {
    const res = parseToolJson(
      handleToolCall(
        cto,
        "tribe.send",
        { to: "@agent/7", message: "Checked: handlers.ts:1160. Ship it.", type: "verdict" },
        makeOpts(),
      ),
    )

    expect(String(res.error)).toContain("has no Assumed:")
    expect(res.sent).toBeUndefined()
  })
})
