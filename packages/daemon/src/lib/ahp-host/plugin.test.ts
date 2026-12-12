/**
 * @failure #44360: the ahp-host plugin starts unjoined without saying so, or a terminal link state raises no alert / never clears.
 * @level l2
 * @consumer the ahp-host daemon plugin (index.ts) and the Hab alert stream.
 * @testonly none
 *
 * #44360 lane 1: the "ahp-host" daemon plugin. Unavailable by name until joined; joined, it links to the Gateway;
 * the terminal states (not joined, 4003, 4004) raise an alert observation and clear when the state does.
 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join as joinPath } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { TribeClientApi } from "../plugin-api.ts"
import { HOST_PONG, HOST_PING } from "./frames.ts"
import { AHP_HOST_ALERT_EMITTER, ahpHostPlugins, createAhpHostPlugin } from "./index.ts"
import { ahpHostPaths, ensureHostSecret, writeJoinRecord } from "tribe-wire/lib/ahp-host-join"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function freshPaths() {
  const root = mkdtempSync(joinPath(tmpdir(), "ahp-plugin-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return ahpHostPaths(joinPath(root, "tribe", "ahp-host"))
}

const api = {} as TribeClientApi

function alertsOf(lines: readonly string[]) {
  return lines.map(
    (line) =>
      JSON.parse(line) as { emitter: string; condition: string; state: string; owner?: string; summary?: string },
  )
}

async function until(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe("ahp-host plugin", () => {
  it("is unavailable until joined, naming the missing file, and raises AHP_HOST_NOT_JOINED once", () => {
    const paths = freshPaths()
    const lines: string[] = []
    const plugin = createAhpHostPlugin({ paths, writeAlert: (line) => lines.push(line) })
    expect(plugin.name).toBe("ahp-host")
    expect(plugin.available()).toBe(false)
    expect(plugin.unavailableReason?.()).toMatch(/^AHP_HOST_SECRET_MISSING: .*host-secret/u)
    expect(plugin.unavailableReason?.()).toContain(paths.secret)
    const alerts = alertsOf(lines)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      emitter: AHP_HOST_ALERT_EMITTER,
      condition: "AHP_HOST_NOT_JOINED",
      state: "firing",
      owner: "@chief",
    })
    // A secret alone is still not joined.
    ensureHostSecret(paths)
    expect(plugin.unavailableReason?.()).toMatch(/^AHP_HOST_JOIN_MISSING: /u)
  })

  it("the daemon list holds no plugin for a Tribe that never joined, and the plugin once it has", () => {
    const paths = freshPaths()
    expect(ahpHostPlugins({ paths, writeAlert: () => {} })).toEqual([])
    ensureHostSecret(paths)
    writeJoinRecord(paths, { origin: "https://h.example", workspaceId: "ws_a", hostId: "host_a", state: "registered" })
    const plugins = ahpHostPlugins({ paths, writeAlert: () => {} })
    expect(plugins.map((plugin) => plugin.name)).toEqual(["ahp-host"])
    expect(plugins[0]?.available()).toBe(true)
  })

  it("names a secret file wider than 0600", () => {
    const paths = freshPaths()
    ensureHostSecret(paths)
    writeJoinRecord(paths, { origin: "https://h.example", workspaceId: "ws_a", hostId: "host_a", state: "registered" })
    chmodSync(paths.secret, 0o640)
    const plugin = createAhpHostPlugin({ paths, writeAlert: () => {} })
    expect(plugin.available()).toBe(false)
    expect(plugin.unavailableReason?.()).toMatch(/^AHP_HOST_SECRET_EXPOSED: /u)
  })

  /** A joined plugin linked to an in-process fake Gateway (never staging), with a temp state folder. */
  async function joinedPlugin() {
    const paths = freshPaths()
    const secret = ensureHostSecret(paths)
    const opened: Array<Bun.ServerWebSocket<unknown>> = []
    const upgrades: Array<string | null> = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, srv) {
        upgrades.push(request.headers.get("authorization"))
        return srv.upgrade(request) ? undefined : new Response("no", { status: 400 })
      },
      websocket: {
        open(ws) {
          opened.push(ws)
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
          if (String(message) === HOST_PING) ws.send(HOST_PONG)
        },
      },
    })
    cleanups.push(() => void server.stop(true))
    writeJoinRecord(paths, {
      origin: `http://127.0.0.1:${String(server.port)}`,
      workspaceId: "ws_plugin",
      hostId: "host_plugin",
      state: "registered",
    })
    const lines: string[] = []
    const logs: string[] = []
    const changes: boolean[] = []
    const plugin = createAhpHostPlugin({
      paths,
      writeAlert: (line) => lines.push(line),
      onLinkChange: (up) => changes.push(up),
      link: { log: { info: (line) => logs.push(line), error: (line) => logs.push(line) }, jitter: () => 0.5 },
    })
    expect(plugin.available()).toBe(true)
    const dispose = plugin.start(api)
    cleanups.push(() => dispose?.())
    await until(() => changes.includes(true), "link up")
    return { secret, opened, upgrades, lines, logs, changes }
  }

  it("joined: clears not-joined, links up, and raises AHP_LINK_REVOKED on 4003 without redialing", async () => {
    const { secret, opened, upgrades, lines, logs, changes } = await joinedPlugin()
    expect(upgrades).toEqual([`Bearer ${secret}`])
    opened[0]!.close(4003, "HOST_REVOKED")
    await until(() => changes.length === 2, "link down")
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(opened).toHaveLength(1)
    const alerts = alertsOf(lines).map((alert) => `${alert.condition}:${alert.state}`)
    expect(alerts).toEqual([
      "AHP_HOST_NOT_JOINED:resolved",
      "AHP_LINK_REVOKED:resolved",
      "AHP_LINK_REFUSED:resolved",
      "AHP_LINK_REVOKED:firing",
    ])
    for (const line of [...lines, ...logs]) expect(line).not.toContain(secret)
  })

  it("a 4004 naming a COMPUTER_INSTALLATION_* code raises AHP_LINK_REFUSED saying the proof was refused", async () => {
    const { opened, lines, changes } = await joinedPlugin()
    opened[0]!.close(4004, "Host initialize failed: COMPUTER_INSTALLATION_KEY_UNREADABLE")
    await until(() => changes.length === 2, "link down")
    const refused = alertsOf(lines).filter(
      (alert) => alert.condition === "AHP_LINK_REFUSED" && alert.state === "firing",
    )
    expect(refused).toHaveLength(1)
    expect(refused[0]!.summary).toContain(
      "the Gateway refused this host's installation proof: COMPUTER_INSTALLATION_KEY_UNREADABLE",
    )
    expect(refused[0]!.summary).not.toContain("version")
  })
})
