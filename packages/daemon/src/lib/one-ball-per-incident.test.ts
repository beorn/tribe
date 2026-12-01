/**
 * @failure removed Wire `--incident` write/read surfaces (`tribe.send` `incident`/`incident_data`/`if_current`,
 *          `tribe.pending` `emitter`) silently accept inputs instead of refusing loudly (#31086 slice 3c-2b).
 * @level l1
 * @consumer Tribe daemon RPC handlers (`handlers.ts`)
 * @testonly none
 */
import { describe, expect, it } from "vitest"
import { createTribeContext } from "./context.ts"
import { createStatements, openDatabase } from "./database.ts"
import { handleToolCall, type HandlerOpts } from "./handlers.ts"

function parseText(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>
}

describe("Wire --incident write and emitter-read surfaces are removed (#31086)", () => {
  it("refuses incident, incident_data, and if_current on tribe.send and emitter on tribe.pending", async () => {
    const db = openDatabase(":memory:")
    const stmts = createStatements(db)
    const ctx = createTribeContext({
      db,
      stmts,
      sessionId: "sender-1",
      sessionRole: "member",
      initialName: "@dev/1",
      domains: [],
      claudeSessionId: null,
      claudeSessionName: null,
    })
    const opts: HandlerOpts = {
      cleanup: () => undefined,
      userRenamed: false,
      setUserRenamed: () => undefined,
      getActiveSessionIds: () => new Set(),
      hasActiveTransport: () => false,
      isReconnectGraceProtected: () => false,
      getActiveSessionInfo: () => [],
    }
    try {
      const sendIncident = parseText(
        await handleToolCall(
          ctx,
          "tribe.send",
          {
            to: "@chief",
            message: "watcher alert body long enough to pass body length checks easily",
            type: "request",
            incident: { emitter: "workmon", subject: "svc", condition: "red" },
          },
          opts,
        ),
      )
      expect(String(sendIncident.error ?? "")).toContain("@gate/wire-incident-removed")
      expect(String(sendIncident.error ?? "")).toContain("Hab log rule")
      expect(String(sendIncident.error ?? "")).toContain("plain type=request")

      const sendData = parseText(
        await handleToolCall(
          ctx,
          "tribe.send",
          {
            to: "@chief",
            message: "plain message body with leftover incident_data payload",
            type: "notify",
            incident_data: { version: 1 },
          },
          opts,
        ),
      )
      expect(String(sendData.error ?? "")).toContain("@gate/wire-incident-removed")

      const sendIfCurrent = parseText(
        await handleToolCall(
          ctx,
          "tribe.send",
          {
            to: "@chief",
            message: "plain message body with leftover if_current payload",
            type: "notify",
            if_current: [],
          },
          opts,
        ),
      )
      expect(String(sendIfCurrent.error ?? "")).toContain("@gate/wire-incident-removed")

      const pendingEmitter = parseText(await handleToolCall(ctx, "tribe.pending", { emitter: "workmon" }, opts))
      expect(String(pendingEmitter.error ?? "")).toContain("@gate/wire-incident-removed")
      expect(String(pendingEmitter.error ?? "")).toContain("Hab log rule")
      expect(String(pendingEmitter.error ?? "")).toContain("plain type=request")
    } finally {
      db.close()
    }
  })
})
