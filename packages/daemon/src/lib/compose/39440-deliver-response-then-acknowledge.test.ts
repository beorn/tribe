/**
 * @failure 39440 — the mailbox acknowledgement ran before the response existed on the wire, so a caller that
 *          had already given up (its 10 s CLI deadline expired) still had its rows retired: the next
 *          `tribe inbox` came back empty and the row surfaced only in the following read's event window.
 * @level l1
 * @consumer the daemon socket path (with-dispatcher parse loop).
 * @testonly none.
 */
import { describe, expect, it } from "vitest"

import { deliverResponseThenAcknowledge, type ResponseSocket } from "./deliver-response-then-acknowledge.ts"

type FakeWrite = { payload: string; callback?: (error?: Error | null) => void }

function fakeSocket(options: { destroyed?: boolean; writeError?: Error } = {}): {
  socket: ResponseSocket
  writes: FakeWrite[]
  setDestroyed: (destroyed: boolean) => void
} {
  const state = { destroyed: options.destroyed ?? false }
  const writes: FakeWrite[] = []
  const socket: ResponseSocket = {
    get destroyed() {
      return state.destroyed
    },
    write(payload: string, callback?: (error?: Error | null) => void) {
      writes.push({ payload, callback })
      return true
    },
  }
  return { socket, writes, setDestroyed: (destroyed) => (state.destroyed = destroyed) }
}

describe("39440 — deliver the response, then acknowledge the rows it carried", () => {
  it("runs the acknowledgements only after a successful write", () => {
    const { socket, writes } = fakeSocket()
    const acknowledged: string[] = []
    deliverResponseThenAcknowledge(socket, '{"ok":true}\n', [() => acknowledged.push("cursor")], {
      onWithheld: () => {
        throw new Error("should not withhold")
      },
    })

    expect(writes.map((write) => write.payload)).toEqual(['{"ok":true}\n'])
    expect(acknowledged).toEqual([])
    writes[0]!.callback?.()
    expect(acknowledged).toEqual(["cursor"])
  })

  it("withholds every acknowledgement when the caller's transport is already gone", () => {
    const { socket, writes } = fakeSocket({ destroyed: true })
    const reasons: string[] = []
    deliverResponseThenAcknowledge(socket, "{}\n", [() => reasons.push("ran")], {
      onWithheld: (reason) => reasons.push(reason),
    })

    expect(writes).toEqual([])
    expect(reasons).toEqual(["caller transport closed before the response"])
  })

  it("withholds when the write itself fails (the timed-out caller closed its socket)", () => {
    const { socket, writes } = fakeSocket()
    const withheld: string[] = []
    const acknowledged: string[] = []
    deliverResponseThenAcknowledge(socket, "{}\n", [() => acknowledged.push("cursor")], {
      onWithheld: (reason) => withheld.push(reason),
    })
    writes[0]!.callback?.(new Error("EPIPE"))

    expect(acknowledged).toEqual([])
    expect(withheld).toEqual(["response write failed: EPIPE"])
  })

  it("withholds when the socket closed while the write was in flight", () => {
    const { socket, writes, setDestroyed } = fakeSocket()
    const withheld: string[] = []
    deliverResponseThenAcknowledge(socket, "{}\n", [() => withheld.push("ran")], {
      onWithheld: (reason) => withheld.push(reason),
    })
    setDestroyed(true)
    writes[0]!.callback?.()

    expect(withheld).toEqual(["caller transport closed after the response"])
  })

  it("keeps running the other acknowledgements when one throws, and reports it", () => {
    const { socket, writes } = fakeSocket()
    const ran: string[] = []
    const failed: unknown[] = []
    deliverResponseThenAcknowledge(
      socket,
      "{}\n",
      [
        () => {
          throw new Error("db busy")
        },
        () => ran.push("stamp"),
      ],
      { onWithheld: () => {}, onAcknowledgeFailed: (error) => failed.push(error) },
    )
    writes[0]!.callback?.()

    expect(ran).toEqual(["stamp"])
    expect(failed).toHaveLength(1)
  })
})
