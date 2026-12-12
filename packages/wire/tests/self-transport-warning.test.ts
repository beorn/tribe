/**
 * The self-transport warning must tell a pull seat the truth (#44670): a
 * session with no registered push transport is the normal state of a seat that
 * reads on demand, not evidence it is down. The cure line names that read
 * first; relaunch belongs only to a seat that should be pushed, or to one
 * whose registered transport died.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { warnIfSelfTransportDown } from "../src/cli/self-transport-warning.ts"

function warn(status: Parameters<typeof warnIfSelfTransportDown>[1]): string {
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    warnIfSelfTransportDown("inbox-status", status)
    return error.mock.calls.map((call) => call.join(" ")).join("\n")
  } finally {
    error.mockRestore()
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("warnIfSelfTransportDown", () => {
  it("stays silent when the daemon names no transport state", () => {
    expect(warn({ session: "@dev/24" })).toBe("")
  })

  it("names a disconnected push transport, not a dead seat, for owner-unknown-no-transport", () => {
    const line = warn({
      session: "@dev/24",
      launch_id: "sid@1",
      transport_state: "disconnected",
      transport_reason: "owner-unknown-no-transport",
    })
    expect(line).toContain("push transport is disconnected")
    expect(line).toContain("normal state of a pull seat")
    expect(line).toContain("canonical inbox read")
    expect(line.indexOf("canonical inbox read")).toBeLessThan(line.indexOf("relaunch"))
  })

  it("keeps the relaunch cure for a registered transport whose processes died", () => {
    const line = warn({
      session: "@dev/24",
      launch_id: "sid@1",
      transport_state: "disconnected",
      transport_reason: "registered-transport-pids-dead",
    })
    expect(line).toContain("processes behind it are dead")
    expect(line).toContain("relaunch")
  })

  it("asks an identity-refused transport to reconnect as itself instead of relaunching", () => {
    const line = warn({
      session: "@dev/24",
      launch_id: "sid@1",
      transport_state: "disconnected",
      transport_reason: "transport-carries-another-seats-identity",
    })
    expect(line).toContain("carried ANOTHER seat's identity")
    expect(line).toContain("do not relaunch blindly")
  })
})
