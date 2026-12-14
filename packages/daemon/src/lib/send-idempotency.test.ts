/**
 * @failure a retry of one client send creates a second durable message row.
 * @level l1
 * @consumer @tribe/protocol-halves-versioned-from-two-sources
 *
 * Restart makes an in-flight send retry routine. The client-owned message UUID
 * must therefore be the durable identity, and the daemon must ignore a replay
 * rather than minting a second row or reopening its response obligation.
 */

import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createTribeContext, type TribeContext } from "./context.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"

function makeContext(db: Database, stmts: TribeStatements): TribeContext {
  return createTribeContext({
    db,
    stmts,
    sessionId: "sess-sender",
    sessionRole: "member",
    initialName: "@chief",
    domains: [],
    claudeSessionId: null,
    claudeSessionName: null,
  })
}

function makeOpts(onlineNames: readonly string[] = []): HandlerOpts {
  const active = new Map(
    onlineNames.map((name, i) => [
      `sess-online-${i}`,
      {
        id: `sess-online-${i}`,
        name,
        pid: process.pid,
        cwd: "/repo",
        role: "member" as const,
        claudeSessionId: null,
        registeredAt: 1,
        launchId: null,
        launchParentPid: null,
        transportPids: [process.pid],
        pushTransportPids: [process.pid],
      },
    ]),
  )
  return {
    cleanup: () => undefined,
    userRenamed: false,
    setUserRenamed: () => undefined,
    getActiveSessionIds: () => new Set(active.keys()),
    hasActiveTransport: (sessionId) => active.has(sessionId),
    isReconnectGraceProtected: () => false,
    getActiveSessionInfo: () => [...active.values()],
  }
}

function parseToolJson(result: ReturnType<typeof handleToolCall>): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}"
  return JSON.parse(text) as Record<string, unknown>
}

describe("tribe.send idempotency", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-send-idempotency-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("stores one row when the same client UUID is retried across a cut", () => {
    const ctx = makeContext(db, stmts)
    const messageId = "2d4f1d92-50c5-4e38-9f6b-4f24d9ec9c72"
    const first = parseToolJson(
      handleToolCall(
        ctx,
        "tribe.send",
        { to: "@agent/7", message: "retry-safe", type: "notify", message_id: messageId },
        makeOpts(),
      ),
    )
    const second = parseToolJson(
      handleToolCall(
        ctx,
        "tribe.send",
        { to: "@agent/7", message: "retry-safe", type: "notify", message_id: messageId },
        makeOpts(),
      ),
    )

    expect(first).toMatchObject({ sent: true, id: messageId })
    expect(second).toMatchObject({ sent: true, id: messageId, deduplicated: true })
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE id = ?").get(messageId)).toEqual({ count: 1 })
  })

  it("dedups a recipient-list send per (message_id, recipient) across a daemon restart (#44370)", () => {
    const dbPath = join(tmpDir, "tribe.db")
    const messageId = "44370a01-50c5-4e38-9f6b-4f24d9ec9c72"
    const recipients = ["@agent/1", "@agent/2", "@agent/3"]
    const args = {
      to: recipients,
      message: "coordinate slice across three seats with one retry id",
      type: "request",
      fanout: "all",
      message_id: messageId,
    }

    const opts = makeOpts(recipients)
    const first = parseToolJson(handleToolCall(makeContext(db, stmts), "tribe.send", args, opts))
    expect(first).toMatchObject({
      sent: true,
      request_id: messageId,
    })
    expect(first.deduplicated).toBeUndefined()
    expect(Array.isArray(first.ids)).toBe(true)
    expect(new Set(first.ids as string[]).size).toBe(3)
    expect(first.deliveries).toMatchObject([
      { recipient: "@agent/1", deduplicated: false },
      { recipient: "@agent/2", deduplicated: false },
      { recipient: "@agent/3", deduplicated: false },
    ])

    // Reopen SQLite to simulate a daemon restart before the client retries under the same message_id.
    db.close()
    db = openDatabase(dbPath)
    stmts = createStatements(db)

    const second = parseToolJson(handleToolCall(makeContext(db, stmts), "tribe.send", args, opts))
    expect(second).toMatchObject({
      sent: true,
      id: (first.ids as string[])[0],
      ids: first.ids,
      request_id: messageId,
      deduplicated: true,
    })
    expect(second.deliveries).toMatchObject([
      { recipient: "@agent/1", deduplicated: true },
      { recipient: "@agent/2", deduplicated: true },
      { recipient: "@agent/3", deduplicated: true },
    ])
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE request = ?").get(messageId)).toEqual({
      count: 3,
    })
  })

  it("recovers cleanly after a crash between 1 of 3 inserts: 3 rows, 1 request_id, per-row deduplicated (#44370)", () => {
    const messageId = "44370a02-50c5-4e38-9f6b-4f24d9ec9c72"
    const firstRecipientArgs = {
      to: ["@agent/1"],
      message: "partial crash commit for recipient 1",
      type: "request",
      fanout: "all",
      message_id: messageId,
    }
    const opts = makeOpts(["@agent/1", "@agent/2", "@agent/3"])
    const partial = parseToolJson(handleToolCall(makeContext(db, stmts), "tribe.send", firstRecipientArgs, opts))
    expect(partial).toMatchObject({ sent: true, request_id: messageId })
    expect(partial.deduplicated).toBeUndefined()

    const retry = parseToolJson(
      handleToolCall(
        makeContext(db, stmts),
        "tribe.send",
        {
          to: ["@agent/1", "@agent/2", "@agent/3"],
          message: "partial crash commit for recipient 1",
          type: "request",
          fanout: "all",
          message_id: messageId,
        },
        opts,
      ),
    )
    expect(retry).toMatchObject({ sent: true, request_id: messageId })
    expect(retry.deduplicated).toBeUndefined()
    expect((retry.ids as string[])[0]).toBe((partial.ids as string[])[0])
    expect(new Set(retry.ids as string[]).size).toBe(3)
    expect(retry.deliveries).toMatchObject([
      { recipient: "@agent/1", deduplicated: true },
      { recipient: "@agent/2", deduplicated: false },
      { recipient: "@agent/3", deduplicated: false },
    ])
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE request = ?").get(messageId)).toEqual({
      count: 3,
    })
  })

  it("always derives per-recipient id for a 1-element list and keeps single-send unchanged (#44370)", () => {
    const messageId = "44370a03-50c5-4e38-9f6b-4f24d9ec9c72"
    const first = parseToolJson(
      handleToolCall(
        makeContext(db, stmts),
        "tribe.send",
        { to: ["@agent/7"], message: "one-element list send", type: "notify", message_id: messageId },
        makeOpts(),
      ),
    )
    expect(first.sent).toBe(true)
    expect(first.id).not.toBe(messageId)
    expect(first.ids).toEqual([first.id])
    expect(first.deliveries).toMatchObject([{ recipient: "@agent/7", deduplicated: false }])
    expect(first.deduplicated).toBeUndefined()

    const second = parseToolJson(
      handleToolCall(
        makeContext(db, stmts),
        "tribe.send",
        { to: ["@agent/7"], message: "one-element list send", type: "notify", message_id: messageId },
        makeOpts(),
      ),
    )
    expect(second).toMatchObject({ sent: true, id: first.id, ids: [first.id], deduplicated: true })
    expect(second.deliveries).toMatchObject([{ recipient: "@agent/7", deduplicated: true }])
  })

  it("refuses loudly when a message_id is reused for a different recipient set or after a single send (#44370)", () => {
    const listId = "44370a04-50c5-4e38-9f6b-4f24d9ec9c72"
    const opts = makeOpts(["@agent/1", "@agent/2", "@agent/3"])
    const initial = parseToolJson(
      handleToolCall(
        makeContext(db, stmts),
        "tribe.send",
        {
          to: ["@agent/1", "@agent/2"],
          message: "original list ask to two seats",
          type: "request",
          fanout: "all",
          message_id: listId,
        },
        opts,
      ),
    )
    expect(initial.sent).toBe(true)

    const swapped = parseToolJson(
      handleToolCall(
        makeContext(db, stmts),
        "tribe.send",
        {
          to: ["@agent/1", "@agent/3"],
          message: "different recipient set with same id",
          type: "request",
          fanout: "all",
          message_id: listId,
        },
        opts,
      ),
    )
    expect(swapped.error).toBe(`tribe.send: message_id ${listId} was already used for recipients [@agent/1, @agent/2]`)
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE request = ?").get(listId)).toEqual({ count: 2 })

    const singleId = "44370a05-50c5-4e38-9f6b-4f24d9ec9c72"
    expect(
      parseToolJson(
        handleToolCall(
          makeContext(db, stmts),
          "tribe.send",
          { to: "@agent/1", message: "single send first", type: "notify", message_id: singleId },
          makeOpts(),
        ),
      ).sent,
    ).toBe(true)
    const listAfterSingle = parseToolJson(
      handleToolCall(
        makeContext(db, stmts),
        "tribe.send",
        { to: ["@agent/1"], message: "reused as list", type: "notify", message_id: singleId },
        makeOpts(),
      ),
    )
    expect(listAfterSingle.error).toBe(`tribe.send: message_id ${singleId} was already used for recipients [@agent/1]`)
  })

  it("uses indexed lookups for the list message_id conflict check (#44370)", () => {
    const plan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT DISTINCT recipient FROM messages WHERE kind = 'direct' AND request = ?
           UNION
           SELECT DISTINCT recipient FROM messages_archive WHERE kind = 'direct' AND request = ?
           ORDER BY recipient ASC`,
        )
        .all("req-1", "req-1") as Array<{ detail: string }>
    ).map((row) => row.detail)
    expect(plan.some((line) => line.includes("idx_messages_request"))).toBe(true)
    expect(plan.some((line) => line.includes("idx_messages_archive_request_cover"))).toBe(true)
    expect(plan.some((line) => /\bSCAN\b/.test(line))).toBe(false)
  })
})
