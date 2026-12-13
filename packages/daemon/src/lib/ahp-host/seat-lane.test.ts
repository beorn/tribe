/**
 * @failure #44360: the joined host links without the seat lane: agent-wake@1 undeclared, x-hh/agents/list answering no seats, or an unreadable seat file answered as no seats.
 * @level l2
 * @consumer the ahp-host plugin wired by daemon-run.ts (seat-lane.ts) and the Hightea Gateway agents read.
 * @testonly none
 *
 * #44360 lanes 1+2 together: a joined ahp-host plugin with the seat lane declares agent-wake@1 on the one link and
 * answers the Gateway's x-hh/agents/list with the seat file's seats, connected = awake; the retired ahpd name is
 * refused by name; an unreadable seat file with no good read is refused AHP_SEATS_UNREADABLE, never "no seats".
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join as joinPath } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { TribeClientApi } from "../plugin-api.ts"
import { HOST_PING, HOST_PONG } from "./frames.ts"
import { createAhpHostPlugin } from "./index.ts"
import { seatLane } from "./seat-lane.ts"
import { SEAT_FILE_NAME } from "./seats.ts"
import { ensureHostSecret, teamPaths, writeJoinRecord } from "tribe-wire/lib/ahp-host-join"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

async function until(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type Frame = {
  id?: string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

async function joinedHost(seatFile: string | undefined) {
  const root = mkdtempSync(joinPath(tmpdir(), "ahp-seat-lane-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  // #44572: the team's own folder, teams/<workspaceId>/, under the host root.
  const paths = teamPaths(joinPath(root, "ahp-host"), "ws_hh")
  ensureHostSecret(paths)
  if (seatFile !== undefined) writeFileSync(joinPath(paths.dir, SEAT_FILE_NAME), seatFile)
  const frames: Frame[] = []
  let socket: Bun.ServerWebSocket<unknown> | undefined
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open(ws) {
        socket = ws
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "initialize:1",
            method: "initialize",
            params: { protocolVersions: ["1.1.0"] },
          }),
        )
      },
      message(ws, message) {
        if (String(message) === HOST_PING) return void ws.send(HOST_PONG)
        frames.push(JSON.parse(String(message)) as Frame)
      },
    },
  })
  cleanups.push(() => void server.stop(true))
  writeJoinRecord(paths, {
    origin: `http://127.0.0.1:${String(server.port)}`,
    workspaceId: "ws_hh",
    hostId: "host_tribe",
    state: "registered",
  })
  const logs: string[] = []
  const log = { info: (line: string) => logs.push(line), error: (line: string) => logs.push(line) }
  const lane = seatLane({ dir: paths.dir, log, pollMs: 20 })
  const api = {
    getActiveSessions: () => [{ name: "@dev/4", pid: 1, role: "member" }],
  } satisfies Partial<TribeClientApi> as TribeClientApi
  const changes: boolean[] = []
  const plugin = createAhpHostPlugin({
    dir: joinPath(root, "ahp-host"),
    writeAlert: () => {},
    lane: () => lane,
    onLinkChange: (up) => changes.push(up),
    link: { log, jitter: () => 0.5 },
  })
  const dispose = plugin.start(api)
  cleanups.push(() => {
    dispose?.()
    lane.current()?.close()
  })
  await until(() => changes.includes(true), "link up")
  // The link is up once its answer is sent; the fake Gateway reads it a moment later.
  await until(() => frames.some((frame) => frame.id === "initialize:1"), "the initialize answer")
  const ask = async (id: string, method: string, params: unknown) => {
    socket!.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    await until(() => frames.some((frame) => frame.id === id), `the answer to ${id}`)
    return frames.find((frame) => frame.id === id)!
  }
  return { frames, logs, ask, root }
}

it("declares agent-wake@1 on lane 1's link and answers the agents read with the seat file's seats, connected = awake", async () => {
  const host = await joinedHost(
    JSON.stringify({
      v: 1,
      workspaceId: "ws_hh",
      seats: [
        { seat: "@dev/4", memberId: "mem_dev4" },
        { seat: "@dev/9", memberId: "mem_dev9" },
      ],
    }),
  )
  const initialized = JSON.stringify(host.frames.find((frame) => frame.id === "initialize:1")?.result)
  expect(initialized).toContain("agent-wake@1")
  expect(initialized, "agents-changed@1 is declared (#44895)").toContain("agents-changed@1")
  const listed = await host.ask("list:1", "x-hh/agents/list", { reads: ["wake"] })
  expect(listed.error).toBeUndefined()
  const entries = (listed.result as { configuredAgents: { entries: { memberId: string; wake?: string }[] } })
    .configuredAgents.entries
  expect(entries.map(({ memberId, wake }) => [memberId, wake])).toEqual([
    ["mem_dev4", "awake"],
    ["mem_dev9", "unwakable"],
  ])
  const retired = await host.ask("list:2", "x-ahpd/agents/list", {})
  expect(JSON.stringify(retired.error)).toContain("METHOD_RETIRED")
  expect(host.logs.join("\n")).not.toContain("no seat roster is wired")
})

it("an unreadable seat file with no good read in this run refuses the agents read by name", async () => {
  const host = await joinedHost("{ not json")
  const listed = await host.ask("list:1", "x-hh/agents/list", { reads: ["wake"] })
  expect(listed.result).toBeUndefined()
  expect(JSON.stringify(listed.error)).toContain("AHP_SEATS_UNREADABLE")
})

it("emits one action x-ahpd-agents/changed notice when an unreadable seat file is repaired after a refused read (#44895)", async () => {
  const host = await joinedHost("{ not json")
  const seatsPath = joinPath(host.root, "ahp-host", "teams", "ws_hh", "ahp-seats.json")
  const notices = () =>
    host.frames.filter(
      (frame) =>
        frame.method === "action" &&
        (frame.params as { channel?: unknown; action?: { type?: unknown } } | undefined)?.channel ===
          "x-ahpd-agents://",
    )

  // First agents read is refused because the seat file is unreadable.
  const refused = await host.ask("list:1", "x-hh/agents/list", { reads: ["wake"] })
  expect(refused.result).toBeUndefined()
  expect(JSON.stringify(refused.error)).toContain("AHP_SEATS_UNREADABLE")
  expect(notices()).toEqual([])

  // Repairing the seat file emits one strict agents-changed@1 action frame over the live link.
  writeFileSync(
    seatsPath,
    JSON.stringify({
      v: 1,
      workspaceId: "ws_hh",
      seats: [{ seat: "@dev/4", memberId: "mem_dev4" }],
    }),
  )
  await until(() => notices().length > 0, "agents-changed action frame after seat-file repair")
  expect(notices()).toHaveLength(1)
  expect(notices()[0]).toMatchObject({
    method: "action",
    params: {
      channel: "x-ahpd-agents://",
      action: { type: "x-ahpd-agents/changed", seq: 0 },
    },
  })
})
