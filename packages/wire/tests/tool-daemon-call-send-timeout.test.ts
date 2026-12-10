/**
 * @failure A tribe.send whose daemon answers after the client's 10 s deadline reports "timed out ...; check
 *   Tribe daemon health before retrying", with no message_id, though the daemon often wrote the row late. The
 *   sender reads it as "not sent" and resends a duplicate, or gives up on a send that did land (#43396: four
 *   such sends landed on 2026-12-09 23:24-23:26 PST while each reported a timeout).
 * @level l1 — fake DaemonClient at the callTribeTool boundary both MCP adapters share.
 * @consumer @i/21-wire/43396-tribe-send-false-timeout; stdio + http MCP adapters via callTribeTool.
 * @testonly none
 */
import { describe, expect, it, vi } from "vitest"

import { isDaemonCallTimeoutError, type DaemonClient } from "../src/client.ts"
import { callTribeTool } from "../src/lib/tool-daemon-call.ts"

const SEND_ARGS = { to: "@chief", message: "hello", type: "notify", summary: "hi" }

function fakeClient(call: (...args: never[]) => Promise<unknown>): DaemonClient {
  return { call } as unknown as DaemonClient
}

/** The client's own deadline error, as client.ts builds it (name + code are what classifiers read). */
function callTimeout(): Error {
  return Object.assign(
    new Error(
      'Request tribe.send timed out after 10000ms; check Tribe daemon health before retrying; stallSample={"pid":1}',
    ),
    { name: "DaemonCallTimeoutError", code: "TRIBE_DAEMON_CALL_TIMEOUT", method: "tribe.send", timeoutMs: 10000 },
  )
}

describe("callTribeTool send whose deadline passes before the daemon answers (#43396)", () => {
  it("says the send may have landed and names the message_id the daemon received, without retrying", async () => {
    const call = vi.fn().mockRejectedValue(callTimeout())
    const failure = (await callTribeTool(fakeClient(call), "send", { ...SEND_ARGS }).catch(
      (err: unknown) => err,
    )) as Error & { messageId?: unknown }

    expect(call).toHaveBeenCalledTimes(1)
    const sentId = (call.mock.calls[0]![1] as Record<string, unknown>).message_id
    expect(typeof sentId).toBe("string")
    // Still the typed timeout every classifier recognises.
    expect(isDaemonCallTimeoutError(failure)).toBe(true)
    expect(failure.messageId).toBe(sentId)
    expect(failure.message).toContain("may still have been written")
    expect(failure.message).toContain(`tribe fetch --ids ${String(sentId)}`)
    expect(failure.message).toContain(`same message_id ${String(sentId)}`)
    expect(failure.message).not.toContain("check Tribe daemon health before retrying")
    // The stall evidence the client sampled is kept.
    expect(failure.message).toContain('stallSample={"pid":1}')
  })

  it("names a caller-supplied message_id, the one a late daemon write stores", async () => {
    const call = vi.fn().mockRejectedValue(callTimeout())
    const failure = (await callTribeTool(fakeClient(call), "send", {
      ...SEND_ARGS,
      message_id: "client-uuid-43396",
    }).catch((err: unknown) => err)) as Error & { messageId?: unknown }

    expect((call.mock.calls[0]![1] as Record<string, unknown>).message_id).toBe("client-uuid-43396")
    expect(failure.messageId).toBe("client-uuid-43396")
    expect(failure.message).toContain("tribe fetch --ids client-uuid-43396")
  })

  it("tells a recipient-list sender to read its sent history, since a list carries no message_id", async () => {
    const call = vi.fn().mockRejectedValue(callTimeout())
    const failure = (await callTribeTool(fakeClient(call), "send", { ...SEND_ARGS, to: ["@a", "@b"] }).catch(
      (err: unknown) => err,
    )) as Error & { messageId?: unknown }

    expect(call).toHaveBeenCalledTimes(1)
    expect((call.mock.calls[0]![1] as Record<string, unknown>).message_id).toBeUndefined()
    expect(isDaemonCallTimeoutError(failure)).toBe(true)
    expect(failure.messageId).toBeNull()
    expect(failure.message).toContain("may still have been written")
    expect(failure.message).toContain("tribe fetch --from")
    expect(failure.message).not.toContain("check Tribe daemon health before retrying")
  })

  it("leaves a daemon refusal that is not a timeout untouched", async () => {
    const refusal = new Error("tribe.send: invalid delivery - must be 'push' or 'pull'")
    const call = vi.fn().mockRejectedValue(refusal)
    await expect(callTribeTool(fakeClient(call), "send", { ...SEND_ARGS })).rejects.toBe(refusal)
    expect(refusal.message).toBe("tribe.send: invalid delivery - must be 'push' or 'pull'")
  })
})
