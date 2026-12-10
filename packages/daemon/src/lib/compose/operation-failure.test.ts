/**
 * @failure  operation.failed names no throw site (type+code only) and a shutdown-race closed-db RangeError is
 *           logged as a WARN operation failure instead of a clean reconnect refusal.
 * @level    l1
 * @consumer #43790 — Wire register RangeError / plain-Error storm diagnostics.
 * @testonly none
 */

import { describe, expect, it } from "vitest"
import { failureStackFrames, isClosedDatabaseError } from "./operation-failure.ts"

describe("#43790 operation.failed diagnostics", () => {
  it("keeps stack frames but never the message line (a message can carry peer content)", () => {
    const err = new Error("peer-secret-payload sk-live-123")
    err.stack = [
      "Error: peer-secret-payload sk-live-123",
      "    at registerSession (session.ts:642:9)",
      "    at dispatchRequest (with-dispatcher.ts:2777:20)",
      "    at handleRequest (with-dispatcher.ts:2610:22)",
      "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
    ].join("\n")

    const frames = failureStackFrames(err)
    expect(frames).toEqual([
      "at registerSession (session.ts:642:9)",
      "at dispatchRequest (with-dispatcher.ts:2777:20)",
      "at handleRequest (with-dispatcher.ts:2610:22)",
    ])
    // The regression this guards: the message (peer content) must never leak into the diagnostic.
    expect(frames.join("\n")).not.toContain("peer-secret-payload")
    expect(frames.join("\n")).not.toContain("sk-live-123")
  })

  it("returns no frames for a non-Error value or a stackless Error", () => {
    expect(failureStackFrames("boom")).toEqual([])
    const bare = new Error("no stack")
    bare.stack = undefined
    expect(failureStackFrames(bare)).toEqual([])
  })

  it("recognises the closed-database shutdown race and nothing else", () => {
    expect(isClosedDatabaseError(new RangeError("Cannot use a closed database"))).toBe(true)
    expect(isClosedDatabaseError(new RangeError("Maximum call stack size exceeded"))).toBe(false)
    expect(isClosedDatabaseError(new Error("Cannot use a closed database"))).toBe(false)
    expect(isClosedDatabaseError("Cannot use a closed database")).toBe(false)
  })
})
