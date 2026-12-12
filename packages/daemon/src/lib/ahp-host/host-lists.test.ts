/**
 * @failure #44621: while someone views Lists, the Gateway's relayed catalogue ask is answered METHOD_NOT_FOUND (an
 *          error line every ~20 s, and Hightea marks the Tribe host unavailable), or a relayed row read or subscribe
 *          of a list Tribe does not share is answered as anything but Hightea's own "not shared" refusal.
 * @level l2
 * @consumer the ahp-host link's relayed list rows (host-lists.ts) against Hightea's Gateway (gateway.ts #hostCatalogue).
 * @testonly none: the rows are registered on the link's real tables and answered through startHostLink.
 */
import { describe, expect, it } from "vitest"
import { HostRefusal } from "./contract.ts"
import {
  HOST_LIST_RELAY_CATALOGUE,
  HOST_LIST_RELAY_CONTENT,
  HOST_LIST_RELAY_ID_PREFIX,
  HOST_LIST_RELAY_SUBSCRIBE,
  HOST_LIST_RELAY_UNSUBSCRIBE,
  registerHostLists,
} from "./host-lists.ts"
import { registerLinkRows } from "./index.ts"
import { type LinkSocket, startHostLink } from "./link.ts"
import { createHostTables } from "./tables.ts"

const WORKSPACE = "ws_44621"
const HOST = "host_tribe_44621"
const PRINCIPAL = { memberId: "mem_viewer" }

class MemorySocket implements LinkSocket {
  readyState = 0
  readonly sent: Record<string, any>[] = []
  readonly #listeners = new Map<string, Array<(event?: any) => void>>()
  addEventListener(type: string, listener: (event?: any) => void): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener])
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, any>)
  }
  close(): void {
    this.readyState = 3
  }
  emit(type: string, event?: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event)
  }
}

async function linked() {
  const socket = new MemorySocket()
  const infos: string[] = []
  const errors: string[] = []
  const tables = createHostTables()
  registerLinkRows(tables)
  registerHostLists(tables, WORKSPACE)
  const link = startHostLink({
    tables,
    origin: "https://hightea.example",
    workspaceId: WORKSPACE,
    hostId: HOST,
    secret: "s-44621",
    serverInfo: { name: "tribe", version: "0.0.0" },
    log: { info: (line) => infos.push(line), error: (line) => errors.push(line) },
    timers: { set: () => 0, clear: () => {} },
    jitter: () => 0.5,
    dial: () => socket,
  })
  socket.readyState = 1
  socket.emit("open")
  const ask = async (frame: Record<string, unknown>) => {
    socket.emit("message", { data: JSON.stringify({ jsonrpc: "2.0", ...frame }) })
    for (let tries = 0; tries < 50; tries += 1) {
      const answer = socket.sent.find((one) => one.id === frame.id)
      if (answer !== undefined) return answer
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    throw new Error(`no answer to ${String(frame.method)}`)
  }
  await ask({ id: "init", method: "initialize", params: { protocolVersions: ["1.1.0"] } })
  return { socket, infos, errors, ask, link }
}

describe("#44621: the Gateway's relayed list asks", () => {
  it("answers the relayed catalogue with no lists, on the relay id, and logs nothing", async () => {
    const h = await linked()
    try {
      const id = `${HOST_LIST_RELAY_ID_PREFIX}7d1c2f8e-0000-4000-8000-000000000001`
      expect(await h.ask({ id, method: HOST_LIST_RELAY_CATALOGUE, params: { principal: PRINCIPAL } })).toEqual({
        jsonrpc: "2.0",
        id,
        result: { lists: [] },
      })
      expect(h.errors).toEqual([])
      expect(h.infos.filter((line) => !line.includes("AHP_LINK_UP"))).toEqual([])
    } finally {
      h.link.stop()
    }
  })

  it("refuses a relayed row read or subscribe of any list by name, as Hightea's host refuses an unshared list, at info", async () => {
    const h = await linked()
    try {
      const channel = `ahp://${HOST}/x-hh-km-issues`
      const content = await h.ask({
        id: `${HOST_LIST_RELAY_ID_PREFIX}c1`,
        method: HOST_LIST_RELAY_CONTENT,
        params: { channel, list: "x-hh-km-issues", key: "issue-1", principal: PRINCIPAL },
      })
      expect(content.error).toEqual({
        code: -32009,
        message: `list x-hh-km-issues is not shared with team ${WORKSPACE}`,
        data: { code: "NOT_A_MEMBER" },
      })
      const subscribe = await h.ask({
        id: `${HOST_LIST_RELAY_ID_PREFIX}s1`,
        method: HOST_LIST_RELAY_SUBSCRIBE,
        params: { channel, list: "x-hh-km-issues", query: "", principal: PRINCIPAL },
      })
      expect(subscribe.error).toEqual({
        code: -32009,
        message: `list x-hh-km-issues is not shared with team ${WORKSPACE}`,
        data: { code: "NOT_A_MEMBER" },
      })
      // The Gateway lets go of a channel with a notification; this host held none, so it is not an unknown method.
      h.socket.emit("message", {
        data: JSON.stringify({ jsonrpc: "2.0", method: HOST_LIST_RELAY_UNSUBSCRIBE, params: { channel } }),
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(h.errors).toEqual([])
      expect(h.infos.filter((line) => line.includes("AHP_METHOD_REFUSED"))).toHaveLength(2)
    } finally {
      h.link.stop()
    }
  })

  it("refuses a relay with no member or no list, and a list ask without the relay id, by name", async () => {
    const h = await linked()
    try {
      expect(
        (await h.ask({ id: `${HOST_LIST_RELAY_ID_PREFIX}n1`, method: HOST_LIST_RELAY_CATALOGUE, params: {} })).error,
      ).toEqual({
        code: -32009,
        message: "the relayed catalogue names no member, so it lists nothing",
        data: { code: "NOT_A_MEMBER" },
      })
      expect(
        (
          await h.ask({
            id: `${HOST_LIST_RELAY_ID_PREFIX}n2`,
            method: HOST_LIST_RELAY_SUBSCRIBE,
            params: { channel: "c", list: "x", query: "" },
          })
        ).error,
      ).toEqual({
        code: -32009,
        message: "the relayed subscribe names no member, so list x is read for nobody",
        data: { code: "NOT_A_MEMBER" },
      })
      expect(
        (
          await h.ask({
            id: `${HOST_LIST_RELAY_ID_PREFIX}n3`,
            method: HOST_LIST_RELAY_CONTENT,
            params: { principal: PRINCIPAL },
          })
        ).error,
      ).toEqual({
        code: -32602,
        message: "a relayed content read names its channel, list and row key",
        data: { code: "REQUEST_INVALID" },
      })
      const bare = await h.ask({
        id: "not-a-relay",
        method: HOST_LIST_RELAY_CATALOGUE,
        params: { principal: PRINCIPAL },
      })
      expect(bare.error).toMatchObject({ code: -32602, data: { code: "REQUEST_INVALID" } })
      expect(bare.error.message).toContain(HOST_LIST_RELAY_ID_PREFIX)
      expect(h.errors).toEqual([])
    } finally {
      h.link.stop()
    }
  })

  it("names its refusals as HostRefusals with the code the Gateway reads", () => {
    const tables = createHostTables()
    registerHostLists(tables, WORKSPACE)
    const ctx = { notify: () => {}, linkUp: () => true, meta: undefined, requestId: `${HOST_LIST_RELAY_ID_PREFIX}x` }
    let caught: unknown
    try {
      void tables.handler(HOST_LIST_RELAY_SUBSCRIBE)?.({ list: "l", principal: PRINCIPAL }, ctx)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HostRefusal)
    expect((caught as HostRefusal).code).toBe("NOT_A_MEMBER")
  })
})
