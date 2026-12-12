/**
 * @failure #44360: the ahp-host plugin starts unjoined without saying so, or a terminal link state raises no alert / never clears.
 * @level l2
 * @consumer the ahp-host daemon plugin (index.ts) and the Hab alert stream.
 * @testonly none
 *
 * #44360 lane 1: the "ahp-host" daemon plugin. Unavailable by name until joined; joined, it links to the Gateway;
 * the terminal states (not joined, 4003, 4004) raise an alert observation and clear when the state does.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join as joinPath } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import type { TribeClientApi } from "../plugin-api.ts"
import { HOST_PONG, HOST_PING } from "./frames.ts"
import {
  ALERT_SYNC_INTERVAL_MS,
  alertSyncBucketKey,
  createEdgeAlertEmitter,
  parseAlertSyncOpenKeys,
} from "tribe-wire/lib/alert-observation"
import type { LinkTimers } from "./link.ts"
import {
  AHP_HOST_ALERT_EMITTER,
  AHP_TURN_LONG,
  ahpHostPlugins,
  createAhpHostPlugin,
  longTurnAlert,
  teamAlertSubject,
} from "./index.ts"
import { ensureHostSecret, teamPaths, teamsDir, writeJoinRecord } from "tribe-wire/lib/ahp-host-join"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** #44572: one team's folder (`teams/ws_plugin/`) under a fresh host root (`root`). */
function freshPaths() {
  const base = mkdtempSync(joinPath(tmpdir(), "ahp-plugin-"))
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
  const root = joinPath(base, "tribe", "ahp-host")
  return { ...teamPaths(root, "ws_plugin"), root }
}

const api = {} as TribeClientApi

function alertsOf(lines: readonly string[]) {
  return edgesOf(lines).map(
    (line) =>
      JSON.parse(line) as { emitter: string; condition: string; state: string; owner?: string; summary?: string },
  )
}

/** The edge lines alone: the periodic sync rows (state "sync") carry no condition. */
const edgesOf = (lines: readonly string[]) => lines.filter((line) => !line.includes('"state":"sync"'))
/** The sync rows, each as the open-set keys Hab's log rules read from it. */
const syncsOf = (lines: readonly string[]) =>
  lines
    .map((line) => JSON.parse(line) as { state: string; emitter: string; open: unknown })
    .filter((row) => row.state === "sync")
    .map((row) => [...(parseAlertSyncOpenKeys(row.emitter, row.open) ?? new Set(["(malformed)"]))])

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
    const plugin = createAhpHostPlugin({ dir: paths.root, writeAlert: (line) => lines.push(line) })
    expect(plugin.name).toBe("ahp-host")
    expect(plugin.available()).toBe(false)
    expect(plugin.unavailableReason?.()).toMatch(
      /^AHP_HOST_JOIN_MISSING: .*teams: this Tribe has joined no Hightea team/u,
    )
    expect(plugin.unavailableReason?.()).toContain(teamsDir(paths.root))
    const alerts = alertsOf(lines)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      emitter: AHP_HOST_ALERT_EMITTER,
      condition: "AHP_HOST_NOT_JOINED",
      state: "firing",
      owner: "@chief",
    })
    // A secret alone is still not joined: an incomplete team folder.
    ensureHostSecret(paths)
    expect(plugin.unavailableReason?.()).toMatch(/^AHP_HOST_JOIN_MISSING: /u)
  })

  // @cto 8782f679 row 5: a turn past TURN_LONG_MS pages @chief once through the plugin's edge-alert emitter, naming the
  // seat, the turn and its age, one alert per turn, resolved when that turn ends.
  it("a long turn's page is one edge alert per turn, owned by @chief, naming seat, turn and age, cleared at its end", () => {
    const lines: string[] = []
    const alerts = createEdgeAlertEmitter((line) => lines.push(line))
    const first = { seat: "@dev/30", turnId: "turn-1", deliveryId: "d1", ageMs: 2 * 60 * 60_000 }
    const second = { seat: "@dev/31", turnId: "turn-2", deliveryId: "d2", ageMs: 2 * 60 * 60_000 + 30_000 }
    alerts.emit(longTurnAlert(first, "firing"))
    alerts.emit(longTurnAlert(first, "firing"))
    alerts.emit(longTurnAlert(second, "firing"))
    alerts.emit(longTurnAlert({ ...first, ageMs: first.ageMs + 600_000 }, "resolved"))
    const rows = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(rows.map((row) => [row.subject, row.state])).toEqual([
      ["turn turn-1", "firing"],
      ["turn turn-2", "firing"],
      ["turn turn-1", "resolved"],
    ])
    expect(rows[0]).toMatchObject({
      emitter: AHP_HOST_ALERT_EMITTER,
      condition: AHP_TURN_LONG,
      owner: "@chief",
      level: "error",
      seat: "@dev/30",
      turn_id: "turn-1",
      delivery_id: "d1",
      age_ms: 7_200_000,
      summary:
        "AHP_TURN_LONG: @dev/30 has run Hightea turn turn-1 (delivery d1) for 120 min; the turn runs on (no cap ends it). Check the seat's pane",
    })
    expect(rows[2]).toMatchObject({
      level: "info",
      summary: "AHP_TURN_LONG: @dev/30 ended Hightea turn turn-1 after 130 min",
    })
    expect(longTurnAlert(first, "firing", "@cto").owner).toBe("@cto")
  })

  it("the daemon list holds no plugin for a Tribe that never joined, and the plugin once it has", () => {
    const paths = freshPaths()
    expect(ahpHostPlugins({ dir: paths.root, writeAlert: () => {} })).toEqual([])
    ensureHostSecret(paths)
    writeJoinRecord(paths, {
      origin: "https://h.example",
      workspaceId: "ws_plugin",
      hostId: "host_a",
      state: "registered",
    })
    const plugins = ahpHostPlugins({ dir: paths.root, writeAlert: () => {} })
    expect(plugins.map((plugin) => plugin.name)).toEqual(["ahp-host"])
    expect(plugins[0]?.available()).toBe(true)
  })

  it("names the affected team and missing host-secret in the startup refusal and alert", () => {
    const paths = freshPaths()
    writeJoinRecord(paths, {
      origin: "https://h.example",
      workspaceId: "ws_plugin",
      hostId: "host_a",
      state: "registered",
    })
    const lines: string[] = []
    const plugin = createAhpHostPlugin({ dir: paths.root, writeAlert: (line) => lines.push(line) })
    expect(plugin.available()).toBe(false)
    const reason = plugin.unavailableReason?.()
    expect(reason).toContain("ws_plugin")
    expect(reason).toContain("host-secret")
    expect(reason).toContain("tribe ahp join")
    expect(alertsOf(lines)).toMatchObject([
      { condition: "AHP_HOST_NOT_JOINED", summary: expect.stringContaining(reason!) },
    ])
  })

  it("names a secret file wider than 0600", () => {
    const paths = freshPaths()
    ensureHostSecret(paths)
    writeJoinRecord(paths, {
      origin: "https://h.example",
      workspaceId: "ws_plugin",
      hostId: "host_a",
      state: "registered",
    })
    chmodSync(paths.secret, 0o640)
    const plugin = createAhpHostPlugin({ dir: paths.root, writeAlert: () => {} })
    expect(plugin.available()).toBe(false)
    expect(plugin.unavailableReason?.()).toMatch(/^AHP_HOST_SECRET_EXPOSED: /u)
  })

  /** An in-process fake Gateway (never staging) that a temp state folder is joined to. */
  function fakeGateway(paths = freshPaths()) {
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
    return { paths, secret, opened, upgrades }
  }

  /** A joined plugin linked to an in-process fake Gateway (never staging), with a temp state folder. */
  async function joinedPlugin(gateway = fakeGateway(), socket?: string, lines: string[] = [], timers?: LinkTimers) {
    const { paths, secret, opened, upgrades } = gateway
    const logs: string[] = []
    const changes: boolean[] = []
    const plugin = createAhpHostPlugin({
      dir: paths.root,
      writeAlert: (line) => lines.push(line),
      onLinkChange: (up) => changes.push(up),
      link: {
        log: { info: (line) => logs.push(line), error: (line) => logs.push(line) },
        jitter: () => 0.5,
        ...(timers === undefined ? {} : { timers }),
      },
      ...(socket === undefined ? {} : { socket }),
    })
    expect(plugin.available()).toBe(true)
    let dispose = plugin.start(api)
    const stop = () => {
      dispose?.()
      dispose = undefined
    }
    cleanups.push(stop)
    await until(() => changes.includes(true), "link up")
    return { paths, secret, opened, upgrades, lines, logs, changes, stop }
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
      // #44572: the team's own subject clears too, as the team starts.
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

  // pmr-1211-J MED 1: a long-turn page is cleared only by its own turn's end, so a daemon that died mid-turn left it (and
  // @chief's ball) owed for good. The plugin states its whole open set at start and every ALERT_SYNC_INTERVAL_MS; Hab's
  // log rules clear every tribe-ahp-host bucket a sync row leaves out.
  it("page, kill, restart: the next start's sync row leaves the dead run's long-turn page out, so Hab clears it", async () => {
    const lines: string[] = []
    // The run that died: it paged a long turn and never wrote the resolve.
    createEdgeAlertEmitter((line) => lines.push(line)).emit(
      longTurnAlert({ seat: "@dev/30", turnId: "turn-dead", deliveryId: "d-dead", ageMs: 2 * 60 * 60_000 }, "firing"),
    )
    const syncs: Array<() => void> = []
    const realSet = (fn: () => void, ms: number) => setTimeout(fn, ms)
    const timers: LinkTimers = {
      set: (fn, ms) => (ms === ALERT_SYNC_INTERVAL_MS ? syncs.push(fn) : realSet(fn, ms)),
      clear: (handle) =>
        typeof handle === "number" ? undefined : clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
    const { opened, changes } = await joinedPlugin(fakeGateway(), undefined, lines, timers)
    const dead = alertSyncBucketKey({
      emitter: AHP_HOST_ALERT_EMITTER,
      subject: "turn turn-dead",
      condition: AHP_TURN_LONG,
      owner: "@chief",
    })
    expect(syncsOf(lines), "one sync row at start, stating nothing open").toEqual([[]])
    expect(syncsOf(lines).flat()).not.toContain(dead)
    // While running, each interval's row states what this run holds open (here a revoked link), and is re-armed.
    opened[0]!.close(4003, "HOST_REVOKED")
    await until(() => changes.length === 2, "link down")
    expect(syncs).toHaveLength(1)
    syncs.shift()!()
    expect(syncsOf(lines).at(-1)).toEqual([
      alertSyncBucketKey({
        emitter: AHP_HOST_ALERT_EMITTER,
        // #44572: one emitter, a subject per team.
        subject: teamAlertSubject({ workspaceId: "ws_plugin" }),
        condition: "AHP_LINK_REVOKED",
        owner: "@chief",
      }),
    ])
    expect(syncs, "the next sync is armed").toHaveLength(1)
  })

  // #44360 host lock: one Tribe per host identity. A second daemon reading the same state folder (a test daemon on the
  // runner's real HOME) dialed as the same host and the Gateway closed the first link 4000 "replaced".
  describe("host lock", () => {
    /** A plugin on `paths` whose every log line and dial is recorded; nothing here should dial. */
    function secondPlugin(paths: ReturnType<typeof freshPaths>) {
      const logs: string[] = []
      const errors: string[] = []
      const dials: string[] = []
      const plugin = createAhpHostPlugin({
        dir: paths.root,
        writeAlert: () => {},
        link: {
          log: { info: (line) => logs.push(line), error: (line) => errors.push(line) },
          dial: (url) => {
            dials.push(url)
            throw new Error("the refused plugin dialed")
          },
        },
      })
      return { plugin, logs, errors, dials }
    }

    it("a second plugin on a held state folder refuses AHP_HOST_HELD, naming the holder, before reading any host file", async () => {
      const first = await joinedPlugin(fakeGateway(), "/run/first/tribe.sock")
      // A secret read would now refuse SECRET_EXPOSED: the refusal below proves the lock is taken before any read.
      chmodSync(first.paths.secret, 0o640)
      const { plugin, errors, dials } = secondPlugin(first.paths)
      expect(plugin.available()).toBe(false)
      const held = `AHP_HOST_HELD: another Tribe (pid ${String(process.pid)}, socket /run/first/tribe.sock) is this host; this daemon serves no Hightea host`
      expect(plugin.unavailableReason?.()).toBe(held)
      expect(errors).toEqual([`ahp-host: ${held}`])
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(dials).toEqual([])
      expect(first.opened).toHaveLength(1)
    })

    it("stop releases the lock: the next plugin on the folder links", async () => {
      const gateway = fakeGateway()
      const first = await joinedPlugin(gateway)
      expect(secondPlugin(first.paths).plugin.available()).toBe(false)
      first.stop()
      const next = await joinedPlugin(gateway)
      expect(next.opened).toHaveLength(2)
    })

    const PLUGIN_INDEX = joinPath(dirname(fileURLToPath(import.meta.url)), "index.ts")
    const BUN_BIN = process.env.BUN_EXECUTABLE ?? "bun"
    const CHILD = `
      const dir = process.env.AHP_TEST_DIR
      const { createAhpHostPlugin } = await import(process.env.AHP_TEST_INDEX)
      const say = (line) => process.stderr.write(line + "\\n")
      const plugin = createAhpHostPlugin({ dir, socket: process.env.AHP_TEST_SOCKET, writeAlert: () => {}, link: { log: { info: say, error: say } } })
      if (plugin.available()) {
        plugin.start({})
        process.stdout.write("ACTIVE\\n")
      } else process.stdout.write("REFUSED " + plugin.unavailableReason() + "\\n")
      setInterval(() => {}, 1000)
    `

    /** A real daemon-like process running the plugin on `paths`; resolves with its first stdout line. */
    function childPlugin(paths: ReturnType<typeof freshPaths>, socket: string) {
      const child: ChildProcess = spawn(BUN_BIN, ["-e", CHILD], {
        env: { ...process.env, AHP_TEST_DIR: paths.root, AHP_TEST_INDEX: PLUGIN_INDEX, AHP_TEST_SOCKET: socket },
        stdio: ["ignore", "pipe", "pipe"],
      })
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
      cleanups.push(() => void child.kill("SIGKILL"))
      let stderr = ""
      child.stderr?.on("data", (chunk) => (stderr += String(chunk)))
      const said = new Promise<string>((resolve, reject) => {
        let stdout = ""
        child.stdout?.on("data", (chunk) => {
          stdout += String(chunk)
          const end = stdout.indexOf("\n")
          if (end >= 0) resolve(stdout.slice(0, end))
        })
        child.once("exit", (code) =>
          reject(new Error(`child exited ${String(code)} before saying anything: ${stderr}`)),
        )
      })
      return { child, said, exited }
    }

    it("a holder killed with SIGKILL frees the lock: the next plugin takes it and links", async () => {
      const gateway = fakeGateway()
      const holder = childPlugin(gateway.paths, "/run/holder/tribe.sock")
      expect(await holder.said).toBe("ACTIVE")
      await until(() => gateway.opened.length === 1, "the holder's link")
      const refused = secondPlugin(gateway.paths)
      expect(refused.plugin.available()).toBe(false)
      expect(refused.plugin.unavailableReason?.()).toContain(
        `AHP_HOST_HELD: another Tribe (pid ${String(holder.child.pid)}, socket /run/holder/tribe.sock)`,
      )
      holder.child.kill("SIGKILL")
      await holder.exited
      const next = await joinedPlugin(gateway)
      expect(next.opened).toHaveLength(2)
    })

    it("two started at once: exactly one takes the host and dials", async () => {
      const gateway = fakeGateway()
      const [a, b] = [childPlugin(gateway.paths, "/run/a/tribe.sock"), childPlugin(gateway.paths, "/run/b/tribe.sock")]
      const said = (await Promise.all([a.said, b.said])).toSorted()
      expect(said[0]).toBe("ACTIVE")
      // The loser may refuse before the winner names itself in host.lock.json, so only the code is pinned here.
      expect(said[1]).toMatch(/^REFUSED AHP_HOST_HELD: another Tribe \(/u)
      await until(() => gateway.opened.length >= 1, "the winner's link")
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(gateway.opened).toHaveLength(1)
    })
  })
})
