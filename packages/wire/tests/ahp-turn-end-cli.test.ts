/**
 * @failure A seat whose MCP adapter lacks the hightea.turn.end tool cannot end its Hightea turn, or a CLI call ends a
 *          turn as a session named by an argument instead of the connection's daemon-authenticated one.
 * @level l2
 * @consumer `tribe ahp turn-end <deliveryId> --text-file <path|-> [--failed] [--json]` (#40107, #44360, @cto/hightea)
 * @testonly none
 *
 * The CLI registers its one connection as the seat its identity token names (as a tracked `tribe send --reply` does),
 * then calls the daemon's existing `tribe.hightea.turn.end` handler on it; the handler reads the caller from the
 * connection. This fake daemon answers the handler the way the running host does: a delivery given to another seat is
 * refused AHP_TURN_NOT_YOURS.
 */

import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { runAhpTurnEnd, TURN_END_POSTED_THEN_FAILED } from "../src/cli/ahp.ts"
import { tribeAmbientEnvironmentNames } from "../src/daemon-environment.ts"
import { TRIBE_PROTOCOL_VERSION } from "../src/lib/socket.ts"
import { launchToken } from "./launch-token.ts"

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "../src/cli.ts")
const BUN_BIN = process.env.BUN_EXECUTABLE ?? "bun"
const DELIVERY = "dlv-1"
const DELIVERY_SEAT = "@dev/30"
const WRONG_SEAT = "@dev/2"

let dir: string
let server: Server
let calls: Array<{ method: string; params?: Record<string, unknown> }>

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tribe-ahp-turn-end-cli-"))
  calls = []
  server = createServer((socket) => {
    let registered: string | null = null
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (!line.trim()) continue
        const request = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> }
        const params = request.params ?? {}
        calls.push({ method: request.method, params })
        const mcp = (value: unknown, isError = false) => ({
          content: [{ type: "text", text: JSON.stringify(value) }],
          ...(isError ? { isError: true } : {}),
        })
        let result: unknown
        if (request.method === "cli_protocol") result = { protocol_version: TRIBE_PROTOCOL_VERSION }
        else if (request.method === "cli_inbox_status_by_launch_v1") {
          const seat = String(params.persona ?? "")
          result = { session: seat, launch_id: params.launch_id, launch_parent_pid: 4242, unread_count: 0 }
        } else if (request.method === "register") {
          registered = String(params.name)
          result = mcp({ name: registered })
        } else if (request.method === "tribe.hightea.turn.end") {
          // The handler's caller is the connection's session, never an argument.
          result =
            registered === null
              ? mcp({ error: "AHP_CALLER_NOT_JOINED: no seat", code: "AHP_CALLER_NOT_JOINED" }, true)
              : registered !== DELIVERY_SEAT
                ? mcp(
                    {
                      error: `AHP_TURN_NOT_YOURS: delivery ${String(params.deliveryId)} was given to ${DELIVERY_SEAT}, not ${registered}`,
                      code: "AHP_TURN_NOT_YOURS",
                    },
                    true,
                  )
                : mcp({ ended: params.outcome === "done" ? "complete" : "error", posted: params.outcome === "done" })
        } else result = {}
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
      }
    })
  })
  await new Promise<void>((listening) => server.listen(join(dir, "tribe.sock"), listening))
})
afterEach(async () => {
  await new Promise<void>((closed) => server.close(() => closed()))
  rmSync(dir, { recursive: true, force: true })
})

function runCli(args: string[], seat: string | null): Promise<{ code: number | null; stderr: string; stdout: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of tribeAmbientEnvironmentNames()) delete env[name]
  Object.assign(
    env,
    { TRIBE_SOCKET: join(dir, "tribe.sock"), TRIBE_NO_AUTOSTART: "1", HAB_ID_TOKEN: "" },
    seat === null ? {} : { HAB_ID_TOKEN: launchToken(`sid-${seat}`, seat), TRIBE_NAME: seat },
  )
  return new Promise((done) => {
    const child = spawn(BUN_BIN, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 })
    let stderr = ""
    let stdout = ""
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")))
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")))
    child.on("close", (code) => done({ code, stderr, stdout }))
  })
}

const turnEndCalls = () => calls.filter((call) => call.method === "tribe.hightea.turn.end")

describe("tribe ahp turn-end (#40107)", () => {
  it("a CLI call from the wrong session is refused with its code on stderr, nonzero", async () => {
    const reply = join(dir, "reply.md")
    writeFileSync(reply, "my answer\n")
    const run = await runCli(["ahp", "turn-end", DELIVERY, "--text-file", reply], WRONG_SEAT)
    expect(run.code).not.toBe(0)
    expect(run.stdout).toBe("")
    expect(run.stderr).toMatch(/AHP_TURN_NOT_YOURS/)
    // The caller is the registered connection; no session, name or token rides on the handler call.
    expect(turnEndCalls()).toEqual([
      { method: "tribe.hightea.turn.end", params: { deliveryId: DELIVERY, outcome: "done", text: "my answer\n" } },
    ])
    expect(run.stderr).not.toContain(launchToken(`sid-${WRONG_SEAT}`, WRONG_SEAT))
  })

  it("the delivery's own seat ends the turn and prints the daemon's answer", async () => {
    const run = await runCli(["ahp", "turn-end", DELIVERY, "--failed", "--json"], DELIVERY_SEAT)
    expect(run, run.stderr).toMatchObject({ code: 0 })
    expect(JSON.parse(run.stdout)).toEqual({ ended: "error", posted: false })
    expect(turnEndCalls()).toEqual([
      { method: "tribe.hightea.turn.end", params: { deliveryId: DELIVERY, outcome: "failed" } },
    ])
  })

  it("refuses a missing reply without --failed, and --failed with a reply, before any daemon call", async () => {
    const missing = await runCli(["ahp", "turn-end", DELIVERY], DELIVERY_SEAT)
    expect(missing.code).toBe(2)
    expect(missing.stderr).toMatch(/--text-file/)
    const both = await runCli(["ahp", "turn-end", DELIVERY, "--failed", "--text-file", "-"], DELIVERY_SEAT)
    expect(both.code).toBe(2)
    expect(turnEndCalls()).toEqual([])
  })

  it("help names the usage", async () => {
    const run = await runCli(["ahp", "turn-end", "--help"], null)
    expect(run.stdout).toMatch(/turn-end .*<deliveryId>/)
    expect(run.stdout).toMatch(/--text-file <path\|->/)
    expect(run.stdout).toMatch(/--failed/)
  })
})

// @cto dcca4452: the daemon answers a turn that did not go as asked with {ended, posted, code} and no error string;
// these runs inject that answer (no daemon, no network), the shapes /hh/var/@cto/inbox.E2JFThMf/turn-probe.log printed.
describe("tribe ahp turn-end reads the daemon's structured answer", () => {
  const io = () => {
    const out: string[] = []
    const err: string[] = []
    const json: unknown[] = []
    return {
      out,
      err,
      json,
      io: {
        out: (line: string) => out.push(line),
        err: (line: string) => err.push(line),
        json: async (value: unknown) => {
          json.push(value)
        },
      },
    }
  }
  const reply = { deliveryId: DELIVERY, textFile: "reply.md", failed: false }
  const run = (answer: Record<string, unknown>, args: { json: boolean; failed?: boolean }) => {
    const sink = io()
    const ask = args.failed
      ? { deliveryId: DELIVERY, failed: true, json: args.json }
      : { ...reply, json: args.json }
    return runAhpTurnEnd(ask, sink.io, {
      call: async () => answer,
      readText: async () => "my answer\n",
    }).then((code) => ({ code, ...sink }))
  }

  it("a reply asked for and not posted fails in human and JSON modes, keeping the code and the answer", async () => {
    const answer = { ended: "error", posted: false, code: "AHP_THREAD_REF_INVALID" }
    const human = await run(answer, { json: false })
    expect(human.code).toBe(1)
    expect(human.out).toEqual([])
    expect(human.err.join("\n")).toMatch(/AHP_THREAD_REF_INVALID: the reply was NOT posted/)
    const machine = await run(answer, { json: true })
    expect(machine.code).toBe(1)
    expect(machine.json).toEqual([
      { ...answer, ok: false, code: "AHP_THREAD_REF_INVALID", error: expect.stringMatching(/NOT posted/) },
    ])
  })

  it("a reply posted and then a turn error exits 3 and says not to post it again", async () => {
    const answer = { ended: "error", posted: true, code: "AHP_TOKEN_REVOKED" }
    const human = await run(answer, { json: false })
    expect(human.code).toBe(TURN_END_POSTED_THEN_FAILED)
    expect(human.err.join("\n")).toMatch(/AHP_TOKEN_REVOKED: the reply IS posted .*do not post it again/)
    const machine = await run(answer, { json: true })
    expect(machine.code).toBe(TURN_END_POSTED_THEN_FAILED)
    expect(machine.json).toEqual([{ ...answer, ok: false, error: expect.stringMatching(/IS posted/) }])
  })

  it("a reply posted and the turn complete succeeds; --failed with no reply still succeeds", async () => {
    const done = await run({ ended: "complete", posted: true }, { json: true })
    expect(done.code).toBe(0)
    expect(done.json).toEqual([{ ended: "complete", posted: true }])
    const failed = await run({ ended: "error", posted: false }, { json: false, failed: true })
    expect(failed.code).toBe(0)
    expect(failed.out).toEqual(["ended: error, posted: false"])
  })
})
