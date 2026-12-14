/**
 * @failure  a producer registers on a launch id nobody gave it: a hab job's page producer on a minted id with no
 *           token, a seat-run producer under its own name beside the seat, or a tokenless hand run as a claimed
 *           producer, so no send says who really sent it
 * @level    l1
 * @consumer @i/2-agent-launch/25074-hab-signs-one-identity-token-per-launch (3d-1c, @cto 082a4259)
 * @testonly none
 *
 * sendAs is the one sender every non-seat producer shares. A hab service's token registers as that service, on its
 * token. A seat's token registers as the seat under the daemon's own launch tuple, so the send fans into the live
 * seat. No token refuses before the daemon, naming HAB_ID_TOKEN, the producer and the cure; nothing is minted.
 */
import { mkdtempSync, realpathSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  describeDaemonOutcome,
  launchSender,
  resolveLaunchSeatFromEnvironment,
  tribeDaemonCalls,
} from "../src/service-send.ts"
import { tryAcquireFlock } from "@bearly/flock"
import { serviceSendLockPath } from "../src/service-send.ts"
import { launchToken } from "./launch-token.ts"

const SEAT = "@dev/2"
const SEAT_SID = "7b1c0d2e-seat-sid"
/** The launch tuple the daemon keeps for the seat: its verified `<sid>@<gen>` key and the harness's pid. */
const SEAT_TUPLE = { launch_id: `${SEAT_SID}@3`, launch_parent_pid: 4242 }

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/** The token's actor claim, as the daemon's verifier reads it (act.sub). */
function actorOf(token: string): string | undefined {
  const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
    act?: { sub?: string }
  }
  return claims.act?.sub
}

/**
 * A daemon that keys each register on the launch id it was sent and lists that member, and refuses a register whose
 * token names another actor (identity-name-mismatch, as the daemon's with-dispatcher.ts does); it records every call.
 */
async function fakeDaemon(
  registrationRefusal?: string,
  undecidedRegisters = 0,
  /** #44809: answer register as an unidentified (`pending-*`) socket, refusing its sends as the daemon's #38022 gate does. */
  identificationRefusal?: string,
): Promise<{
  socketPath: string
  calls: Array<{ method: string; params: Record<string, unknown> }>
}> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "tribe-service-send-"))
  const socketPath = join(root, "tribe.sock")
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  let registered: Record<string, unknown> = {}
  let undecidedLeft = undecidedRegisters
  const server: Server = createServer((socket) => {
    let buffer = ""
    /** #44809: this transport's `pending-*` name, until a register identifies it. */
    let socketName = `pending-${Math.random().toString(16).slice(2)}`
    let unidentified = true
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (!line.trim()) continue
        const request = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> }
        const params = request.params ?? {}
        calls.push({ method: request.method, params })
        let result: unknown = { error: `unexpected call ${request.method}` }
        const actor = typeof params["idToken"] === "string" ? actorOf(params["idToken"]) : undefined
        // #44809: the daemon's #38022 gate in miniature — a socket that has not registered is `pending-*` and may not
        // send to a seat. An unidentified register reply leaves this transport under that name.
        if (request.method === "tribe.send" && unidentified) {
          result = {
            content: [
              {
                text: JSON.stringify({
                  error:
                    `tribe.send refused: ${socketName} is an unidentified socket, and sending ${String(params["type"] ?? "notify")} ` +
                    "to the seat @chief is not one of its rights; an unidentified socket may only send a notify or verdict " +
                    "to a non-seat mailbox (#38022)",
                }),
              },
            ],
          }
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
          continue
        }
        if (request.method === "register" && undecidedLeft > 0) {
          undecidedLeft--
          const error = {
            code: -32003,
            message: "register refused: the identity verdict is undecided (no verdict within 1000ms); retry",
            data: { kind: "unauthenticated", reason: "identity-undecided" },
          }
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error })}\n`)
          continue
        }
        if (request.method === "register" && registrationRefusal !== undefined) {
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: {
                code: -32003,
                message: registrationRefusal,
                data: { kind: "identity-contradicted" },
              },
            })}\n`,
          )
          continue
        }
        if (request.method === "register" && actor !== undefined && actor !== params["name"]) {
          const error = {
            code: -32602,
            message: `register refused: this transport claims ${String(params["name"])}, but its identity token names ${actor}`,
            data: { kind: "identity-name-mismatch" },
          }
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error })}\n`)
          continue
        }
        if (request.method === "register") {
          registered = params
          socketName = String(params["name"])
          unidentified = identificationRefusal !== undefined
          result = {
            name: params["name"],
            role: "member",
            principalClass: params["principalClass"],
            launchId: params["launchId"],
            launchParentPid: process.pid,
            ...(identificationRefusal === undefined
              ? { identified: true }
              : { identified: false, identificationRefusal }),
          }
        } else if (request.method === "tribe.members") {
          const row = {
            name: registered["name"],
            launch_id: registered["launchId"],
            launch_parent_pid: process.pid,
            transport_state: "connected",
            delivery: "pull",
            alive: true,
            cwd: registered["project"],
          }
          result = { content: [{ text: JSON.stringify({ sessions: [row] }) }] }
        } else if (request.method === "cli_inbox_status_by_launch_v1") {
          result =
            params["launch_id"] === SEAT_SID
              ? { content: [{ text: JSON.stringify({ session: SEAT, ...SEAT_TUPLE }) }] }
              : {
                  content: [
                    { text: JSON.stringify({ error: `no session holds launch ${String(params["launch_id"])}` }) },
                  ],
                }
        } else if (request.method === "tribe.send") {
          // The daemon refuses a send in-band: a JSON-RPC result whose content carries `error` (handlers.ts handleSend).
          result =
            params["message"] === "refuse me"
              ? { content: [{ text: JSON.stringify({ error: "tribe.send: invalid incident - subject is empty" }) }] }
              : { content: [{ text: JSON.stringify({ sent: true }) }] }
        } else if (request.method === "tribe.pending") {
          const payload =
            typeof params["close"] === "string"
              ? params["close"] === "refuse-close"
                ? { error: "tribe.pending: close refused for refuse-close" }
                : { scope: "owner", owner: params["owner"], closed: 1 }
              : params["emitter"] === "refused-emitter"
                ? { error: "incident policy refuses read for refused-emitter" }
                : { scope: "emitter", emitter: params["emitter"], count: 0, pending: [] }
          result = {
            content: [
              {
                text: JSON.stringify(payload),
              },
            ],
          }
        }
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => resolve())
  })
  cleanups.push(() => {
    server.close()
    safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
  })
  return { socketPath, calls }
}

describe("the one sender registers as what its launch's token names (25074 3d-1c)", () => {
  /**
   * @failure A register refusal is replaced by a timeout when the one-shot bootstrap retries its closed client.
   * @level l1
   * @consumer 28263 caller and shared outcome formatter preserve the daemon's instance-is-live rule
   * @testonly none
   */
  it("preserves a registration refusal through the caller and shared outcome formatter", async () => {
    const refusal = "instance-is-live: longproc-reading launch longproc-reading:probe generation 0 is not live"
    const { socketPath, calls } = await fakeDaemon(refusal)
    const outcome = await tribeDaemonCalls("longproc-reading", {
      socketPath,
      deadlineMs: 1000,
      env: { HAB_ID_TOKEN: launchToken("longproc-reading:probe", "longproc-reading", "service") },
    }).sendAs({ to: "@chief", message: "m" })
    expect(describeDaemonOutcome(outcome)).toContain(refusal)
    expect(calls.map((call) => call.method)).toEqual(["register"])
  })

  /**
   * @failure #38914: a service sender's register is refused as identity-undecided under load and the one-shot fails,
   * although the daemon has cached the landed verdict by the next ask (component-ci-reader 2026-11-27 02:55Z).
   * @level l1
   * @consumer registerLaunchSender's fixed-client path through tribeDaemonCalls (@cto d27b3068)
   */
  it("registers a service when its verdict lands on the second ask", async () => {
    const { socketPath, calls } = await fakeDaemon(undefined, 1)
    const outcome = await tribeDaemonCalls("component-ci-reader", {
      socketPath,
      deadlineMs: 5000,
      env: { HAB_ID_TOKEN: launchToken("component-ci-reader:launch", "component-ci-reader", "service") },
    }).sendAs({ to: "@chief", message: "m" })
    expect(outcome.kind).toBe("ok")
    // #43260: a one-shot service ends its launch, so the next sender on the same token takes the name at once.
    expect(calls.map((call) => call.method)).toEqual(["register", "register", "tribe.members", "tribe.send", "leave"])
    expect(calls.at(-1)?.params).toEqual({ reason: "harness-exited" })
  })

  /**
   * @failure #44809 (@cto ruling c8c81c33): registerLaunchSender returns while the daemon still holds the socket as a
   *           `pending-*` transport, so the send that follows is refused (#38022) and the page is lost. The sender must
   *           fail loud at the reply that says so, naming the socket and the daemon's reason, and never send.
   * @level    l1
   * @consumer the alert controller's page send (alertWireActuation) and every one-shot service producer.
   * @testonly none
   */
  it("fails loud and sends nothing when the register reply says the socket is still unidentified", async () => {
    const why = "identity verification is still running for this transport"
    const { socketPath, calls } = await fakeDaemon(undefined, 0, why)
    const outcome = await tribeDaemonCalls("hab-alert-controller", {
      socketPath,
      deadlineMs: 1000,
      env: { HAB_ID_TOKEN: launchToken("hab-alert-controller:launch", "hab-alert-controller", "service") },
    }).sendAs({ to: "@chief", message: "page", type: "request" })
    expect(outcome.kind).toBe("error")
    const message = outcome.kind === "error" ? outcome.message : ""
    expect(message).toContain("unidentified socket")
    expect(message).toContain(why)
    expect(message).toContain(socketPath)
    // The one-shot never sends on the socket the daemon left pending, and never tries the refused send either.
    expect(calls.filter((call) => call.method === "tribe.send")).toEqual([])
  })

  /**
   * @failure #44809: the first send after a register that identified the socket is admitted — the #38022 pending gate
   *           must not see a socket the daemon has already named.
   * @level    l1
   * @consumer the alert controller's page send (alertWireActuation), every one-shot service producer.
   * @testonly none
   */
  it("admits the first send after a register the daemon identified", async () => {
    const { socketPath, calls } = await fakeDaemon()
    const outcome = await tribeDaemonCalls("hab-alert-controller", {
      socketPath,
      deadlineMs: 1000,
      env: { HAB_ID_TOKEN: launchToken("hab-alert-controller:launch", "hab-alert-controller", "service") },
    }).sendAs({ to: "@chief", message: "page", type: "request" })
    expect(outcome.kind).toBe("ok")
    expect(calls.map((call) => call.method)).toEqual(["register", "tribe.members", "tribe.send", "leave"])
  })

  // One row per producer (@cto 6fd50bd0): the register name is the launch's own, the token's actor, never the
  // producer's. quota-wall's job and producer share a name; wait-watch and hab-page are sent by other jobs, so a send
  // that still claimed the producer name would be refused as identity-name-mismatch.
  for (const [producer, job] of [
    ["quota-wall", "quota-wall"],
    ["wait-watch", "attention-watch"],
    ["hab-page", "page-mailbox-projection"],
  ] as const) {
    it(`${producer}, sent by the ${job} job, registers as ${job} on that job's token, never a minted id`, async () => {
      const { socketPath, calls } = await fakeDaemon()
      const token = launchToken(`${job}:1790357359269`, job, "service")

      const outcome = await tribeDaemonCalls(producer, {
        socketPath,
        env: { HAB_ID_TOKEN: token },
      }).sendAs({ to: "@chief", message: "m" })

      expect(outcome.kind).toBe("ok")
      const register = calls.find((call) => call.method === "register")?.params
      expect(register?.["name"]).toBe(job)
      expect(register?.["idToken"]).toBe(token)
      expect(String(register?.["launchId"]).startsWith(`${job}:1790357359269`)).toBe(true)
      expect(calls.some((call) => call.method === "tribe.send")).toBe(true)
    })
  }

  it("a seat-run producer registers as the seat under the daemon's launch tuple with its launch token", async () => {
    const { socketPath, calls } = await fakeDaemon()
    const token = launchToken(SEAT_SID, SEAT)

    const outcome = await tribeDaemonCalls("onfail", {
      socketPath,
      env: { HAB_ID_TOKEN: token },
    }).sendAs({ to: "@chief", message: "m" })

    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "ok" })
    // #43260: a seat sender joined the seat's live launch; it never sends leave, which would end that launch.
    expect(calls.map((call) => call.method)).toEqual(["cli_inbox_status_by_launch_v1", "register", "tribe.send"])
    expect(calls[0]?.params).toEqual({ launch_id: SEAT_SID, id_token: token, persona: SEAT })
    expect(calls[1]?.params).toMatchObject({
      name: SEAT,
      launchId: SEAT_TUPLE.launch_id,
      launchParentPid: SEAT_TUPLE.launch_parent_pid,
    })
    // 26524: a verifier-backed daemon refuses an explicit persona without this launch's token.
    expect(calls[1]?.params).toHaveProperty("idToken", token)
  })

  it("a process with no token is refused before the daemon, naming HAB_ID_TOKEN, the producer and the cure", async () => {
    const { socketPath, calls } = await fakeDaemon()

    const outcome = await tribeDaemonCalls("quota-wall", { socketPath, env: {} }).sendAs({ to: "@chief", message: "m" })

    expect(outcome.kind).toBe("error")
    const message = outcome.kind === "error" ? outcome.message : ""
    expect(message).toMatch(/^quota-wall: no identity token \(HAB_ID_TOKEN\) to send as; run it from a hab seat/)
    expect(calls).toEqual([])
  })

  it("a send the daemon refuses in-band is a refused outcome carrying the refusal, never ok", async () => {
    const { socketPath } = await fakeDaemon()

    const outcome = await tribeDaemonCalls("onfail", {
      socketPath,
      env: { HAB_ID_TOKEN: launchToken(SEAT_SID, SEAT) },
    }).sendAs({ to: "@chief", message: "refuse me" })

    expect(outcome).toEqual({ kind: "refused", refusal: "tribe.send: invalid incident - subject is empty" })
  })

  it("closeAs registers on the launch token, calls tribe.pending {owner, close}, and surfaces in-band refusals", async () => {
    const { socketPath, calls } = await fakeDaemon()
    const token = launchToken("controller-down-alarm:launch", "controller-down-alarm", "service")

    const closed = await tribeDaemonCalls("controller-down-alarm", {
      socketPath,
      env: { HAB_ID_TOKEN: token },
    }).closeAs("@chief", "controller-down:hab:unit:habd")

    expect(closed.kind).toBe("ok")
    expect(calls.map((call) => call.method)).toEqual(["register", "tribe.members", "tribe.pending", "leave"])
    expect(calls[0]?.params).toMatchObject({ name: "controller-down-alarm", idToken: token })
    expect(calls[2]?.params).toEqual({ owner: "@chief", close: "controller-down:hab:unit:habd" })

    const refused = await tribeDaemonCalls("controller-down-alarm", {
      socketPath,
      env: { HAB_ID_TOKEN: token },
    }).closeAs("@chief", "refuse-close")

    expect(refused).toEqual({ kind: "refused", refusal: "tribe.pending: close refused for refuse-close" })

    const tokenless = await tribeDaemonCalls("controller-down-alarm", { socketPath, env: {} }).closeAs(
      "@chief",
      "controller-down:hab:unit:habd",
    )
    expect(tokenless.kind === "error" ? tokenless.message : "").toMatch(/controller-down-alarm: no identity token/)
  })

  it("a tokenless standalone caller of launchSender fails by name, with no daemon to ask", () => {
    expect(() => launchSender("standalone-tool", {})).toThrow(
      /^standalone-tool: no identity token \(HAB_ID_TOKEN\) to send as; run it from a hab seat, or as the hab service/,
    )
  })

  it("a malformed token is refused before the daemon, by name", async () => {
    const { socketPath, calls } = await fakeDaemon()

    const outcome = await tribeDaemonCalls("quota-wall", { socketPath, env: { HAB_ID_TOKEN: "not-a-jwt" } }).sendAs({
      to: "@chief",
      message: "m",
    })

    expect(outcome.kind === "error" ? outcome.message : "").toMatch(/^quota-wall: HAB_ID_TOKEN is malformed: /)
    expect(calls).toEqual([])
  })

  it("resolveLaunchSeatFromEnvironment resolves the seat tuple without receipt:true and honors TRIBE_SESSION_NAME / TRIBE_NAME", async () => {
    const { socketPath, calls } = await fakeDaemon()
    const token = launchToken(SEAT_SID, SEAT)

    const outcome = await resolveLaunchSeatFromEnvironment({
      socketPath,
      env: { HAB_ID_TOKEN: token, TRIBE_SESSION_NAME: SEAT },
    })

    expect(outcome).toMatchObject({
      kind: "ok",
      value: {
        session: SEAT,
        launchId: SEAT_TUPLE.launch_id,
        launchParentPid: SEAT_TUPLE.launch_parent_pid,
      },
    })
    expect(calls).toEqual([
      {
        method: "cli_inbox_status_by_launch_v1",
        params: { launch_id: SEAT_SID, id_token: token, persona: SEAT },
      },
    ])
    expect("receipt" in (calls[0]?.params ?? {})).toBe(false)
  })

  it("resolveLaunchSeatFromEnvironment refuses a missing or malformed token before any daemon call", async () => {
    const { socketPath, calls } = await fakeDaemon()

    const missing = await resolveLaunchSeatFromEnvironment({ socketPath, env: {} })
    expect(missing.kind).toBe("error")
    expect(missing.kind === "error" ? missing.message : "").toMatch(/HAB_ID_TOKEN/)
    expect(calls).toEqual([])

    const malformed = await resolveLaunchSeatFromEnvironment({
      socketPath,
      env: { HAB_ID_TOKEN: "not-a-jwt" },
    })
    expect(malformed.kind).toBe("error")
    expect(malformed.kind === "error" ? malformed.message : "").toMatch(/not a three-part JWT/)
    expect(calls).toEqual([])
  })
})

describe("an absent daemon names the socket dialed and its source (#39598)", () => {
  it.each([
    { source: "TRIBE_SOCKET", override: true },
    { source: "default $XDG_RUNTIME_DIR/tribe.sock", override: false },
  ])("names the path from $source", async ({ source, override }) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "tribe-absent-"))
    cleanups.push(() => safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true }))
    const socketPath = join(root, override ? "configured.sock" : "tribe.sock")
    vi.stubEnv("XDG_RUNTIME_DIR", root)
    vi.stubEnv("TRIBE_SOCKET", override ? socketPath : undefined)
    try {
      const calls = tribeDaemonCalls("absent-daemon-test", { deadlineMs: 750 })
      vi.stubEnv("TRIBE_SOCKET", join(root, "later.sock"))

      const outcome = await calls.members()

      expect(outcome.kind).toBe("no-daemon")
      expect(describeDaemonOutcome(outcome)).toBe(`no daemon at ${socketPath} (${source})`)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

/** A daemon that accepts the connection and never answers: every call on it times out. */
async function silentDaemon(): Promise<string> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "tribe-silent-"))
  const socketPath = join(root, "tribe.sock")
  const server: Server = createServer(() => {})
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => resolve())
  })
  cleanups.push(() => {
    server.close()
    safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
  })
  return socketPath
}

describe("a timed-out read says how long it waited and what it was reading (33937)", () => {
  /**
   * @failure A read that times out prints only "timed out": no duration and no call, so whoever reads the failure
   *          cannot tell a slow daemon from a dead one or which read stalled (19:41 longproc-reading occurrence).
   * @level l1
   * @consumer longproc-reading's incidents read and every tribeDaemonCalls caller, through describeDaemonOutcome
   * @testonly none
   */
  it.each([
    ["members", "tribe.members", (calls: ReturnType<typeof tribeDaemonCalls>) => calls.members()],
    [
      "sendAs",
      "tribe.send",
      (calls: ReturnType<typeof tribeDaemonCalls>) => calls.sendAs({ to: "@chief", message: "m" }),
    ],
    [
      "closeAs",
      "tribe.pending",
      (calls: ReturnType<typeof tribeDaemonCalls>) => calls.closeAs("@chief", "controller-down:hab:unit:habd"),
    ],
  ])("%s names the wait and the call", async (_name, call, run) => {
    const socketPath = await silentDaemon()
    const outcome = await run(
      tribeDaemonCalls("longproc-reading", {
        socketPath,
        deadlineMs: 300,
        env: { HAB_ID_TOKEN: launchToken("longproc-reading:probe", "longproc-reading", "service") },
      }),
    )
    expect(outcome.kind).toBe("timeout")
    expect(describeDaemonOutcome(outcome)).toBe(`timed out after 0.3 s reading ${call}`)
  })
})

/**
 * #43642: a daemon that holds each name for one live connection, as the real one does (deduplicateName,
 * with-dispatcher.ts): a register while another connection holds the name is refused name-conflict; leave or a close
 * frees it. A send whose message is "slow" answers after `slowMs`, so its sender holds the name that long.
 */
async function nameKeepingDaemon(slowMs: number): Promise<{ socketPath: string; refusals: string[]; sent: string[] }> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "tribe-service-names-"))
  const socketPath = join(root, "tribe.sock")
  const refusals: string[] = []
  const sent: string[] = []
  const holders = new Map<string, Socket>()
  const server: Server = createServer((socket) => {
    let buffer = ""
    let mine: { name: string; launchId: unknown } | undefined
    const free = () => {
      if (mine !== undefined && holders.get(mine.name) === socket) holders.delete(mine.name)
    }
    socket.on("close", free)
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (!line.trim()) continue
        const request = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> }
        const params = request.params ?? {}
        const answer = (result: unknown) => {
          if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
        }
        if (request.method === "register") {
          const name = String(params["name"])
          if (holders.has(name)) {
            refusals.push(name)
            const message = `Name "${name}" is already taken by live pid ${String(process.pid)}`
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message } })}\n`)
            continue
          }
          holders.set(name, socket)
          mine = { name, launchId: params["launchId"] }
          answer({
            name,
            role: "member",
            principalClass: params["principalClass"],
            launchId: params["launchId"],
            launchParentPid: process.pid,
          })
        } else if (request.method === "tribe.members") {
          const row = {
            name: mine?.name,
            launch_id: mine?.launchId,
            launch_parent_pid: process.pid,
            transport_state: "connected",
            delivery: "pull",
            alive: true,
          }
          answer({ content: [{ text: JSON.stringify({ sessions: [row] }) }] })
        } else if (request.method === "tribe.send") {
          const message = String(params["message"])
          const done = () => {
            sent.push(message)
            answer({ content: [{ text: JSON.stringify({ sent: true }) }] })
          }
          if (message === "slow") setTimeout(done, slowMs)
          else done()
        } else if (request.method === "leave") {
          free()
          answer({ left: true })
        } else {
          answer({ error: `unexpected call ${request.method}` })
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => resolve())
  })
  cleanups.push(() => {
    server.close()
    safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
  })
  return { socketPath, refusals, sent }
}

describe("two senders of one service on one host take its name in turn (#43642)", () => {
  /**
   * @failure Yrd's notify drain, a release worker and the release outbox all send as "yrd-hightea"; when two overlap,
   *          the daemon refuses the later register name-conflict and its message is lost (07:28:53 PST 2026-12-10)
   * @level l1
   * @consumer every service one-shot through registerLaunchSender: tribe.fetch, tribe.send, incident-send, sendAs
   */
  it("a sender that starts while another holds the name waits for it, and both messages arrive with no refusal", async () => {
    const { socketPath, refusals, sent } = await nameKeepingDaemon(700)
    const env = { HAB_ID_TOKEN: launchToken("yrd-hightea:launch", "yrd-hightea", "service") }
    const first = tribeDaemonCalls("yrd-notify", { socketPath, deadlineMs: 5000, env }).sendAs({
      to: "@dev/30",
      message: "slow",
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const second = tribeDaemonCalls("release-on-merge", { socketPath, deadlineMs: 5000, env }).sendAs({
      to: "@dev/hallo",
      message: "m",
    })
    const outcomes = await Promise.all([first, second])
    expect(
      outcomes.map((outcome) => outcome.kind),
      JSON.stringify(outcomes),
    ).toEqual(["ok", "ok"])
    expect(refusals).toEqual([])
    expect(sent).toEqual(["slow", "m"])
  })

  it("a sender that waits past the deadline is refused loud, naming the lock and its holders, and sends nothing", async () => {
    const { socketPath, refusals, sent } = await nameKeepingDaemon(0)
    const held = tryAcquireFlock(serviceSendLockPath(socketPath, "yrd-hightea"))
    expect(held).not.toBeNull()
    cleanups.push(() => held?.release())
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const env = { HAB_ID_TOKEN: launchToken("yrd-hightea:launch", "yrd-hightea", "service") }
      const waiting = tribeDaemonCalls("release-on-merge", { socketPath, deadlineMs: 60_000, env }).sendAs({
        to: "@dev/hallo",
        message: "m",
      })
      // The connect is real socket I/O; the clock moves only between real turns, so the 20 s deadline is set first.
      let settled: Awaited<typeof waiting> | undefined
      void waiting.then((outcome) => {
        settled = outcome
      })
      for (let step = 0; step < 60 && settled === undefined; step++) {
        await new Promise((resolve) => setImmediate(resolve))
        await vi.advanceTimersByTimeAsync(500)
      }
      const outcome = await waiting
      expect(outcome.kind).toBe("error")
      expect(describeDaemonOutcome(outcome)).toMatch(
        /could not register service yrd-hightea at .* within 20s: another sender of yrd-hightea on this host held .*tribe\.sock\.service-yrd-hightea\.lock the whole time \(locks: .*\); no message was sent/,
      )
    } finally {
      vi.useRealTimers()
    }
    expect(refusals).toEqual([])
    expect(sent).toEqual([])
  })
})
