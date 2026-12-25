/**
 * `tribe-wire` CLI smoke tests — covers the Commander dispatcher post Phase A.2
 * round 1 wiring. Verifies help surface, exit codes, the addHelpText MCP-adapter
 * hint, and unknown-command rejection. End-to-end daemon behavior is exercised
 * by daemon/package integration tests; per-family verb registration is
 * covered by tests/cli-{read,send}.test.ts.
 *
 * Bead: @km/bearly/19231-tribe-cli-unify-phase-a2-verbs (round 1).
 */

import { describe, expect, it, vi } from "vitest"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { safeRemoveSync } from "removely"
import { createConnection, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { resolve, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { TRIBE_PROTOCOL_VERSION } from "../src/lib/socket.ts"
import { tribeAmbientEnvironmentNames } from "../src/daemon-environment.ts"
import { launchEnvironment, launchToken } from "./launch-token.ts"
import { generateKeyPairSync, sign } from "node:crypto"
import { Database } from "bun:sqlite"
import { connectToDaemon } from "../src/client.ts"
import { connectTribeLaunch } from "../src/launch-registration.ts"
import { mcpJsonContent } from "../src/cli/mcp-json-content.ts"
import { main } from "../src/cli.ts"

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "../src/cli.ts")
const DAEMON = resolve(dirname(fileURLToPath(import.meta.url)), "../../daemon/src/daemon.ts")
const TRIBE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const TRIBE_SHA = execFileSync("git", ["-C", TRIBE_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
const SUPERPROJECT_ROOT = execFileSync("git", ["-C", TRIBE_ROOT, "rev-parse", "--show-superproject-working-tree"], {
  encoding: "utf8",
}).trim()
const EXPECTED_HOST_PIN = SUPERPROJECT_ROOT === "" ? "none (standalone checkout, no superproject)" : TRIBE_SHA
const BUN_BIN = process.env.BUN_EXECUTABLE ?? "bun"

// Strip ANSI SGR sequences (Commander colorizes its help output, which
// breaks word-boundary regex like /\bsend\b/ because the byte before "s"
// is the "m" terminator of a color escape — a word character.
function stripAnsi(s: string): string {
  // oxlint-disable-next-line no-control-regex -- ANSI SGR is framed by an ESC byte.
  return s.replace(/\u001B\[[0-9;]*m/g, "")
}

function runCli(args: string[], opts: { timeoutMs?: number } = {}): { stdout: string; stderr: string; code: number } {
  const res = spawnSync(BUN_BIN, [CLI, ...args], {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 5000,
    env: { ...process.env, TRIBE_NO_AUTOSTART: "1" },
  })
  return {
    stdout: stripAnsi(res.stdout ?? ""),
    stderr: stripAnsi(res.stderr ?? ""),
    code: res.status ?? -1,
  }
}

function runCliAsync(
  args: string[],
  env: NodeJS.ProcessEnv,
  opts: { operatorCapability?: string; timeoutMs?: number; doctorSectionsSource?: string } = {},
): Promise<{ stdout: string; stderr: string; code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveRun) => {
    const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe"]
    let capabilityFd: number | undefined
    let capabilityDir: string | undefined
    const childEnv = { ...env }
    if (opts.operatorCapability !== undefined) {
      capabilityDir = mkdtempSync(join(tmpdir(), "tribe-operator-capability-"))
      const capabilityPath = join(capabilityDir, "capability")
      writeFileSync(capabilityPath, opts.operatorCapability, { mode: 0o600 })
      capabilityFd = openSync(capabilityPath, "r")
      stdio.push(capabilityFd)
      childEnv.TRIBE_OPERATOR_CAPABILITY_FD = String(stdio.length - 1)
    }
    const childArgs =
      opts.doctorSectionsSource === undefined
        ? [CLI, ...args]
        : [
            "--eval",
            `const { main } = await import(${JSON.stringify(CLI)}); process.exitCode = await main(${JSON.stringify(["bun", CLI, ...args])}, { doctorSections: ${opts.doctorSectionsSource} });`,
          ]
    const child = spawn(BUN_BIN, childArgs, { env: childEnv, stdio, timeout: opts.timeoutMs })
    if (capabilityFd !== undefined) closeSync(capabilityFd)
    let stdout = ""
    let stderr = ""
    child.stdout!.on("data", (chunk) => (stdout += chunk.toString("utf8")))
    child.stderr!.on("data", (chunk) => (stderr += chunk.toString("utf8")))
    let settled = false
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error): void => {
      if (settled) return
      settled = true
      if (capabilityDir !== undefined) rmSync(capabilityDir, { recursive: true, force: true })
      resolveRun({
        stdout: stripAnsi(stdout),
        stderr: stripAnsi(spawnError ? `${stderr}${spawnError.message}` : stderr),
        code,
        signal,
      })
    }
    child.on("error", (error) => finish(null, null, error))
    child.on("close", (code, signal) => finish(code, signal))
  })
}

type OneShotRpcRequest = { id: number; method: string; params?: Record<string, unknown> }
type OneShotRpcOutcome = { result: unknown } | { error: { code: number; message: string; data?: unknown } }

/** The managed launch's identity token a one-shot pending read presents (25074 3d-3: its only self-read credential). */
const MANAGED_PENDING_TOKEN = launchToken("sid-dev2", "@dev/2")

// Record credential equality, never bearer values, so a failed assertion cannot print them.
function fixtureCall(
  request: OneShotRpcRequest,
  expectedToken: string,
): { method: string; params?: Record<string, unknown> } {
  const params = request.params === undefined ? undefined : { ...request.params }
  for (const key of ["idToken", "id_token"]) {
    if (params !== undefined && key in params) params[key] = params[key] === expectedToken
  }
  return { method: request.method, params }
}

async function runManagedPendingCliAgainst(
  outcomeFor: (
    request: OneShotRpcRequest,
    socket: Socket,
  ) => OneShotRpcOutcome | undefined | Promise<OneShotRpcOutcome | undefined>,
  options: { args?: string[]; token?: string; timeoutMs?: number } = {},
): Promise<{
  result: Awaited<ReturnType<typeof runCliAsync>>
  calls: Array<{ method: string; params?: Record<string, unknown> }>
}> {
  const dir = mkdtempSync(join(tmpdir(), "tribe-wire-pending-response-"))
  const socketPath = join(dir, "tribe.sock")
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
  const handlerFailure: { error?: unknown } = {}
  let serviceRegistration: Record<string, unknown> | undefined
  const server = createServer((socket) => {
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const request = JSON.parse(buffer.slice(0, newline)) as OneShotRpcRequest
        buffer = buffer.slice(newline + 1)
        calls.push(fixtureCall(request, options.token ?? MANAGED_PENDING_TOKEN))
        let outcome: OneShotRpcOutcome | undefined | Promise<OneShotRpcOutcome | undefined>
        if (options.token !== undefined && request.method === "register") {
          serviceRegistration = request.params
          outcome = {
            result: {
              name: request.params?.name,
              principalClass: "service",
              launchId: request.params?.launchId,
              launchParentPid: request.params?.launchParentPid,
            },
          }
        } else if (serviceRegistration !== undefined && request.method === "tribe.members") {
          outcome = {
            result: {
              content: [
                {
                  text: JSON.stringify({
                    sessions: [
                      {
                        name: serviceRegistration.name,
                        launch_id: serviceRegistration.launchId,
                        launch_parent_pid: serviceRegistration.launchParentPid,
                        cwd: serviceRegistration.project,
                        alive: true,
                        transport_state: "connected",
                        delivery: "pull",
                      },
                    ],
                  }),
                },
              ],
            },
          }
        } else outcome = outcomeFor(request, socket)
        void Promise.resolve(outcome)
          .then((reply) => {
            if (reply === undefined || socket.destroyed) return // Unanswered request, or caller left during readiness.
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply })}\n`)
          })
          .catch((error: unknown) => {
            handlerFailure.error = error
            socket.destroy()
          })
      }
    })
  })

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen)
      server.listen(socketPath, () => {
        server.off("error", rejectListen)
        resolveListen()
      })
    })
    const env = { ...process.env }
    for (const name of tribeAmbientEnvironmentNames()) delete env[name]
    const result = await runCliAsync(
      options.args ?? ["pending", "--json"],
      {
        ...env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
        HAB_ID_TOKEN: options.token ?? MANAGED_PENDING_TOKEN,
      },
      { timeoutMs: options.timeoutMs },
    )
    if ("error" in handlerFailure) throw handlerFailure.error
    return { result, calls }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A one-shot `tribe fetch` against a mock daemon, returning the RPC calls it made (27519). */
async function runManagedFetchCliAgainst(
  args: string[],
  outcomeFor: (request: OneShotRpcRequest) => OneShotRpcOutcome,
): Promise<{
  result: Awaited<ReturnType<typeof runCliAsync>>
  calls: Array<{ method: string; params?: Record<string, unknown> }>
}> {
  const dir = mkdtempSync(join(tmpdir(), "tribe-wire-fetch-response-"))
  const socketPath = join(dir, "tribe.sock")
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
  const server = createServer((socket) => {
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      const newline = buffer.indexOf("\n")
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline)) as OneShotRpcRequest
      calls.push(fixtureCall(request, MANAGED_PENDING_TOKEN))
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...outcomeFor(request) })}\n`)
    })
  })

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen)
      server.listen(socketPath, () => {
        server.off("error", rejectListen)
        resolveListen()
      })
    })
    const env = { ...process.env }
    for (const name of tribeAmbientEnvironmentNames()) delete env[name]
    const result = await runCliAsync(args, {
      ...env,
      TRIBE_SOCKET: socketPath,
      TRIBE_NO_AUTOSTART: "1",
      HAB_ID_TOKEN: MANAGED_PENDING_TOKEN,
    })
    return { result, calls }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    rmSync(dir, { recursive: true, force: true })
  }
}

async function waitForSocket(socketPath: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const connected = await new Promise<boolean>((resolveConnect) => {
      const socket = createConnection(socketPath)
      socket.once("connect", () => {
        socket.end()
        resolveConnect(true)
      })
      socket.once("error", () => resolveConnect(false))
    })
    if (connected) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error(`timed out waiting for daemon socket ${socketPath}`)
}

/**
 * @failure A fresh service CLI looks up a nonexistent seat before registering; forged service claims bypass authority.
 * @level l4
 * @consumer Hab command services sending their first actionable through the Wire CLI (32353).
 * Library service-send tests do not exercise CLI admission; a claims-only verifier cannot catch a forged signature.
 */
describe("service CLI admission", () => {
  // The convenience verb resolves a name hint before cmdSend; a plain send never reaches that second lookup site.
  it("taking skips seat discovery for a service token", async () => {
    const { result, calls } = await runManagedPendingCliAgainst(
      (request) => ({
        result:
          request.method === "tribe.pending"
            ? { pending: [{ request_id: "service-request", sender: "receiver" }] }
            : { sent: true },
      }),
      {
        token: launchToken("service-taking-launch", "heartbeat-service", "service"),
        args: ["taking", "service-request", "Taking service work"],
      },
    )
    expect(result.code, result.stderr).toBe(0)
    expect(calls.some((call) => call.method === "cli_inbox_status_by_launch_v1")).toBe(false)
    expect(calls.filter((call) => call.method === "tribe.send")).toEqual([
      {
        method: "tribe.send",
        params: {
          to: "receiver",
          message: "Taking service work",
          type: "status",
          ref: "service-request",
          summary: "Taking service work",
          // Every send mints its own id so a timed-out send can be read back by it (611378c6, 34062).
          message_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        },
      },
    ])
  })

  // A stalled transport is the one boundary the real verifier journey above cannot supply without a new daemon seam.
  it("registration deadline exits nonzero without sending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-service-deadline-"))
    const socketPath = join(dir, "tribe.sock")
    const calls: string[] = []
    const sockets = new Set<Socket>()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
          const request = JSON.parse(buffer.slice(0, newline)) as OneShotRpcRequest
          buffer = buffer.slice(newline + 1)
          calls.push(request.method)
          if (request.method !== "register") {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { pending: [] } })}\n`)
          }
        }
      })
    })
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, resolveListen)
      })
      const env = { ...process.env }
      for (const name of tribeAmbientEnvironmentNames()) delete env[name]
      const result = await runCliAsync(
        ["send", "receiver", "stalled service message", "--type", "request", "--summary", "stalled"],
        {
          ...env,
          TRIBE_SOCKET: socketPath,
          TRIBE_DB: join(dir, "tribe.db"),
          TRIBE_NO_AUTOSTART: "1",
          HAB_ID_TOKEN: launchToken("stalled-launch", "heartbeat-service", "service"),
        },
        { timeoutMs: 30_000 },
      )
      expect(result.code).not.toBe(0)
      expect(result.signal).toBeNull()
      expect(result.stderr).toContain("Request register timed out after 10000ms")
      expect(calls).toContain("register")
      expect(calls).not.toContain("tribe.send")
      expect(calls).not.toContain("cli_inbox_status_by_launch_v1")
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  }, 40_000)

  it("registers a fresh service for snapshot reads and sends; refuses a forged signature and tracked reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-service-cli-"))
    const socketPath = join(dir, "tribe.sock")
    const dbPath = join(dir, "tribe.db")
    const verifierPath = join(dir, "verifier.ts")
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    writeFileSync(
      verifierPath,
      `import { verify } from "node:crypto"
export const IDENTITY_VERIFIER_INTERFACE = 1
export const IDENTITY_VERIFIER_SUPPLIES_GEN = true
export async function verifyIdentity(token) {
  const [header, payload, signature] = token.split(".")
  if (!verify(null, Buffer.from(header + "." + payload), ${JSON.stringify(publicKey.export({ type: "spki", format: "pem" }))}, Buffer.from(signature, "base64url"))) {
    return { result: "contradicted", reason: "invalid service signature" }
  }
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
  return { result: "verified", actor: claims.act.sub, kind: claims.act.kind, sid: claims.sid, gen: claims.gen }
}
`,
    )
    const unsigned = launchToken("fresh-service-launch", "heartbeat-service", "service")
      .split(".")
      .slice(0, 2)
      .join(".")
    const token = `${unsigned}.${sign(null, Buffer.from(unsigned), privateKey).toString("base64url")}`
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const name of tribeAmbientEnvironmentNames()) delete env[name]
    Object.assign(env, {
      TRIBE_SOCKET: socketPath,
      TRIBE_DB: dbPath,
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_SUMMARIZER_MODEL: "off",
      // #44360: a CLI test daemon loads no plugin: ahp-host would read the runner's real host files and dial as it.
      TRIBE_NO_PLUGINS: "1",
      HAB_ID_TOKEN: token,
    })
    const daemon = spawn(
      BUN_BIN,
      [
        DAEMON,
        "--socket",
        socketPath,
        "--db",
        dbPath,
        "--idle-quit-after",
        "never",
        "--no-lore",
        "--identity-verifier",
        verifierPath,
      ],
      { env, stdio: "pipe" },
    )
    const daemonExit = new Promise<void>((resolveExit) => daemon.once("close", () => resolveExit()))
    let daemonError = ""
    daemon.stderr!.on("data", (chunk) => {
      daemonError += chunk.toString("utf8")
    })
    daemon.stdout!.resume()
    try {
      await waitForSocket(socketPath, 10_000).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n${daemonError}`)
      })
      const receiver = await connectToDaemon(socketPath)
      const receiverUnsigned = launchToken("receiver-launch", "receiver").split(".").slice(0, 2).join(".")
      const receiverToken = `${receiverUnsigned}.${sign(null, Buffer.from(receiverUnsigned), privateKey).toString("base64url")}`
      await receiver.call("register", {
        name: "receiver",
        idToken: receiverToken,
        launchId: "receiver-launch",
        launchParentPid: process.pid,
        principalClass: "agent",
        delivery: "pull",
      })
      const db = new Database(dbPath, { readonly: true })
      try {
        expect(db.query("SELECT name FROM sessions WHERE name = ?").all("heartbeat-service")).toEqual([])
        // A scheduled reader can fetch before its first send (#37231); mocked fetch responses miss registration.
        const cited = mcpJsonContent(
          await receiver.call("tribe.send", {
            to: "receiver",
            message: "request cited by a service reader",
            type: "request",
            summary: "cited request",
          }),
        ) as { id: string }
        const read = await runCliAsync(["fetch", "--ids", cited.id, "--json"], env, { timeoutMs: 30_000 })
        expect(read.code, read.stderr).toBe(0)
        expect(JSON.parse(read.stdout)).toMatchObject({
          events: expect.arrayContaining([
            expect.objectContaining({ id: cited.id, content: "request cited by a service reader" }),
          ]),
        })
        const forgedRead = await runCliAsync(
          ["fetch", "--ids", cited.id, "--json"],
          { ...env, HAB_ID_TOKEN: `${unsigned}.${Buffer.alloc(64).toString("base64url")}` },
          { timeoutMs: 30_000 },
        )
        expect(forgedRead.code).not.toBe(0)
        expect(forgedRead.stdout).toBe("")
        expect(forgedRead.stderr).toContain("invalid service signature")
        const fresh = await runCliAsync(
          ["send", "receiver", "service heartbeat", "--type", "request", "--summary", "heartbeat", "--json"],
          env,
          { timeoutMs: 30_000 },
        )
        expect(fresh.code, fresh.stderr).toBe(0)
        expect(fresh.signal).toBeNull()
        const sent = JSON.parse(fresh.stdout) as { sent?: boolean; request_id: string; to?: string }
        expect(sent).toMatchObject({ sent: true, to: "receiver" })
        expect(typeof sent.request_id).toBe("string")
        expect(
          db.query("SELECT sender, sender_authority, type FROM messages WHERE content = ?").all("service heartbeat"),
        ).toEqual([{ sender: "heartbeat-service", sender_authority: "verified", type: "request" }])

        const forged = await runCliAsync(
          ["send", "receiver", "forged service heartbeat", "--type", "request", "--summary", "forged"],
          { ...env, HAB_ID_TOKEN: `${unsigned}.${Buffer.alloc(64).toString("base64url")}` },
          { timeoutMs: 30_000 },
        )
        expect(forged.code).not.toBe(0)
        expect(forged.signal).toBeNull()
        expect(forged.stderr).toContain("invalid service signature")
        expect(db.query("SELECT id FROM messages WHERE content = ?").all("forged service heartbeat")).toEqual([])

        const reply = await runCliAsync(
          ["send", "receiver", "service tracked reply", "--type", "response", "--reply", sent.request_id],
          env,
          { timeoutMs: 30_000 },
        )
        expect(reply.code).not.toBe(0)
        expect(reply.signal).toBeNull()
        expect(db.query("SELECT id FROM messages WHERE content = ?").all("service tracked reply")).toEqual([])

        const anonymous = await runCliAsync(["send", "receiver", "anonymous service notice", "--anonymous"], env, {
          timeoutMs: 30_000,
        })
        expect(anonymous.code, anonymous.stderr).toBe(0)
        expect(
          db.query("SELECT sender, sender_authority FROM messages WHERE content = ?").get("anonymous service notice"),
        ).toEqual({ sender: expect.stringMatching(/^pending-/), sender_authority: "claimed" })

        // A resident's child attaches to its existing service; the inherited PID is only a path selector.
        const heldUnsigned = launchToken("telegram-poller", "telegram", "service").split(".").slice(0, 2).join(".")
        const heldToken = `${heldUnsigned}.${sign(null, Buffer.from(heldUnsigned), privateKey).toString("base64url")}`
        const owner = await connectTribeLaunch(
          {
            name: "telegram",
            principalClass: "service",
            idToken: heldToken,
            cwd: dir,
            domains: ["service"],
            takeover: false,
          },
          {
            connect: connectToDaemon,
            socketPath: () => socketPath,
            processId: () => process.pid,
            sleep: async () => {},
          },
        )
        try {
          const childEnv = {
            ...env,
            ...owner.environment,
            HAB_ID_TOKEN: heldToken,
            TRIBE_LAUNCH_PARENT_PID: "not-authority",
          }
          const attached = await runCliAsync(
            ["send", "receiver", "held service heartbeat", "--type", "request", "--summary", "held", "--json"],
            childEnv,
          )
          expect(attached.code, attached.stderr).toBe(0)
          expect(
            db.query("SELECT sender, sender_authority FROM messages WHERE content = ?").all("held service heartbeat"),
          ).toEqual([{ sender: "telegram", sender_authority: "verified" }])
          expect(
            db.query("SELECT principal_class, launch_parent_pid FROM sessions WHERE name = ?").get("telegram"),
          ).toEqual({ principal_class: "service", launch_parent_pid: process.pid })
          expect(owner.isConnected()).toBe(true)

          const unhinted = await runCliAsync(
            ["send", "receiver", "competing service owner", "--type", "request", "--summary", "competing"],
            { ...env, HAB_ID_TOKEN: heldToken },
          )
          expect(unhinted.code).not.toBe(0)
          expect(unhinted.stderr).toContain('Name "telegram" is already taken')
          expect(db.query("SELECT id FROM messages WHERE content = ?").all("competing service owner")).toEqual([])

          const own = mcpJsonContent(
            await receiver.call("tribe.send", {
              to: "telegram",
              message: "service owned ball",
              type: "request",
              summary: "owned",
            }),
          ) as { request_id: string }
          expect(typeof own.request_id).toBe("string")
          const settled = await runCliAsync(
            ["send", "receiver", "service owned reply", "--type", "response", "--reply", own.request_id, "--json"],
            childEnv,
          )
          expect(settled.code, settled.stderr).toBe(0)
          const ownedPending = mcpJsonContent(await receiver.call("tribe.pending", { owner: "telegram" })) as {
            pending: { request_id: string }[]
          }
          expect(ownedPending.pending).toEqual([])
          expect(db.query("SELECT sender, reply FROM messages WHERE content = ?").all("service owned reply")).toEqual([
            { sender: "telegram", reply: own.request_id },
          ])

          const foreign = sent // The original standalone heartbeat is owned by receiver, not telegram.
          const rejected = await runCliAsync(
            ["send", "receiver", "foreign service reply", "--type", "response", "--reply", foreign.request_id],
            childEnv,
          )
          expect(rejected.code).not.toBe(0)
          const pending = mcpJsonContent(await receiver.call("tribe.pending", { owner: "receiver" })) as {
            pending: { request_id: string }[]
          }
          expect(pending.pending).toContainEqual(expect.objectContaining({ request_id: foreign.request_id }))

          owner.close()
          await expect
            .poll(async () => {
              const members = mcpJsonContent(await receiver.call("tribe.members", { all: true })) as {
                sessions: { name: string; transport_state: string }[]
              }
              return members.sessions.find((row) => row.name === "telegram")?.transport_state
            })
            .not.toBe("connected")
          const orphaned = await runCliAsync(
            ["send", "receiver", "orphaned service child", "--type", "request", "--summary", "orphaned"],
            childEnv,
          )
          expect(orphaned.code, orphaned.stderr).toBe(75)
          expect(orphaned.stderr).toContain("[launch-unroutable]")
          expect(db.query("SELECT id FROM messages WHERE content = ?").all("orphaned service child")).toEqual([])
        } finally {
          owner.close()
        }
      } finally {
        db.close()
        receiver.close()
      }
    } finally {
      daemon.kill("SIGTERM")
      await daemonExit
      rmSync(dir, { recursive: true, force: true })
    }
  }, 45_000)

  // 34603: the CLI minted a message id for every send (34062), and the daemon refuses a client id on a recipient
  // list, so 'tribe send @a,@b' and its JSON spelling failed before storage. Each recipient now gets its own row.
  it("sends to two recipients in comma and JSON form, and each recipient receives its row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-list-send-"))
    const socketPath = join(dir, "tribe.sock")
    const dbPath = join(dir, "tribe.db")
    const verifierPath = join(dir, "verifier.ts")
    writeFileSync(
      verifierPath,
      `export const IDENTITY_VERIFIER_INTERFACE = 1
export const IDENTITY_VERIFIER_SUPPLIES_GEN = true
export async function verifyIdentity(token) {
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))
  return { result: "verified", actor: claims.act.sub, kind: claims.act.kind, sid: claims.sid, gen: claims.gen }
}
`,
    )
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const name of tribeAmbientEnvironmentNames()) delete env[name]
    Object.assign(env, {
      TRIBE_SOCKET: socketPath,
      TRIBE_DB: dbPath,
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_SUMMARIZER_MODEL: "off",
      TRIBE_NO_PLUGINS: "1",
      HAB_ID_TOKEN: launchToken("list-sender-launch", "list-sender", "service"),
    })
    const daemon = spawn(
      BUN_BIN,
      [
        DAEMON,
        "--socket",
        socketPath,
        "--db",
        dbPath,
        "--idle-quit-after",
        "never",
        "--no-lore",
        "--identity-verifier",
        verifierPath,
      ],
      { env, stdio: "pipe" },
    )
    const daemonExit = new Promise<void>((resolveExit) => daemon.once("close", () => resolveExit()))
    let daemonError = ""
    daemon.stderr!.on("data", (chunk) => {
      daemonError += chunk.toString("utf8")
    })
    daemon.stdout!.resume()
    try {
      await waitForSocket(socketPath, 10_000).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n${daemonError}`)
      })
      const receivers = await Promise.all(["receiver-a", "receiver-b"].map(() => connectToDaemon(socketPath)))
      try {
        for (const [index, name] of ["receiver-a", "receiver-b"].entries()) {
          await receivers[index]!.call("register", {
            name,
            idToken: launchToken(`${name}-launch`, name),
            launchId: `${name}-launch`,
            launchParentPid: process.pid,
            principalClass: "agent",
            delivery: "pull",
          })
        }
        const db = new Database(dbPath, { readonly: true })
        try {
          for (const [to, content] of [
            ["receiver-a,receiver-b", "comma list hello"],
            ['["receiver-a","receiver-b"]', "json list hello"],
          ] as const) {
            const sent = await runCliAsync(["send", to, content, "--summary", "list probe"], env, { timeoutMs: 30_000 })
            expect(sent.code, sent.stderr).toBe(0)
            expect(sent.stderr).not.toContain("recipient lists do not support message_id")
            expect(
              db.query("SELECT recipient FROM messages WHERE content = ? ORDER BY recipient").all(content),
            ).toEqual([{ recipient: "receiver-a" }, { recipient: "receiver-b" }])
          }
        } finally {
          db.close()
        }
      } finally {
        for (const receiver of receivers) receiver.close()
      }
    } finally {
      daemon.kill("SIGTERM")
      await daemonExit
      rmSync(dir, { recursive: true, force: true })
    }
  }, 45_000)

  // approve-run (@cto 5823d40f): the bridge sends each card press to the approve-run SERVICE as a request, so the ball is
  // the service's own. A service may settle a ball whose only owner is its own name; a seat's ball, or a ball it shares
  // with a seat, stays refused by name.
  it("a service settles a ball addressed to its own name, and only that ball", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-service-reply-"))
    const socketPath = join(dir, "tribe.sock")
    const dbPath = join(dir, "tribe.db")
    const verifierPath = join(dir, "verifier.ts")
    writeFileSync(
      verifierPath,
      `export const IDENTITY_VERIFIER_INTERFACE = 1
export const IDENTITY_VERIFIER_SUPPLIES_GEN = true
export async function verifyIdentity(token) {
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))
  return { result: "verified", actor: claims.act.sub, kind: claims.act.kind, sid: claims.sid, gen: claims.gen }
}
`,
    )
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const name of tribeAmbientEnvironmentNames()) delete env[name]
    Object.assign(env, {
      TRIBE_SOCKET: socketPath,
      TRIBE_DB: dbPath,
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_SUMMARIZER_MODEL: "off",
      TRIBE_NO_PLUGINS: "1",
      HAB_ID_TOKEN: launchToken("approve-run-launch", "approve-run", "service"),
    })
    const daemon = spawn(
      BUN_BIN,
      [
        DAEMON,
        "--socket",
        socketPath,
        "--db",
        dbPath,
        "--idle-quit-after",
        "never",
        "--no-lore",
        "--identity-verifier",
        verifierPath,
      ],
      { env, stdio: "pipe" },
    )
    const daemonExit = new Promise<void>((resolveExit) => daemon.once("close", () => resolveExit()))
    let daemonError = ""
    daemon.stderr!.on("data", (chunk) => {
      daemonError += chunk.toString("utf8")
    })
    daemon.stdout!.resume()
    try {
      await waitForSocket(socketPath, 10_000).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n${daemonError}`)
      })
      const seats = await Promise.all(["seat-a", "seat-b"].map(() => connectToDaemon(socketPath)))
      try {
        for (const [index, name] of ["seat-a", "seat-b"].entries()) {
          await seats[index]!.call("register", {
            name,
            idToken: launchToken(`${name}-launch`, name),
            launchId: `${name}-launch`,
            launchParentPid: process.pid,
            principalClass: "agent",
            delivery: "pull",
          })
        }
        const ask = async (to: string | string[], request: string): Promise<void> => {
          const sent = (await seats[0]!.call("tribe.send", {
            to,
            message: `please settle ${request}, a request long enough to carry its own ask in full`,
            type: "request",
            request,
            delivery: "pull",
            ...(Array.isArray(to) ? { fanout: "first" } : {}),
          })) as { structuredContent?: Record<string, unknown> }
          expect(sent.structuredContent, JSON.stringify(sent)).toMatchObject({ sent: true })
        }
        const reply = (request: string) =>
          runCliAsync(
            ["send", "seat-a", `settled ${request}`, "--type", "response", "--reply", request, "--summary", "settle"],
            env,
            { timeoutMs: 30_000 },
          )
        const db = new Database(dbPath, { readonly: true })
        const owners = (request: string) =>
          (
            db
              .query("SELECT recipient FROM pending_request WHERE request_id = ? ORDER BY recipient")
              .all(request) as Array<{ recipient: string }>
          ).map((row) => row.recipient)
        try {
          // The service's verified mailbox exists once it has sent, as approve-run's serve loop does; a pull request
          // then opens a ball on it while it is between one-shot connections.
          const hello = await runCliAsync(["send", "seat-a", "approve-run is up", "--summary", "up"], env, {
            timeoutMs: 30_000,
          })
          expect(hello.code, hello.stderr).toBe(0)
          await ask("approve-run", "ball-own")
          await ask("seat-b", "ball-seat")
          await ask(["approve-run", "seat-b"], "ball-shared")
          await ask("approve-run", "ball-settled")
          expect(owners("ball-own")).toEqual(["approve-run"])

          // Its own ball, settled first by another path (here its requester withdraws it; @chief closes them by hand):
          // the service's late reply is a seat's late reply — sent, closes 0, never refused.
          const withdrawn = (await seats[0]!.call("tribe.pending", {
            owner: "approve-run",
            close: "ball-settled",
          })) as {
            structuredContent?: Record<string, unknown>
          }
          expect(withdrawn.structuredContent, JSON.stringify(withdrawn)).toMatchObject({ closed: 1 })
          expect(owners("ball-settled")).toEqual([])
          const late = await reply("ball-settled")
          // Exit 3 is the CLI's "sent, closed 0" for any replier, seat or service, on a ball someone else settled.
          expect(late.code, late.stderr).toBe(3)
          expect(late.stderr).toContain("response SENT, but did not settle ball ball-settled: closed 0 rows")
          expect(late.stderr).not.toContain("delivery refused")
          expect(owners("ball-shared")).toEqual(["approve-run", "seat-b"])

          const own = await reply("ball-own")
          expect(own.code, own.stderr).toBe(0)
          expect(owners("ball-own")).toEqual([])

          const seat = await reply("ball-seat")
          expect(seat.code).not.toBe(0)
          expect(seat.stderr).toContain("a service settles only a ball addressed to its own name")
          expect(seat.stderr).toContain("seat-b")
          expect(owners("ball-seat")).toEqual(["seat-b"])

          const shared = await reply("ball-shared")
          expect(shared.code).not.toBe(0)
          expect(shared.stderr).toContain("a service settles only a ball addressed to its own name")
          expect(owners("ball-shared")).toEqual(["approve-run", "seat-b"])
        } finally {
          db.close()
        }
      } finally {
        for (const seat of seats) seat.close()
      }
    } finally {
      daemon.kill("SIGTERM")
      await daemonExit
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

/** A daemon whose bridge-lost paging is armed (25662): doctor reads it from cli_health. */
const ARMED_BRIDGE_LOST = { armed: true, config: { owners: ["@chief", "@cto"], graceMs: 180_000 } }
/** A health sample on cadence (24248): doctor reads it from cli_health beside the arming. */
const ON_CADENCE_SAMPLE = {
  started: 12,
  completed: 11,
  failed: 0,
  skipped: 0,
  consecutiveSkips: 0,
  maxObservedRunMs: 900,
  inFlight: true,
}

function createDoctorCanaryResponder(mode: "pass" | "timeout" = "pass") {
  return (method: string): unknown | null => {
    if (method === "register") return { name: "tribe-doctor-canary" }
    if (method === "cli_health") return { bridge_lost: ARMED_BRIDGE_LOST, health_sample: ON_CADENCE_SAMPLE }
    if (method === "cli_inbox_wait") {
      return mode === "pass"
        ? { status: "woken", timed_out: false, waited_ms: 3 }
        : { status: "timeout", timed_out: true, waited_ms: 2_000 }
    }
    if (method === "tribe.send") return { sent: true, id: "00000000-0000-4000-8000-000000000001" }
    if (method === "tribe.fetch") return { messages: [] }
    return null
  }
}

describe("tribe-wire CLI — Commander dispatcher", () => {
  it("doctor proves the rail with a real daemon send and long-poll canary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-doctor-canary-"))
    const socketPath = join(dir, "tribe.sock")
    const dbPath = join(dir, "tribe.db")
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TRIBE_SOCKET: socketPath,
      TRIBE_DB: dbPath,
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_SUMMARIZER_MODEL: "off",
      // #44360: doctor reads the health monitor plugin, so plugins stay on; a temp data home keeps ahp-host off.
      XDG_DATA_HOME: join(dir, "data"),
    }
    // A disposable daemon declares its own world (24644): a seat's inherited
    // roster made every live seat read as never-registered here.
    for (const name of tribeAmbientEnvironmentNames()) delete env[name]
    env.TRIBE_BRIDGE_LOST_OWNERS = "@chief,@cto"
    env.TRIBE_BRIDGE_LOST_GRACE_SEC = "180"
    const daemon = spawn(
      BUN_BIN,
      [DAEMON, "--socket", socketPath, "--db", dbPath, "--quit-timeout", "-1", "--no-lore"],
      { env, stdio: "ignore" },
    )

    try {
      await waitForSocket(socketPath)
      const result = await runCliAsync(["doctor"], env, { timeoutMs: 10_000 })

      expect(result, result.stderr).toMatchObject({ code: 0 })
      expect(result.stdout).toMatch(/OK — rail canary message=[0-9a-f-]+ waited_ms=\d+/)
      // 25662, end to end: the real daemon armed paging from its env, and doctor read it from cli_health.
      expect(result.stdout).toContain("OK — bridge-lost paging armed: owners=@chief,@cto grace=180s")
      expect(result.stdout).toContain(
        `OK — code identity running=${TRIBE_SHA} on_disk=${TRIBE_SHA} pin=${EXPECTED_HOST_PIN}`,
      )

      // The public host boundary must await contributed facts and use the
      // same verdict table; the standalone canary above has no host section.
      const extended = await runCliAsync(["doctor", "--json"], env, {
        timeoutMs: 10_000,
        doctorSectionsSource: `async () => {
          await new Promise(resolve => setTimeout(resolve, 20));
          return [{ name: "fixture-host", checks: { install: { severity: "WARNING", diagnosis: "optional fixture config absent" } } }];
        }`,
      })
      expect(extended.code, extended.stderr).toBe(3)
      expect(JSON.parse(extended.stdout)).toMatchObject({
        verdict: "WARNING",
        identity: { severity: "OK" },
        rail: { severity: "OK" },
        sections: [{ name: "fixture-host", checks: { install: { severity: "WARNING" } } }],
      })

      const failedCollection = await runCliAsync(["doctor", "--json"], env, {
        timeoutMs: 10_000,
        doctorSectionsSource: `async () => { throw new Error("unreadable fixture config /fixture/settings.json") }`,
      })
      expect(failedCollection.code, failedCollection.stderr).toBe(2)
      expect(JSON.parse(failedCollection.stdout)).toMatchObject({
        verdict: "UNKNOWN",
        sections: [
          {
            name: "extensions",
            checks: {
              collection: {
                severity: "UNKNOWN",
                diagnosis: expect.stringContaining("/fixture/settings.json"),
              },
            },
          },
        ],
      })
    } finally {
      daemon.kill("SIGTERM")
      await new Promise<void>((resolveClose) => daemon.once("close", () => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
    // The canary deliberately gives its real CLI subprocess 10s. Vitest's
    // implicit 5s ceiling can otherwise kill the surrounding test first on a
    // loaded runner, turning a healthy rail into an unclassified bare timeout.
  }, 30_000)

  it("refuses a legacy inbox-wait daemon before parsing its stale result and names the served pins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-wait-skew-"))
    const socketPath = join(dir, "tribe.sock")
    const calls: string[] = []
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string }
          calls.push(request.method)
          if (request.method === "cli_protocol") {
            socket.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                error: { code: -32601, message: "Method not found: cli_protocol" },
              })}\n`,
            )
            continue
          }
          if (request.method === "tribe.health") {
            socket.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        code_pin: {
                          stale: true,
                          reason: "running 665a2052c != on_disk 2056c81e2",
                          running: "665a2052c",
                          on_disk: "2056c81e2",
                          superproject_pin: "2056c81e2",
                        },
                      }),
                    },
                  ],
                },
              })}\n`,
            )
            continue
          }
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result: {
                session: "@chief",
                unread_count: 0,
                oldest_unread_age_min: 0,
                oldest_unread_ts: 0,
                waited_ms: 0,
                timed_out: true,
                aborted: false,
              },
            })}\n`,
          )
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(
        ["inbox-wait", "--session", "@chief", "--timeout", "0s", "--json"],
        {
          ...process.env,
          TRIBE_SOCKET: socketPath,
          TRIBE_NO_AUTOSTART: "1",
        },
        { timeoutMs: 10_000 },
      )

      expect(result.code).not.toBe(0)
      expect(result.stderr).toMatch(/inbox-wait protocol version mismatch/i)
      expect(result.stderr).toContain(`client=${TRIBE_PROTOCOL_VERSION}`)
      expect(result.stderr).toContain("daemon=unsupported")
      expect(result.stderr).toContain("running=665a2052c")
      expect(result.stderr).toContain("on_disk=2056c81e2")
      expect(result.stderr).toContain("pin=2056c81e2")
      expect(result.stderr).not.toMatch(/at assertInboxWaitProtocol/)
      expect(calls).toEqual(["cli_protocol", "tribe.health"])
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /** @failure A later managed business-call deadline or lost session must not become a successful empty logical timeout.
   * The silent-daemon case below stops at cli_protocol and never exercises chunk baseline or business expiry.
   * @level l1
   * @consumer managed inbox-wait CLI callers (21739); test-only fake socket, no production seam.
   */
  it.each(["recovered", "silent", "lost-session", "disconnected-handshake", "shutdown"])(
    "keeps a later managed business gap %s after a completed chunk",
    async (mode) => {
      let chunks = 0
      let probes = 0
      let protocolReadyAt: number | undefined
      const { result, calls } = await runManagedPendingCliAgainst(
        async (request, socket) => {
          if (request.method === "cli_protocol") {
            if (protocolReadyAt !== undefined) {
              const remaining = Math.max(0, protocolReadyAt - performance.now())
              if (remaining > 0) await new Promise<void>((resolveReady) => setTimeout(resolveReady, remaining))
            }
            return { result: { protocol_version: TRIBE_PROTOCOL_VERSION } }
          }
          if (request.method !== "cli_inbox_wait_by_launch_v1") {
            return { error: { code: -32601, message: `unexpected method ${request.method}` } }
          }
          const probe = request.params?.timeout_ms === 0
          if (probe) ++probes
          else ++chunks
          if (!probe && chunks === 1 && mode === "disconnected-handshake") {
            // A healthy poll outlasts readiness; the subsequent disconnect must receive a fresh bounded span.
            await new Promise<void>((resolvePoll) => setTimeout(resolvePoll, 27_000))
          }
          // A permanently unanswered business call remains unanswered during its later recovery probe too.
          if (chunks >= 2 && mode === "silent") return undefined
          if (!probe && chunks === 2 && mode === "lost-session") {
            return {
              error: {
                code: -32003,
                message:
                  "current session authority was rejected: @dev/2's token is verified, but no session is " +
                  "registered under its sid sid-dev2 yet; the adapter registers with the token on its next " +
                  "connect, so retry after it does",
                data: { kind: "unauthenticated", reason: "identity-not-registered" },
              },
            }
          }
          if (!probe && chunks === 2 && mode === "disconnected-handshake") {
            protocolReadyAt = performance.now() + 12_000
            socket.destroy() // Actual transport loss during a healthy long poll, not a fabricated close error.
            return undefined
          }
          if (!probe && chunks === 2 && mode === "recovered") {
            return { error: { code: -32000, message: "Request cli_inbox_wait_by_launch_v1 timed out after 35000ms" } }
          }
          const reconnect = !probe && chunks === 2 && mode === "shutdown"
          const woken = !probe && chunks > 1 && !reconnect
          return {
            result: {
              status: woken ? "woken" : "timeout",
              session: "@dev/2",
              unread_count: 0,
              oldest_unread_age_min: 0,
              oldest_unread_ts: 0,
              waited_ms: probe ? 0 : 30_000,
              effective_timeout_ms: request.params?.timeout_ms ?? 0,
              timed_out: !woken,
              aborted: false,
              ...(reconnect ? { reconnect: true } : {}),
              baseline_seq: probes > 1 ? 38 : 37,
              attention: {
                actionable_unread: [],
                pending_balls: [],
                pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
              },
            },
          }
        },
        {
          args: ["inbox-wait", "--timeout", mode === "disconnected-handshake" ? "60s" : "40s", "--json"],
          timeoutMs: 90_000,
        },
      )

      expect(result.signal).toBeNull()
      if (["recovered", "disconnected-handshake", "shutdown"].includes(mode)) {
        expect(result.code, result.stderr).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({ status: "woken", timed_out: false })
        expect(result.stderr).not.toContain("TRIBE_DAEMON_CALL_TIMEOUT")
      } else if (mode === "lost-session") {
        expect(result.code).not.toBeNull()
        expect(result.code).not.toBe(0)
        expect(result.stdout).toBe("")
        expect(result.stderr).toContain("current session authority was rejected")
        expect(result.stderr).toContain("@dev/2")
        expect(result.stderr).toContain("no session is registered")
        expect(result.stderr).toContain("sid-dev2")
      } else {
        expect(result.code).toBe(1)
        expect(result.stdout).toBe("")
        expect(result.stderr).toMatch(
          /cli_inbox_wait_by_launch_v1.*timed out|remaining readiness or logical wait allowance exhausted/,
        )
      }
      const waits = calls.filter((call) => call.method === "cli_inbox_wait_by_launch_v1")
      const business = waits.filter((call) => call.params?.timeout_ms !== 0)
      expect(waits[0]?.params).toMatchObject({ timeout_ms: 0 })
      expect(waits[0]?.params).not.toHaveProperty("after_seq")
      expect(business[0]?.params).toMatchObject({ after_seq: 37 })
      expect(business[0]?.params?.timeout_ms).toBeGreaterThan(0)
      expect(business[0]?.params?.timeout_ms).toBeLessThanOrEqual(30_000)
      // The second readiness reply advanced the baseline before the following poll failed.
      expect(business[1]?.params).toMatchObject({ after_seq: 38 })
      for (const wait of waits.slice(1)) {
        expect(wait.params?.id_token).toBe(true)
        expect(wait.params?.launch_id).toBe("sid-dev2")
      }
      if (["recovered", "disconnected-handshake", "shutdown"].includes(mode)) {
        expect(business[2]?.params).toMatchObject({ after_seq: 38 })
      }
    },
    120_000,
  )

  /** @failure Startup lasting longer than the old protocol timeout must not kill an installed idle wait (33732).
   * @level l1
   * @consumer inbox-wait CLI callers; the existing isolated socket delays the real cli_protocol response.
   */
  it("recovers an initial cli_protocol handshake delayed past 10s within startup readiness", async () => {
    let protocolReadyAt: number | undefined
    const { result, calls } = await runManagedPendingCliAgainst(
      async (request) => {
        if (request.method === "cli_protocol") {
          // All connections share the same readiness time: a reconnect must not make the fixture ready early.
          protocolReadyAt ??= performance.now() + 12_000
          const remainingMs = Math.max(0, protocolReadyAt - performance.now())
          if (remainingMs > 0) await new Promise<void>((resolveReady) => setTimeout(resolveReady, remainingMs))
          return { result: { protocol_version: TRIBE_PROTOCOL_VERSION } }
        }
        if (request.method !== "cli_inbox_wait_by_launch_v1") {
          return { error: { code: -32601, message: `unexpected method ${request.method}` } }
        }
        return {
          result: {
            status: "woken",
            session: "@dev/2",
            unread_count: 0,
            oldest_unread_age_min: 0,
            oldest_unread_ts: 0,
            waited_ms: 0,
            effective_timeout_ms: request.params?.timeout_ms ?? 0,
            timed_out: false,
            aborted: false,
            baseline_seq: 37,
            attention: {
              actionable_unread: [],
              pending_balls: [],
              pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
            },
          },
        }
      },
      { args: ["inbox-wait", "--timeout", "30s", "--json"], timeoutMs: 45_000 },
    )

    expect(result.signal).toBeNull()
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "woken", timed_out: false })
    expect(calls.find((call) => call.method === "cli_inbox_wait_by_launch_v1")?.params?.timeout_ms).toBe(0)
  }, 60_000)

  // A delayed connect must leave only the remainder of the SAME protocol-readiness allowance.
  // Without phase clipping it fails after 8s + 25s instead of within the original 25s.
  it.each(["silent", "absent", "delayed-connect"])(
    "fails loudly by the readiness deadline when the inbox-wait daemon is %s",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-wait-silent-"))
      const socketPath = join(dir, "tribe.sock")
      const sockets = new Set<Socket>()
      let listenTimer: ReturnType<typeof setTimeout> | undefined
      let resolveConnected!: (timestamp: number) => void
      const connected = new Promise<number>((resolve) => {
        resolveConnected = resolve
      })
      const server = createServer((socket) => {
        sockets.add(socket)
        resolveConnected(Date.now())
        socket.on("close", () => sockets.delete(socket))
        socket.on("data", () => undefined)
      })

      try {
        const listen = (): Promise<void> =>
          new Promise<void>((resolveListen, rejectListen) => {
            server.once("error", rejectListen)
            server.listen(socketPath, () => {
              server.off("error", rejectListen)
              resolveListen()
            })
          })
        if (mode === "silent") await listen()
        const startedAt = Date.now()
        const childRun = runCliAsync(
          ["inbox-wait", "--session", "@chief", "--timeout", "0s", "--json"],
          {
            ...process.env,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(dir, "bun-transpiler-cache"),
            TRIBE_SOCKET: socketPath,
            TRIBE_NO_AUTOSTART: "1",
          },
          { timeoutMs: 45_000 },
        )
        if (mode === "delayed-connect") {
          await new Promise<void>((resolveDelay) => {
            listenTimer = setTimeout(resolveDelay, 8_000)
          })
          await listen()
        }
        const readiness =
          mode === "absent"
            ? { kind: "connected" as const, connectedAt: startedAt }
            : await Promise.race([
                connected.then((connectedAt) => ({ kind: "connected" as const, connectedAt })),
                childRun.then((result) => ({ kind: "exited" as const, result })),
              ])
        if (readiness.kind === "exited") {
          throw new Error(`inbox-wait child exited before connecting: ${readiness.result.stderr}`)
        }
        const { connectedAt } = readiness
        const result = await childRun
        const deadlineElapsedMs = Date.now() - (mode === "delayed-connect" ? startedAt : connectedAt)

        expect(result.signal).toBeNull()
        expect(result.code).not.toBe(0)
        expect(result.stderr).toMatch(mode === "absent" ? /ENOENT/ : /Request cli_protocol timed out/)
        expect(result.stdout).toBe("")
        expect(result.stderr).toContain(
          `inbox wait readiness failed: phase=${mode === "absent" ? "connect" : "cli_protocol"}`,
        )
        expect(result.stderr).toContain(`socket=${socketPath}`)
        expect(result.stderr).toContain("budget=25000ms")
        expect(result.stderr).toContain("Wire did not come back")
        expect(result.stderr).toMatch(/elapsed=\d+ms/)
        // A delayed connect retries an absent socket, and the client logs that once when it connects
        // (client.ts). Whether it does depends on whether the child started before the socket appeared,
        // so that one notice is allowed here; the failure itself is still exactly one line.
        const retryNotice = /INFO tribe-client:client connected to .* after \d+ ms and \d+ attempts/
        const failureLines = result.stderr
          .trim()
          .split("\n")
          .filter((line) => !(mode === "delayed-connect" && retryNotice.test(line)))
        expect(failureLines).toHaveLength(1)
        expect(deadlineElapsedMs).toBeGreaterThanOrEqual(24_000)
        expect(deadlineElapsedMs).toBeLessThan(mode === "delayed-connect" ? 30_000 : 35_000)
      } finally {
        clearTimeout(listenTimer)
        for (const socket of sockets) socket.destroy()
        if (server.listening) await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
        rmSync(dir, { recursive: true, force: true })
      }
    },
    60_000,
  )

  /** @failure An idle inbox-wait whose socket file is missing >6s (CONNECT_RETRY_WINDOW_MS) and <25s bails out of
   * connectToDaemon at 6s and re-enters exponential backoff instead of polling within the 25s readiness window (#44112).
   * @level l1
   * @consumer CLI inbox-wait across a Wire restart outage between 6s and 25s.
   */
  it("reconnects in one connect window when tribe.sock is missing >6s and <25s, keeping deadline and baseline (#44112)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-44112-gap-"))
    const socketPath = join(dir, "tribe.sock")
    const sockets = new Set<Socket>()
    const recorded: Array<{ method: string; params: Record<string, unknown> }> = []
    let server: ReturnType<typeof createServer> | undefined
    let phase: "before-restart" | "after-restart" = "before-restart"
    let outageBegan = false
    let serverRestarted = false

    const attachServer = (): Promise<ReturnType<typeof createServer>> =>
      new Promise((resolveListen, rejectListen) => {
        const next = createServer((socket) => {
          sockets.add(socket)
          socket.on("close", () => sockets.delete(socket))
          let buffer = ""
          socket.on("data", (chunk) => {
            buffer += chunk.toString("utf8")
            let newline = buffer.indexOf("\n")
            while (newline >= 0) {
              const line = buffer.slice(0, newline).trim()
              buffer = buffer.slice(newline + 1)
              newline = buffer.indexOf("\n")
              if (line === "") continue
              const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> }
              recorded.push({ method: req.method, params: req.params ?? {} })
              if (req.method === "cli_protocol") {
                socket.write(
                  `${JSON.stringify({ id: req.id, result: { protocol_version: TRIBE_PROTOCOL_VERSION } })}\n`,
                )
                continue
              }
              if (req.method === "cli_inbox_wait") {
                const waitMs = Number(req.params?.timeout_ms ?? 0)
                if (phase === "before-restart" && waitMs > 0) {
                  socket.destroy()
                  // The outage starts with the first long wait dropped. Stop listening and remove the socket now,
                  // so the retry that follows sees an absent daemon exactly as it would during a Wire restart.
                  outageBegan = true
                  for (const s of sockets) s.destroy()
                  server?.close()
                  server = undefined
                  safeRemoveSync(socketPath, { within: realpathSync(tmpdir()), allowMissing: true })
                  continue
                }
                const woken = phase === "after-restart" && waitMs > 0
                socket.write(
                  `${JSON.stringify({
                    id: req.id,
                    result: {
                      status: woken ? "woken" : "timeout",
                      session: "@chief",
                      unread_count: woken ? 1 : 0,
                      oldest_unread_age_min: 0,
                      oldest_unread_ts: 0,
                      waited_ms: 0,
                      effective_timeout_ms: waitMs,
                      timed_out: !woken,
                      aborted: false,
                      baseline_seq: 37,
                      attention: {
                        actionable_unread: [],
                        pending_balls: [],
                        pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
                      },
                    },
                  })}\n`,
                )
              }
            }
          })
        })
        next.once("error", rejectListen)
        next.listen(socketPath, () => {
          next.off("error", rejectListen)
          resolveListen(next)
        })
      })

    try {
      server = await attachServer()
      // The CLI runs in-process on a virtual clock (#44112): every sleep advances time instantly, and the outage is
      // shut at 8s of virtual time — past the 6s CONNECT_RETRY_WINDOW_MS and inside the 25s readiness budget. The old
      // child-process version slept 12s of wall time, so under load it proved only that the child was starved (#44350
      // recur, fixer cc8ffff3), never that the connect window misbehaved.
      const clockStartedAt = Date.now()
      let virtualNow = clockStartedAt
      let sawAbsence = false
      const clock = {
        now: () => virtualNow,
        sleep: async (ms: number): Promise<void> => {
          virtualNow += ms
          if (outageBegan && !sawAbsence) {
            sawAbsence = true
            expect(existsSync(socketPath)).toBe(false)
          }
          if (outageBegan && !serverRestarted && virtualNow - clockStartedAt >= 8_000) {
            serverRestarted = true
            phase = "after-restart"
            server = await attachServer()
          }
        },
      }

      const originalSocket = process.env.TRIBE_SOCKET
      const originalNoAutostart = process.env.TRIBE_NO_AUTOSTART
      const originalExitCode = process.exitCode
      const logged: string[] = []
      const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
        logged.push(parts.map(String).join(" "))
      })
      process.env.TRIBE_SOCKET = socketPath
      process.env.TRIBE_NO_AUTOSTART = "1"
      process.exitCode = 0
      let code: number
      try {
        code = await main(["bun", CLI, "inbox-wait", "--session", "@chief", "--timeout", "40s"], { clock })
      } finally {
        logSpy.mockRestore()
        if (originalSocket === undefined) delete process.env.TRIBE_SOCKET
        else process.env.TRIBE_SOCKET = originalSocket
        if (originalNoAutostart === undefined) delete process.env.TRIBE_NO_AUTOSTART
        else process.env.TRIBE_NO_AUTOSTART = originalNoAutostart
        process.exitCode = originalExitCode
      }

      expect(code).toBe(0)
      expect(logged.join("\n")).toMatch(/1 unread/)
      expect(outageBegan).toBe(true)
      expect(serverRestarted).toBe(true)
      const virtualElapsed = virtualNow - clockStartedAt
      expect(virtualElapsed).toBeGreaterThanOrEqual(8_000)
      expect(virtualElapsed).toBeLessThan(25_000)

      // Original mailbox baseline (37) and original 40s deadline are preserved after reconnect.
      const waits = recorded.filter((call) => call.method === "cli_inbox_wait")
      const reconnectProbe = waits[2]
      const resumedBusiness = waits[3]
      expect(reconnectProbe?.params).toMatchObject({ timeout_ms: 0, after_seq: 37 })
      expect(resumedBusiness?.params).toMatchObject({ after_seq: 37 })
      expect(Number(resumedBusiness?.params.timeout_ms)).toBeGreaterThan(0)
      expect(Number(resumedBusiness?.params.timeout_ms)).toBeLessThanOrEqual(33_000)
    } finally {
      for (const s of sockets) s.destroy()
      if (server?.listening) await new Promise<void>((resolveClose) => server!.close(() => resolveClose()))
      safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
    }
  }, 60_000)

  /** @failure When the logical wait deadline expires during a Wire outage after a completed chunk, inbox-wait must
   * emit one clean readiness failure saying Wire did not come back instead of crashing with a raw ENOENT stack trace
   * (#44112, @design/builder2 handle 13068).
   * @level l1
   * @consumer CLI inbox-wait whose logical deadline passes while tribe.sock is absent.
   */
  it("fails loudly without an uncaught ENOENT stack trace when logical deadline expires mid-outage (#44112)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-44112-deadline-"))
    const socketPath = join(dir, "tribe.sock")
    const sockets = new Set<Socket>()
    let server: ReturnType<typeof createServer> | undefined
    let businessCalls = 0
    let dropSocket!: () => void
    const dropped = new Promise<void>((resolveDrop) => {
      dropSocket = resolveDrop
    })

    server = await new Promise((resolveListen, rejectListen) => {
      const next = createServer((socket) => {
        sockets.add(socket)
        socket.on("close", () => sockets.delete(socket))
        let buffer = ""
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8")
          let newline = buffer.indexOf("\n")
          while (newline >= 0) {
            const line = buffer.slice(0, newline).trim()
            buffer = buffer.slice(newline + 1)
            newline = buffer.indexOf("\n")
            if (line === "") continue
            const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> }
            if (req.method === "cli_protocol") {
              socket.write(`${JSON.stringify({ id: req.id, result: { protocol_version: TRIBE_PROTOCOL_VERSION } })}\n`)
              continue
            }
            if (req.method === "cli_inbox_wait") {
              const waitMs = Number(req.params?.timeout_ms ?? 0)
              if (waitMs > 0) {
                businessCalls += 1
                if (businessCalls === 2) {
                  socket.destroy()
                  dropSocket()
                  continue
                }
              }
              socket.write(
                `${JSON.stringify({
                  id: req.id,
                  result: {
                    status: "timeout",
                    session: "@chief",
                    unread_count: 0,
                    oldest_unread_age_min: 0,
                    oldest_unread_ts: 0,
                    waited_ms: waitMs > 0 ? 500 : 0,
                    effective_timeout_ms: waitMs,
                    timed_out: true,
                    aborted: false,
                    baseline_seq: 37,
                    attention: {
                      actionable_unread: [],
                      pending_balls: [],
                      pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
                    },
                  },
                })}\n`,
              )
            }
          }
        })
      })
      next.once("error", rejectListen)
      next.listen(socketPath, () => {
        next.off("error", rejectListen)
        resolveListen(next)
      })
    })

    try {
      const childRun = runCliAsync(
        ["inbox-wait", "--session", "@chief", "--timeout", "3s", "--json"],
        {
          ...process.env,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(dir, "bun-transpiler-cache"),
          TRIBE_SOCKET: socketPath,
          TRIBE_NO_AUTOSTART: "1",
        },
        { timeoutMs: 20_000 },
      )
      await dropped
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolveClose) => server!.close(() => resolveClose()))
      server = undefined
      safeRemoveSync(socketPath, { within: realpathSync(tmpdir()), allowMissing: true })

      const result = await childRun
      expect(result.signal).toBeNull()
      expect(result.code).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("inbox wait readiness failed: phase=connect")
      expect(result.stderr).toContain("ENOENT")
      expect(result.stderr).toContain("Wire did not come back")
      expect(result.stderr).not.toContain("at connectToDaemonOnce")
      expect(result.stderr.trim().split("\n")).toHaveLength(1)
    } finally {
      for (const s of sockets) s.destroy()
      if (server?.listening) await new Promise<void>((resolveClose) => server!.close(() => resolveClose()))
      safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
    }
  }, 30_000)

  it("health --json measures an ABSENT socket now, not after the 28674 restart-retry window", () => {
    // 28674 gave connectToDaemon a bounded retry (CONNECT_RETRY_WINDOW_MS, 6000 ms) so a CLIENT call rides out a
    // wire restart. The health probe is the opposite kind of caller: its `absent + stopped` on ENOENT is a
    // MEASUREMENT of the socket, so it must describe the socket NOW. With the window left on, an absent socket that
    // had answered in ~50 ms took ~5.8 s — outrunning hab's own reader and ceasing to be a measurement at all.
    // cmdHealth passes connectRetryWindowMs: 0; this test goes red (>2.5 s) if that is ever dropped.
    // No temp tree: the socket is absent by construction (nothing ever listens), so the test writes nothing and
    // has nothing to clean up — a mkdtemp here would only add a raw delete to the tree (no-raw-deletes guard).
    const startedAt = Date.now()
    const res = spawnSync(BUN_BIN, [CLI, "health", "--json"], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_SOCKET: join(tmpdir(), `tribe-health-absent-${process.pid}.sock`),
      },
    })
    const elapsedMs = Date.now() - startedAt
    expect(res.status, res.stderr ?? "").toBe(1)
    expect(JSON.parse(res.stdout ?? "{}")).toMatchObject({
      schema: "hab-service-health/2",
      service: "wire",
      state: "absent",
      verdict: { kind: "stopped" },
    })
    expect(elapsedMs, "an absent socket is answered immediately, never after the restart-retry window").toBeLessThan(
      2_500,
    )
  }, 30_000)

  it("--help prints the Commands list + MCP-adapter hint and exits 0", () => {
    const { stdout, code } = runCli(["--help"])
    expect(code).toBe(0)
    expect(stdout).toMatch(/tribe-wire CLI/)
    expect(stdout).toMatch(/Commands:/)
    // A few canonical verbs from each registered family are visible.
    expect(stdout).toMatch(/\bstatus\b/)
    expect(stdout).toMatch(/\brestart\b/)
    expect(stdout).toMatch(/\bsend\b/)
    expect(stdout).toMatch(/\bretro\b/)
    // addHelpText footer documents the argv-forwarded mcp subcommand.
    expect(stdout).toMatch(/MCP adapter \(argv-forwarded/)
    expect(stdout).toMatch(/tribe-wire mcp \[--name X/)
  })

  it("--version prints `tribe-wire <semver>+<sha>` and exits 0 (20359 identity)", () => {
    const { stdout, code } = runCli(["--version"])
    expect(code).toBe(0)
    expect(stdout.trim()).toMatch(/^tribe-wire \d+\.\d+\.\d+.*\+(?:[0-9a-f]+|unknown)$/)
  })

  it("-h is equivalent to --help", () => {
    const { stdout, code } = runCli(["-h"])
    expect(code).toBe(0)
    expect(stdout).toMatch(/tribe-wire CLI/)
    expect(stdout).toMatch(/Commands:/)
  })

  it("send --help exposes ball-tracker fields", () => {
    const { stdout, code } = runCli(["send", "--help"])
    expect(code).toBe(0)
    expect(stdout).toMatch(/--reply <request_id>/)
    expect(stdout).toMatch(/--request \[request_id\]/)
    expect(stdout).toMatch(/--fanout <mode>/)
    expect(stdout).toMatch(/--delivery <mode>/)
  })

  it("send rejects invalid fanout before daemon connection", () => {
    const { stderr, code } = runCli(["send", "@chief", "hello", "--fanout", "many"])
    expect(code).toBe(2)
    expect(stderr).toMatch(/invalid --fanout 'many'/)
  })

  it("send rejects invalid delivery before daemon connection", () => {
    const { stderr, code } = runCli(["send", "@chief", "hello", "--delivery", "later"])
    expect(code).toBe(2)
    expect(stderr).toMatch(/invalid --delivery 'later'/)
  })

  it("pending --close requires an explicit owner for one-shot CLI identity", () => {
    const { stderr, code } = runCli(["pending", "--close", "req-123"])
    expect(code).toBe(2)
    expect(stderr).toMatch(/--close requires --owner/)
  })

  it("pending --help exposes the fleet-wide all-owner attention projection", () => {
    const { stdout, code } = runCli(["pending", "--help"])
    expect(code).toBe(0)
    expect(stdout).toMatch(/--all/)
    expect(stdout).toMatch(/--expired/)
    expect(stdout).toMatch(/--json/)
    expect(stdout).toMatch(/all owners/i)
  })

  it("managed pending reads name a stale daemon and exit through the CLI error contract", async () => {
    const { result, calls } = await runManagedPendingCliAgainst((request) => ({
      error: { code: -32601, message: `Method not found: ${request.method}` },
    }))

    expect(result).toEqual({
      code: 2,
      signal: null,
      stdout: "",
      stderr:
        "tribe pending: Running Tribe daemon is stale and cannot resolve this managed pending owner; " +
        "update the module root before restarting the daemon. Use --owner only for an explicit recovery or audit target. " +
        "No pending query ran. For an explicit recovery or audit read, run " +
        "'tribe pending --owner <seat> --json'.\n",
    })
    expect(calls).toEqual([{ method: "cli_session_pending_read_v1", params: { idToken: true } }])
  })

  it("managed pending reads preserve non-identity RPC remedies", async () => {
    const { result } = await runManagedPendingCliAgainst(() => ({
      error: {
        code: -32603,
        message: "pending snapshot storage failed for @dev/2; run 'tribe doctor repair'",
      },
    }))

    expect(result).toEqual({
      code: 2,
      signal: null,
      stdout: "",
      stderr: "tribe pending: pending snapshot storage failed for @dev/2; run 'tribe doctor repair'\n",
    })
  })

  it("managed pending reads refuse contradictory success snapshots instead of reporting zero", async () => {
    const { result, calls } = await runManagedPendingCliAgainst(() => ({
      result: {
        structuredContent: {
          owner: "@dev/2",
          count: 0,
          pending: [{ recipient: "@dev/2" }],
        },
      },
    }))

    expect(result).toEqual({
      code: 2,
      signal: null,
      stdout: "",
      stderr:
        "tribe pending: daemon returned an invalid authenticated pending snapshot; expected non-empty owner, " +
        "a pending array, and non-negative integer count matching its length. Run 'tribe doctor' to compare the running daemon " +
        "with this checkout before retrying.\n",
    })
    expect(calls).toEqual([{ method: "cli_session_pending_read_v1", params: { idToken: true } }])
  })

  // 27519 — `tribe fetch` is the MCP fetch handler over a one-shot CLI: the
  // token resolves the caller's session/cursor, and the printed JSON is the
  // same payload the MCP tool returns.
  it("fetch reads the token-resolved snapshot and preserves the MCP JSON", async () => {
    const payload = {
      events: [{ id: "m1", type: "notify", from: "@chief", to: "@dev/2", content: "hi" }],
      cursor: 42,
      has_more: false,
      next: null,
    }
    const { result, calls } = await runManagedFetchCliAgainst(
      ["fetch", "--json", "--with", "@chief", "--limit", "10"],
      () => ({
        result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
      }),
    )

    expect(result).toEqual({ code: 0, signal: null, stdout: `${JSON.stringify(payload)}\n`, stderr: "" })
    expect(calls).toEqual([
      { method: "cli_session_fetch_read_v1", params: { idToken: true, with: "@chief", limit: 10 } },
    ])
  })

  it("fetch forwards snapshot filters and csv lists, and never sends advance or receipt", async () => {
    const empty = { events: [], cursor: 0 }
    const { result, calls } = await runManagedFetchCliAgainst(
      [
        "fetch",
        "--ids",
        "a,b",
        "--topics",
        "github:*,git:commit",
        "--since",
        "42",
        "--from",
        "@dev/1",
        "--to",
        "@dev/2",
      ],
      () => ({ result: { content: [{ type: "text", text: JSON.stringify(empty) }], structuredContent: empty } }),
    )

    // IDs take precedence over ordered selectors and have no continuation.
    expect(result).toMatchObject({ code: 0, stderr: "" })
    expect(calls).toEqual([
      {
        method: "cli_session_fetch_read_v1",
        params: {
          idToken: true,
          ids: ["a", "b"],
          topics: ["github:*", "git:commit"],
          since: 42,
          from: "@dev/1",
          to: "@dev/2",
        },
      },
    ])
  })

  // 28402 — an explicitly EMPTY selector flag is not an effective selector:
  // `--topics ''` parses to `[]` and `--with ''` stays `''`, both select
  // nothing, and reading either as a selector sent the call to the daemon's
  // acknowledging default drain, marking rows read that no model saw (the 21757
  // hazard). An empty-only call is refused HERE, before any socket is opened,
  // naming the verb that owns the live read.
  it("fetch refuses an explicitly empty selector before connecting (#28402)", async () => {
    const empty = { events: [], cursor: 0 }
    const { result, calls } = await runManagedFetchCliAgainst(["fetch", "--json", "--topics", ""], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(empty) }], structuredContent: empty },
    }))

    expect(result).toMatchObject({
      code: 2,
      stderr:
        "tribe fetch: snapshot lookups require at least one selector (--ids, --topics, --since, --before, --with, --from, --to). " +
        "The live read is `tribe inbox`; `tribe log` is the daemon log.\n",
    })
    expect(calls).toEqual([])
  })

  // 28402 — an empty field beside an effective selector is inert, not a reason
  // to refuse: the daemon treats the read as a snapshot on the strength of the
  // effective sibling. The CLI still forwards exactly what the caller wrote.
  it("fetch forwards an empty field alongside an effective selector (#28402)", async () => {
    const empty = { events: [], cursor: 0, has_more: false, next: null }
    const { result, calls } = await runManagedFetchCliAgainst(
      ["fetch", "--json", "--since", "0", "--topics", "", "--with", "", "--from", ""],
      () => ({ result: { content: [{ type: "text", text: JSON.stringify(empty) }], structuredContent: empty } }),
    )

    expect(result).toMatchObject({ code: 0, stderr: "" })
    expect(calls).toEqual([
      {
        method: "cli_session_fetch_read_v1",
        params: { idToken: true, since: 0, topics: [], with: "", from: "" },
      },
    ])
  })

  it("fetch refuses a selector-less call before connecting, naming tribe inbox", async () => {
    const { result, calls } = await runManagedFetchCliAgainst(["fetch", "--limit", "10", "--json"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify({ events: [], cursor: 0 }) }] },
    }))

    expect(result).toEqual({
      code: 2,
      signal: null,
      stdout: "",
      stderr:
        "tribe fetch: snapshot lookups require at least one selector (--ids, --topics, --since, --before, --with, --from, --to). " +
        "The live read is `tribe inbox`; `tribe log` is the daemon log.\n",
    })
    expect(calls).toEqual([])
  })

  it("fetch surfaces the daemon's typed refusal with exit 2 instead of an empty read", async () => {
    const { result } = await runManagedFetchCliAgainst(["fetch", "--json", "--since", "0"], () => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({ error: "topics must be an array of strings." }) }],
        structuredContent: { error: "topics must be an array of strings." },
      },
    }))

    expect(result).toEqual({
      code: 2,
      signal: null,
      stdout: "",
      stderr: "tribe fetch: topics must be an array of strings.\n",
    })
  })

  // 28909 — a bounded read must SAY SO when it returned its whole bound: the
  // rows past the bound are invisible otherwise. Measured before the fix:
  // `--limit 1000` returned exactly the 50 rows of `--limit 50` in silence.
  it("fetch reports missing continuation metadata even below the limit (30865)", async () => {
    const two = { events: [{ id: "m1" }, { id: "m2" }], cursor: 7 }
    const saturated = await runManagedFetchCliAgainst(["fetch", "--json", "--since", "0", "--limit", "2"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(two) }], structuredContent: two },
    }))
    expect(saturated.result.code).toBe(0)
    expect(saturated.result.stdout).toBe(`${JSON.stringify(two)}\n`)
    expect(saturated.result.stderr).toContain("at the --limit 2 bound")

    const one = { events: [{ id: "m1" }], cursor: 7 }
    const below = await runManagedFetchCliAgainst(["fetch", "--json", "--since", "0", "--limit", "2"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(one) }], structuredContent: one },
    }))
    expect(below.result.code).toBe(0)
    expect(below.result.stderr).toContain("continuation unknown")
  })

  it("fetch refuses an out-of-range --limit before connecting, naming the range (28909)", async () => {
    const { result, calls } = await runManagedFetchCliAgainst(
      ["fetch", "--json", "--since", "0", "--limit", "1000"],
      () => ({
        result: { content: [{ type: "text", text: JSON.stringify({ events: [], cursor: 0 }) }] },
      }),
    )

    expect(result.code).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toMatch(/between 1 and 500/)
    expect(calls).toEqual([])
  })

  // 29947 — a bounded read must be able to reach the OLDER end of a history.
  it("fetch --before sends the older bound and counts as a selector (29947)", async () => {
    const payload = {
      events: [{ id: "m1", rowid: 40, ts: "2026-10-17T04:12:33Z" }],
      cursor: 40,
      has_more: false,
      next: null,
    }
    const { result, calls } = await runManagedFetchCliAgainst(["fetch", "--json", "--before", "41"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
    }))

    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    expect(calls).toEqual([{ method: "cli_session_fetch_read_v1", params: { idToken: true, before: 41 } }])
  })

  it("fetch refuses a bad --before before connecting, naming the value (29947)", async () => {
    const { result, calls } = await runManagedFetchCliAgainst(["fetch", "--json", "--before", "0"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify({ events: [], cursor: 0 }) }] },
    }))

    expect(result.code).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toMatch(/bad --before '0'.*integer row id above 1/)
    expect(calls).toEqual([])

    const one = await runManagedFetchCliAgainst(["fetch", "--json", "--before", "1"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify({ events: [], cursor: 0 }) }] },
    }))
    expect(one.result.code).toBe(2)
    expect(one.result.stderr).toMatch(/bad --before '1'/)
    expect(one.calls).toEqual([])
  })

  it("fetch --json-to-file writes the full JSON and prints one summary line (28909)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-json-to-file-"))
    const path = join(dir, "fetch.json")
    const payload = {
      events: [{ id: "m1", content: "large body ".repeat(10_000) }, { id: "m2" }],
      cursor: 42,
      has_more: false,
      next: null,
    }
    try {
      const { result } = await runManagedFetchCliAgainst(["fetch", "--json-to-file", path, "--since", "0"], () => ({
        result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
      }))

      expect(result.code).toBe(0)
      expect(result.stderr).toBe("")
      expect(result.stdout).toBe(`tribe fetch: 2 row(s), cursor 42, written to ${path}\n`)
      expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(payload, null, 2)}\n`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fetch --json-to-file still names the bound on stderr (28909/S1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-json-to-file-"))
    const path = join(dir, "fetch-bound.json")
    const payload = { events: [{ id: "m1" }, { id: "m2" }], cursor: 7, has_more: true, next: { since: 7 } }
    try {
      const { result } = await runManagedFetchCliAgainst(
        ["fetch", "--json-to-file", path, "--since", "0", "--limit", "2"],
        () => ({ result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload } }),
      )

      expect(result.code).toBe(0)
      expect(result.stdout).toBe(`tribe fetch: 2 row(s), cursor 7, written to ${path}\n`)
      expect(result.stderr).toContain("more matching rows")
      expect(result.stderr).toContain("newer rows: --since 7")
      expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(payload, null, 2)}\n`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fetch keeps an old daemon's topic continuation unknown (30865)", async () => {
    const payload = { events: [{ id: "m1" }], cursor: 0 }
    const { result } = await runManagedFetchCliAgainst(["fetch", "--json", "--topics", "github:*"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
    }))

    expect(result.code).toBe(0)
    expect(result.stderr).toContain("continuation unknown")
  })

  it("pending --json-to-file writes the full JSON and prints one summary line (28909)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-json-to-file-"))
    const path = join(dir, "pending.json")
    const payload = {
      owner: "@dev/2",
      count: 2,
      pending: [
        { request_id: "r1", sender: "@chief", recipient: "@dev/2" },
        { request_id: "r2", sender: "@chief", recipient: "@dev/2" },
      ],
    }
    try {
      const { result } = await runManagedPendingCliAgainst(
        () => ({ result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload } }),
        { args: ["pending", "--json-to-file", path] },
      )

      expect(result.code).toBe(0)
      expect(result.stderr).toBe("")
      expect(result.stdout).toBe(`tribe pending: 2 row(s), cursor n/a, written to ${path}\n`)
      expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(payload, null, 2)}\n`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // 30793: flag tests supply authority; this distinct missing-resource path
  // must fail before any RPC and must not describe inspection as consuming.
  it("inbox inspection names missing identity without claiming consumption (30793)", async () => {
    const { result, calls } = await runManagedPendingCliAgainst(
      () => {
        throw new Error("missing-authority inspection must not call the daemon")
      },
      { args: ["inbox", "--peek", "--json"], token: "" },
    )
    expect(result.code).not.toBe(0)
    expect(calls).toEqual([])
    expect(result.stderr).toContain("HAB_ID_TOKEN is missing")
    expect(result.stderr).not.toContain("inbox consumes")
  })

  // 30793: argv intent is a process boundary; daemon-only coverage cannot
  // detect an unsupported consume flag or a peek overridden by another flag.
  it.each([
    { flags: [], peek: true },
    { flags: ["--consume"], peek: false },
    { flags: ["--peek", "--consume"], peek: true },
    { flags: ["--consume", "--peek"], peek: true },
  ])("inbox honors explicit read intent $flags (30793)", async ({ flags, peek }) => {
    const payload = { attention: { actionable_unread: [], pending_balls: [] }, events: [], cursor: 7 }
    const { result, calls } = await runManagedFetchCliAgainst(["inbox", "--json", ...flags], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
    }))
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(payload)
    expect(calls).toEqual([{ method: "cli_self_inbox_v1", params: { idToken: true, limit: 50, peek } }])
    expect(result.stderr.includes("read was destructive")).toBe(!peek)
  })

  it.each([
    { flags: [], peek: true },
    { flags: ["--consume"], peek: false },
  ])(
    "inbox $flags --json-to-file preserves intent and writes the full JSON (28909, 30793)",
    async ({ flags, peek }) => {
      const dir = mkdtempSync(join(tmpdir(), "tribe-wire-json-to-file-"))
      const path = join(dir, "inbox.json")
      const payload = {
        attention: {
          actionable_unread: [{ id: "a1", from: "@chief", type: "request", content: "x" }],
          pending_balls: [],
          pending_balls_summary: { total: 0 },
        },
        events: [{ id: "e1", from: "@chief", type: "notify", content: "y" }],
        cursor: 99,
      }
      try {
        const { result, calls } = await runManagedFetchCliAgainst(["inbox", ...flags, "--json-to-file", path], () => ({
          result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
        }))

        expect(result.code).toBe(0)
        expect(calls).toEqual([{ method: "cli_self_inbox_v1", params: { idToken: true, limit: 50, peek } }])
        // Current merged peek behavior warns that these rows remain unacknowledged.
        expect(result.stderr.includes("PEEK")).toBe(peek)
        expect(result.stderr.includes("read was destructive")).toBe(!peek)
        expect(result.stdout).toBe(`tribe inbox: 2 row(s), cursor 99, written to ${path}\n`)
        expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(payload, null, 2)}\n`)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  // 33568 (@dev/10): a result with no attention block is a MISSING count, never zero. Defaulting it to
  // 0 would print the same false-settled receipt this issue exists to remove, so the notice must say it
  // has no count and name the check instead of claiming none are owed.
  it.each([undefined, { pending_balls_summary: { total: 1 } }])(
    "inbox --consume does not infer the owed count from missing or total-only attention (33568, 39205)",
    async (attention) => {
      const payload = { ...(attention === undefined ? {} : { attention }), events: [], cursor: 3 }
      const { result } = await runManagedFetchCliAgainst(["inbox", "--consume", "--json"], () => ({
        result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
      }))
      expect(result.code, result.stderr).toBe(0)
      expect(result.stderr).toContain("reported no owed count")
      expect(result.stderr, "no positive claim from a missing count").not.toContain("You owe no open ball")
      expect(result.stderr).not.toContain("ball(s) you still owe")
      expect(result.stderr, "the check it names is the one that answers the question").toContain("tribe pending")
      expect(JSON.parse(result.stdout)).toEqual(payload)
    },
  )

  // 33568: the consuming read acknowledges the ROWS; an open ball the seat still owes stays in
  // attention, so the receipt must say that instead of reading as finished.
  it("inbox --consume receipt names the balls still owed after the read (33568)", async () => {
    const payload = {
      attention: {
        actionable_unread: [{ id: "a1", from: "@chief", type: "request", content: "answer me" }],
        pending_balls: [{ request_id: "a1", sender: "@chief", summary: "answer me", request_kind: "request" }],
        pending_balls_summary: { total: 2, owed_count: 2, acknowledged_incident_count: 0 },
      },
      events: [],
      cursor: 12,
    }
    const { result, calls } = await runManagedFetchCliAgainst(["inbox", "--consume", "--json"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
    }))
    expect(result.code, result.stderr).toBe(0)
    expect(calls).toEqual([{ method: "cli_self_inbox_v1", params: { idToken: true, limit: 50, peek: false } }])
    expect(result.stderr).toContain("2 ball(s) you still owe remain in attention")
    expect(result.stderr, "the receipt names where to answer them").toContain("tribe pending")
    expect(result.stderr, "the durable first sentence is unchanged").toContain("read was destructive")
    // The read still succeeded and the rows are still delivered on stdout: a receipt fix, not a new failure.
    expect(JSON.parse(result.stdout)).toEqual(payload)
  })

  it.each([
    { flags: ["--json"], receipt: "stderr" },
    { flags: [], receipt: "stdout" },
  ] as const)(
    "inbox --consume reports a quiet incident separately from owed balls in $receipt (39205)",
    async ({ flags, receipt }) => {
      const payload = {
        attention: {
          actionable_unread: [],
          pending_balls: [{ request_id: "alarm", request_kind: "incident" }],
          pending_balls_summary: { total: 1, owed_count: 0, acknowledged_incident_count: 1 },
        },
        events: [],
        cursor: 12,
      }
      const { result } = await runManagedFetchCliAgainst(["inbox", "--consume", ...flags], () => ({
        result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
      }))
      expect(result.code, result.stderr).toBe(0)
      expect(result[receipt]).toContain("You owe no open ball.")
      expect(result[receipt]).toContain("1 acknowledged incident remains open.")
      expect(result[receipt]).not.toContain("ball(s) you still owe")
    },
  )

  it("ordinary human inbox inspection leaves the prune notice unacknowledged (30793)", async () => {
    const payload = {
      attention: {
        actionable_unread: [{ id: "a1", from: "@chief", type: "verdict", content: "verdict body" }],
        pending_balls: [],
        pruned: { count: 3, before: 1, recorded_at: 2 },
      },
      events: [],
      cursor: 7,
    }
    const { result, calls } = await runManagedFetchCliAgainst(["inbox"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
    }))
    expect(result.code, result.stderr).toBe(0)
    expect(calls).toEqual([{ method: "cli_self_inbox_v1", params: { idToken: true, limit: 50, peek: true } }])
    expect(result.stdout).toContain("verdict body")
    expect(result.stdout).toContain("Inspection leaves this notice unacknowledged.")
    expect(result.stdout).not.toContain("[CONSUMED]")
    expect(result.stderr).toContain("PEEK")
    expect(result.stderr).not.toContain("read was destructive")
  })

  // 30270 — a consuming read must never advance the cursor before the file
  // exists: a missing parent directory used to lose the rows permanently.
  it("inbox --json-to-file refuses a missing directory before consuming, naming the path (30270)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-30270-"))
    const path = join(dir, "missing", "inbox.json")
    const payload = {
      attention: {
        actionable_unread: [{ id: "a1", from: "@chief", type: "request", content: "x" }],
        pending_balls: [],
        pending_balls_summary: { total: 0 },
      },
      events: [{ id: "e1", from: "@chief", type: "notify", content: "y" }],
      cursor: 1477561,
    }
    const outcome = {
      result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
    }
    try {
      const refused = await runManagedFetchCliAgainst(["inbox", "--consume", "--json-to-file", path], () => outcome)

      expect(refused.result.code).not.toBe(0)
      // No daemon call at all: the mailbox was never consumed and the cursor never advanced.
      expect(refused.calls).toEqual([])
      expect(refused.result.stdout).toBe("")
      expect(refused.result.stderr).toContain(path)
      expect(refused.result.stderr).toContain(`mkdir -p "${dirname(path)}"`)
      expect(refused.result.stderr).toContain("tribe log --all --json")
      expect(existsSync(path)).toBe(false)

      // The rows are still readable afterwards: the same read at a writable path returns them.
      const retryPath = join(dir, "inbox.json")
      const retried = await runManagedFetchCliAgainst(
        ["inbox", "--consume", "--json-to-file", retryPath],
        () => outcome,
      )
      expect(retried.result.code).toBe(0)
      expect(readFileSync(retryPath, "utf8")).toBe(`${JSON.stringify(payload, null, 2)}\n`)
      expect(retried.calls).toEqual([
        { method: "cli_self_inbox_v1", params: { idToken: true, limit: 50, peek: false } },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // 30270 — the refusal covers any destination the write would fail on, not
  // only a missing parent: a directory at the target path refuses the same way.
  it("inbox --json-to-file refuses a directory target before consuming, naming the path (30270)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-30270-isdir-"))
    const path = join(dir, "inbox.json")
    mkdirSync(path)
    const payload = { attention: { actionable_unread: [], pending_balls: [] }, events: [], cursor: 7 }
    try {
      const refused = await runManagedFetchCliAgainst(["inbox", "--consume", "--json-to-file", path], () => ({
        result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
      }))

      expect(refused.result.code).not.toBe(0)
      expect(refused.calls).toEqual([])
      expect(refused.result.stderr).toContain(path)
      expect(refused.result.stderr).toContain("exists and is not a regular file")
      expect(refused.result.stderr).toContain("tribe log --all --json")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // review2 repro on 30270 — an existing writable file inside a searchable but
  // read-only parent CAN be overwritten, so the parent's W_OK must not gate it.
  it("inbox --json-to-file writes an existing writable file in a read-only parent (30270)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-30270-roparent-"))
    const readOnlyDir = join(dir, "readonly")
    mkdirSync(readOnlyDir)
    const target = join(readOnlyDir, "inbox.json")
    writeFileSync(target, "before\n", { mode: 0o600 })
    chmodSync(readOnlyDir, 0o500)
    const payload = { attention: { actionable_unread: [], pending_balls: [] }, events: [], cursor: 11 }
    try {
      const { result, calls } = await runManagedFetchCliAgainst(
        ["inbox", "--consume", "--json-to-file", target],
        () => ({
          result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
        }),
      )

      expect(result.code).toBe(0)
      expect(calls).toHaveLength(1)
      expect(result.stdout).toBe(`tribe inbox: 0 row(s), cursor 11, written to ${target}\n`)
      expect(readFileSync(target, "utf8")).toBe(`${JSON.stringify(payload, null, 2)}\n`)
    } finally {
      chmodSync(readOnlyDir, 0o700)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("members accepts --json for scripts and still emits the JSON rows", async () => {
    const snapshot = { sessions: [{ id: "member-1", name: "@agent/1", launch_id: "launch-1" }] }
    const { result } = await runManagedFetchCliAgainst(["members", "--json"], () => ({
      result: { content: [{ type: "text", text: JSON.stringify(snapshot) }], structuredContent: snapshot },
    }))

    expect(result).toEqual({ code: 0, signal: null, stdout: `${JSON.stringify(snapshot)}\n`, stderr: "" })
  })

  it("pending --all renders every owner and --json preserves the typed snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-pending-all-"))
    const socketPath = join(dir, "tribe.sock")
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    const snapshot = {
      all: true,
      count: 2,
      owner_count: 2,
      oldest_age_ms: 10_800_000,
      pending: [],
      owners: [
        {
          owner: "@agent/2",
          count: 1,
          oldest_age_ms: 10_800_000,
          pending: [
            {
              request_id: "req-agent-2",
              recipient: "@agent/2",
              sender: "@chief",
              summary: "review immutable carrier",
              opened_at: "2026-07-14T08:00:00.000Z",
              age_ms: 10_800_000,
              message_id: "msg-agent-2",
              fanout: "first",
              owner_transport_registered: false,
              owner_transport_state: "disconnected",
              owner_state: "unknown",
              owner_answer_capability: "not-observed",
              owner_transport_reason: "owner-unknown-no-transport",
              owner_transport_observed_at: "2026-07-14T11:00:00.000Z",
            },
          ],
        },
        {
          owner: "@ci",
          count: 1,
          oldest_age_ms: 60_000,
          pending: [
            {
              request_id: "req-ci",
              recipient: "@ci",
              sender: "@chief",
              summary: "run focused gate",
              opened_at: "2026-07-14T10:59:00.000Z",
              age_ms: 60_000,
              message_id: "msg-ci",
              fanout: "first",
              owner_transport_registered: true,
              owner_transport_state: "connected",
              owner_state: "live",
              owner_answer_capability: "observed",
              owner_transport_reason: "connected-pid-live-transport",
              owner_transport_observed_at: "2026-07-14T11:00:00.000Z",
            },
          ],
        },
      ],
    }
    const expiredSnapshot = {
      all: true,
      expired: true,
      count: 2,
      owner_count: 1,
      oldest_age_ms: 10_800_000,
      pending: [],
      owners: [
        {
          owner: "@agent/2",
          count: 2,
          oldest_age_ms: 10_800_000,
          pending: [
            {
              request_id: "req-manual",
              recipient: "@agent/2",
              sender: "@chief",
              summary: "closed after an out-of-band decision",
              opened_at: "2026-07-14T08:00:00.000Z",
              age_ms: 10_800_000,
              message_id: "msg-manual",
              fanout: "first",
              status: "unanswered",
              settlement: "manual-close",
              settled_at: "2026-07-14T10:00:00.000Z",
            },
            {
              request_id: "req-gc",
              recipient: "@agent/2",
              sender: "@chief",
              summary: "never answered before retention",
              opened_at: "2026-07-14T09:00:00.000Z",
              age_ms: 7_200_000,
              message_id: "msg-gc",
              fanout: "first",
              status: "unanswered",
              settlement: "gc-expired",
              settled_at: "2026-07-14T10:30:00.000Z",
            },
          ],
        },
      ],
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> }
          calls.push({ method: request.method, params: request.params })
          const response = request.params?.expired === true ? expiredSnapshot : snapshot
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { structuredContent: response } })}\n`,
          )
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const env = { ...process.env, TRIBE_SOCKET: socketPath, TRIBE_NO_AUTOSTART: "1" }
      const human = await runCliAsync(["pending", "--all"], env)
      const json = await runCliAsync(["pending", "--all", "--json"], env)
      const expiredHuman = await runCliAsync(["pending", "--all", "--expired"], env)
      const expiredJson = await runCliAsync(["pending", "--all", "--expired", "--json"], env)

      expect(human).toMatchObject({ code: 0, stderr: "" })
      expect(human.stdout).toContain("2 pending request(s) across 2 owner(s)")
      expect(human.stdout).toContain("@agent/2: 1 (oldest 180m ago)")
      expect(human.stdout).toContain("DEGRADED — current owner has no connected, PID-live transport")
      expect(human.stdout).toContain("obligation remains open; no automatic close/reroute")
      expect(human.stdout).not.toMatch(/@ci:.*DEGRADED/)
      expect(human.stdout).toContain("req-agent-2  from @chief  to @agent/2  review immutable carrier")
      expect(expiredHuman.stdout).toContain("req-manual")
      expect(expiredHuman.stdout).toContain("settlement=manual-close")
      expect(expiredHuman.stdout).toContain("req-gc")
      expect(expiredHuman.stdout).toContain("settlement=gc-expired")
      expect(JSON.parse(json.stdout)).toEqual(snapshot)
      expect(JSON.parse(expiredJson.stdout)).toEqual(expiredSnapshot)
      expect(calls).toEqual([
        { method: "tribe.pending", params: { all: true } },
        { method: "tribe.pending", params: { all: true } },
        { method: "tribe.pending", params: { all: true, expired: true } },
        { method: "tribe.pending", params: { all: true, expired: true } },
      ])
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // 24664: DEGRADED is reserved for transport-down. A pull seat between reads
  // will read at its next tick, so it renders its read age instead.
  it("pending renders one sentence per owner answer reason and reserves DEGRADED for transport-down", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-pending-reasons-"))
    const socketPath = join(dir, "tribe.sock")
    const observedAt = "2026-09-16T20:00:00.000Z"
    const ball = (owner: string, reason: string, readAgeMs: number | null) => ({
      request_id: `req-${owner}`,
      recipient: owner,
      sender: "@chief",
      summary: `work for ${owner}`,
      opened_at: "2026-09-16T19:55:00.000Z",
      age_ms: 300_000,
      message_id: `msg-${owner}`,
      fanout: "first",
      owner_transport_registered: reason !== "owner-unknown-no-transport",
      owner_transport_state: reason === "owner-unknown-no-transport" ? "disconnected" : "connected",
      owner_state: reason === "owner-unknown-no-transport" ? "unknown" : "live",
      owner_answer_capability: "not-observed",
      owner_transport_reason: reason,
      owner_last_mailbox_read_age_ms: readAgeMs,
      owner_transport_observed_at: observedAt,
      owner_transport_offline_since: reason === "owner-unknown-no-transport" ? "2026-09-16T19:57:00.000Z" : null,
    })
    const owners = [
      ball("@dev/3", "connected-no-consumer", 240_000),
      ball("@dev/4", "connected-no-consumer", null),
      ball("@relay", "mailbox-read-unavailable", 3_600_000),
      ball("@gone", "owner-unknown-no-transport", null),
    ]
    const allSnapshot = {
      all: true,
      count: owners.length,
      owner_count: owners.length,
      oldest_age_ms: 300_000,
      pending: owners,
      owners: owners.map((row) => ({ owner: row.recipient, count: 1, oldest_age_ms: 300_000, pending: [row] })),
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; params?: Record<string, unknown> }
          const response =
            request.params?.owner === "@dev/3"
              ? { owner: "@dev/3", expired: false, pending: [owners[0]], count: 1 }
              : allSnapshot
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { structuredContent: response } })}\n`,
          )
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const env = { ...process.env, TRIBE_SOCKET: socketPath, TRIBE_NO_AUTOSTART: "1" }
      const all = await runCliAsync(["pending", "--all"], env)
      const one = await runCliAsync(["pending", "--owner", "@dev/3"], env)

      expect(all).toMatchObject({ code: 0, stderr: "" })
      const ownerLine = (owner: string) => all.stdout.split("\n").find((line) => line.startsWith(`  ${owner}: `))
      expect(ownerLine("@dev/3")).toBe("  @dev/3: 1 (oldest 5m ago)  pull; last read 4m ago")
      expect(ownerLine("@dev/4")).toBe("  @dev/4: 1 (oldest 5m ago)  pull; never read")
      expect(ownerLine("@relay")).toBe(
        `  @relay: 1 (oldest 5m ago)  MAILBOX UNREADABLE — current owner is connected but cannot read its own mailbox as of ${observedAt}; obligation remains open; no automatic close/reroute`,
      )
      expect(ownerLine("@gone")).toBe(
        `  @gone: 1 (oldest 5m ago)  DEGRADED — current owner has no connected, PID-live transport; offline since 2026-09-16T19:57:00.000Z; observed as of ${observedAt}; obligation remains open; no automatic close/reroute`,
      )
      expect(all.stdout.match(/DEGRADED/g)).toHaveLength(1)

      expect(one).toMatchObject({ code: 0, stderr: "" })
      expect(one.stdout).toContain(
        "req-@dev/3  from @chief  5m ago  opened 2026-09-16T19:55:00.000Z  due none  fanout=first  (msg msg-@dev/3)  pull; last read 4m ago",
      )
      expect(one.stdout).not.toContain("DEGRADED")
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // 29002: a late ball must not read as normal. Human rows carry the
  // opened/due timestamps in strict ISO form and an OVERDUE mark when the
  // daemon reports the ball expired or its due time has passed; --json
  // passes the same fields through untouched.
  it("pending prints opened and due per row and marks a past-due ball OVERDUE", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-pending-due-"))
    const socketPath = join(dir, "tribe.sock")
    const base = {
      recipient: "@dev/3",
      sender: "@chief",
      opened_at: "2026-09-16T19:55:00.000Z",
      age_ms: 300_000,
      fanout: "first",
      owner_transport_registered: true,
      owner_transport_state: "connected",
      owner_state: "live",
      owner_answer_capability: "observed",
      owner_transport_reason: "registered-transport",
      owner_last_mailbox_read_age_ms: 60_000,
      owner_transport_observed_at: "2026-09-16T20:00:00.000Z",
      owner_transport_offline_since: null,
    }
    const rows = [
      {
        ...base,
        request_id: "req-late",
        summary: "late work",
        message_id: "msg-late",
        status: "expired",
        expires_at: "2026-09-16T19:56:00.000Z",
      },
      {
        ...base,
        request_id: "req-ontime",
        summary: "on-time work",
        message_id: "msg-ontime",
        status: "active",
        expires_at: "2999-01-01T00:00:00.000Z",
      },
      {
        ...base,
        request_id: "req-incident",
        summary: "watcher holding",
        message_id: "msg-incident",
        status: "active",
        expires_at: null,
      },
    ]
    const oneSnapshot = { owner: "@dev/3", expired: false, pending: rows, count: rows.length }
    const allSnapshot = {
      all: true,
      expired: false,
      count: rows.length,
      owner_count: 1,
      oldest_age_ms: 300_000,
      pending: rows,
      owners: [{ owner: "@dev/3", count: rows.length, oldest_age_ms: 300_000, pending: rows }],
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; params?: Record<string, unknown> }
          const response = request.params?.owner === "@dev/3" ? oneSnapshot : allSnapshot
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { structuredContent: response } })}\n`,
          )
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const env = { ...process.env, TRIBE_SOCKET: socketPath, TRIBE_NO_AUTOSTART: "1" }
      const one = await runCliAsync(["pending", "--owner", "@dev/3"], env)
      const all = await runCliAsync(["pending", "--all"], env)
      const json = await runCliAsync(["pending", "--owner", "@dev/3", "--json"], env)

      expect(one).toMatchObject({ code: 0, stderr: "" })
      expect(one.stdout).toContain(
        "req-late  from @chief  5m ago  OVERDUE  opened 2026-09-16T19:55:00.000Z  due 2026-09-16T19:56:00.000Z  fanout=first  (msg msg-late)",
      )
      expect(one.stdout).toContain(
        "req-ontime  from @chief  5m ago  opened 2026-09-16T19:55:00.000Z  due 2999-01-01T00:00:00.000Z  fanout=first  (msg msg-ontime)",
      )
      expect(one.stdout).toContain("req-incident  from @chief  5m ago  opened 2026-09-16T19:55:00.000Z  due none")
      expect(one.stdout.match(/OVERDUE/g)).toHaveLength(1)

      expect(all).toMatchObject({ code: 0, stderr: "" })
      expect(all.stdout).toContain(
        "req-late  from @chief  to @dev/3  late work  OVERDUE  opened 2026-09-16T19:55:00.000Z  due 2026-09-16T19:56:00.000Z  (msg msg-late)",
      )
      expect(all.stdout.match(/OVERDUE/g)).toHaveLength(1)

      expect(JSON.parse(json.stdout)).toEqual(oneSnapshot)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
    }
  })

  it("pending --all --json flushes snapshots larger than the stdout pipe buffer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-pending-all-large-"))
    const socketPath = join(dir, "tribe.sock")
    const pending = {
      request_id: "req-large",
      recipient: "@chief",
      sender: "@fleet",
      summary: "large fleet snapshot",
      content: "x".repeat(200_000),
      opened_at: "2026-08-13T00:00:00.000Z",
      age_ms: 60_000,
      message_id: "msg-large",
      fanout: "first",
    }
    const snapshot = {
      all: true,
      expired: false,
      scope: "all",
      pending: [pending],
      owners: [{ owner: "@chief", count: 1, oldest_age_ms: 60_000, pending: [pending] }],
      owner_count: 1,
      oldest_age_ms: 60_000,
      count: 1,
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        const request = JSON.parse(buffer.slice(0, newline)) as { id: number }
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { structuredContent: snapshot } })}\n`)
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["pending", "--all", "--json"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result).toMatchObject({ code: 0, stderr: "" })
      expect(result.stdout.length).toBeGreaterThan(400_000)
      expect(JSON.parse(result.stdout)).toEqual(snapshot)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // #44472 — `tribe log --id`: one message by id is a snapshot lookup, so the
  // verb reuses the fetch handler (and sends no receipt key) and prints the FULL body,
  // unlike the 120-character cut in a recent-log line.
  it("log --id prints one message's full body from the fetch snapshot read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-log-id-"))
    const socketPath = join(dir, "tribe.sock")
    const body = "y".repeat(300)
    const messageId = "b6bd2b9f-1111-4222-8333-944455556666"
    const events = [
      {
        id: messageId,
        rowid: 42,
        type: "response",
        from: "@chief",
        to: "@dev/22",
        content: body,
        bead: null,
        ref: "ball-1",
        reply: null,
        ts: "2026-12-11T23:48:31.994Z",
        summary: "one line",
        settlement: "untracked",
      },
    ]
    let seen: { method?: string; params?: Record<string, unknown> } = {}
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        const request = JSON.parse(buffer.slice(0, newline)) as {
          id: number
          method?: string
          params?: Record<string, unknown>
        }
        seen = { method: request.method, params: request.params }
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { events, cursor: 1 } })}\n`)
      })
    })
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["log", "--id", messageId], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result).toMatchObject({ code: 0, stderr: "" })
      expect(result.stdout).toContain("TRIBE MESSAGE — 1 row")
      expect(result.stdout).toContain("one line")
      // The full body, past fmtMsg's 120-character recent-log cut.
      expect(result.stdout).toContain(body)
      // One snapshot read through the verb that owns ids, and inspection is
      // not a mailbox acknowledgement.
      expect(seen.method).toBe("cli_session_fetch_read_v1")
      expect(seen.params?.ids).toEqual([messageId])
      // #44694: the snapshot boundary refuses `receipt` when the key is present at all, false included, so
      // the verb sends none; the fake socket would otherwise echo an answer over the real refusal.
      expect(Object.prototype.hasOwnProperty.call(seen.params ?? {}, "receipt")).toBe(false)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("log --id names an id that resolves to nothing, and exits 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-log-id-unknown-"))
    const socketPath = join(dir, "tribe.sock")
    const missingId = "00000000-dead-beef-0000-000000000000"
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        const request = JSON.parse(buffer.slice(0, newline)) as { id: number }
        socket.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: { events: [], cursor: 1, settlement_unknown_ids: [missingId] },
          })}\n`,
        )
      })
    })
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["log", "--id", missingId], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result.code).toBe(2)
      expect(result.stderr).toContain(`no message and no tracked request with '${missingId}'`)
      expect(result.stdout).toBe("")
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("log --id refuses --follow by name instead of mixing a follow with a snapshot", () => {
    const result = runCli(["log", "--id", "b6bd2b9f-1111", "--follow"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--id is its own snapshot read")
  })

  it("log --all --json flushes snapshots larger than the stdout pipe buffer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-log-all-large-"))
    const socketPath = join(dir, "tribe.sock")
    const snapshot = {
      messages: [
        {
          id: "msg-large",
          type: "notify",
          sender: "@fleet",
          recipient: "@chief",
          content: "x".repeat(400_000),
          bead_id: null,
          ref: "pipe-flush-fixture",
          request: null,
          reply: null,
          ts: Date.parse("2026-08-13T00:00:00.000Z"),
        },
      ],
      query: { all: true, ref_prefix: "pipe-flush-fixture", reply_prefix: null },
    }
    const expectedOutput = `${JSON.stringify(snapshot)}\n`
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        const request = JSON.parse(buffer.slice(0, newline)) as { id: number }
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: snapshot })}\n`)
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["log", "--all", "--ref-prefix", "pipe-flush-fixture", "--json"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result).toMatchObject({ code: 0, stderr: "" })
      expect(result.stdout).toHaveLength(expectedOutput.length)
      expect(result.stdout).toBe(expectedOutput)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("members --all flushes snapshots larger than the stdout pipe buffer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-members-all-large-"))
    const socketPath = join(dir, "tribe.sock")
    const snapshot = {
      sessions: [
        {
          id: "member-large",
          name: "@agent/large",
          launch_id: "launch-large",
          detail: "x".repeat(400_000),
        },
      ],
    }
    const expectedOutput = `${JSON.stringify(snapshot)}\n`
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        const request = JSON.parse(buffer.slice(0, newline)) as { id: number }
        const result = { content: [{ type: "text", text: JSON.stringify(snapshot) }] }
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["members", "--all"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result).toMatchObject({ code: 0, stderr: "" })
      expect(result.stdout).toHaveLength(expectedOutput.length)
      expect(result.stdout).toBe(expectedOutput)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("members --all exits nonzero and diagnoses a consumer that closes stdout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-members-closed-stdout-"))
    const socketPath = join(dir, "tribe.sock")
    const snapshot = {
      sessions: [{ id: "member-large", name: "@agent/large", detail: "x".repeat(4_000_000) }],
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        const request = JSON.parse(buffer.slice(0, newline)) as { id: number }
        const result = { content: [{ type: "text", text: JSON.stringify(snapshot) }] }
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await new Promise<{ code: number | null; stderr: string }>((resolveRun) => {
        const child = spawn(
          "bash",
          [
            "-o",
            "pipefail",
            "-c",
            '"$1" "$2" members --all | head -c 0 >/dev/null',
            "tribe-members-closed-stdout",
            BUN_BIN,
            CLI,
          ],
          {
            env: { ...process.env, TRIBE_SOCKET: socketPath, TRIBE_NO_AUTOSTART: "1" },
            stdio: ["ignore", "ignore", "pipe"],
            timeout: 5_000,
          },
        )
        let stderr = ""
        child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")))
        child.on("close", (code) => resolveRun({ code, stderr: stripAnsi(stderr) }))
      })

      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain("failed to write complete JSON payload to stdout")
      expect(result.stderr.trim().split("\n")).toHaveLength(1)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("21049: read-only diagnostics never register an inherited managed persona", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-diagnostics-"))
    const socketPath = join(dir, "tribe.sock")
    const methods: string[] = []
    const doctorCanaryResponse = createDoctorCanaryResponder()
    const holder = {
      id: "holder-session",
      name: "@chief",
      role: "member",
      domains: ["coordination"],
      pid: 4242,
      claudeSessionId: null,
      connectedAt: Date.now(),
      uptimeMs: 1_000,
      idleMs: 0,
      cwd: "/repo",
      source: "daemon",
      protocol_versions: [TRIBE_PROTOCOL_VERSION],
      version_state: "current",
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string }
          methods.push(request.method)
          const daemon = {
            pid: 99,
            uptime: 10,
            clients: 1,
            dbPath: join(dir, "tribe.db"),
            socketPath,
            code_identity: { cert: TRIBE_SHA, root: TRIBE_ROOT },
            protocol_version: TRIBE_PROTOCOL_VERSION,
          }
          const canaryResult = request.method === "cli_health" ? null : doctorCanaryResponse(request.method)
          const result =
            canaryResult ??
            (request.method === "tribe.members"
              ? { content: [{ type: "text", text: JSON.stringify({ schema: "tribe-members/2", sessions: [] }) }] }
              : request.method === "cli_status"
                ? { sessions: [holder], daemon }
                : request.method === "cli_health"
                  ? {
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify({ issues: [], cadence: { inbox_lag: [], not_computed: {} } }),
                        },
                      ],
                      sessions: [holder],
                      daemon,
                      bridge_lost: ARMED_BRIDGE_LOST,
                      health_sample: ON_CADENCE_SAMPLE,
                    }
                  : request.method === "cli_log"
                    ? { messages: [] }
                    : request.method === "tribe.health"
                      ? {
                          content: [
                            {
                              type: "text",
                              text: JSON.stringify({
                                code_pin: {
                                  stale: false,
                                  reason: null,
                                  running: "abc",
                                  on_disk: "abc",
                                  superproject_pin: "abc",
                                },
                              }),
                            },
                          ],
                        }
                      : { error: `unexpected method ${request.method}` })
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const env = {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NAME: "@chief",
        TRIBE_TAKEOVER: "1",
        TRIBE_NO_AUTOSTART: "1",
      }

      for (const args of [["doctor"], ["health"], ["status"], ["log", "--limit", "1"]]) {
        const result = await runCliAsync(args, env)
        expect(result, `${args[0]} failed: ${result.stderr}`).toMatchObject({ code: 0 })
        if (args[0] === "health") {
          expect(result.stdout).toContain("No issues detected.\n  Not computed: answer times, open balls, store growth")
        }
      }

      expect(methods).toEqual([
        "cli_status",
        "tribe.members",
        "cli_health",
        "register",
        "cli_inbox_wait",
        "tribe.send",
        "tribe.fetch",
        "cli_health",
        "cli_status",
        "cli_log",
      ])
      expect(methods.filter((method) => method === "register")).toHaveLength(1)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("doctor exits UNKNOWN instead of certifying unresolved code identity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-doctor-unknown-"))
    const socketPath = join(dir, "tribe.sock")
    const methods: string[] = []
    const doctorCanaryResponse = createDoctorCanaryResponder()
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string }
          methods.push(request.method)
          const canaryResult = doctorCanaryResponse(request.method)
          const result =
            request.method === "cli_status"
              ? {
                  sessions: [],
                  daemon: {
                    protocol_version: TRIBE_PROTOCOL_VERSION,
                    code_identity: { cert: null, root: "/missing/tribe" },
                  },
                }
              : request.method === "tribe.members"
                ? { content: [{ type: "text", text: JSON.stringify({ schema: "tribe-members/2", sessions: [] }) }] }
                : canaryResult
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result,
            })}\n`,
          )
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["doctor"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result.code).toBe(2)
      expect(result.stderr).toContain(
        "UNKNOWN — code identity: daemon code identity is unresolved path=/missing/tribe errno=UNREPORTED_CERT",
      )
      expect(`${result.stdout}\n${result.stderr}`).not.toContain("OK — code identity")
      expect(methods).toEqual([
        "cli_status",
        "tribe.members",
        "cli_health",
        "register",
        "cli_inbox_wait",
        "tribe.send",
        "tribe.fetch",
      ])
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("doctor reports an exact CRITICAL diagnosis and executable remedy when the long-poll canary times out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-doctor-critical-"))
    const socketPath = join(dir, "tribe.sock")
    const methods: string[] = []
    const doctorCanaryResponse = createDoctorCanaryResponder("timeout")
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string }
          methods.push(request.method)
          const canaryResult = doctorCanaryResponse(request.method)
          const result =
            request.method === "cli_status"
              ? {
                  sessions: [],
                  daemon: {
                    protocol_version: TRIBE_PROTOCOL_VERSION,
                    code_identity: { cert: TRIBE_SHA, root: TRIBE_ROOT },
                  },
                }
              : request.method === "tribe.members"
                ? { content: [{ type: "text", text: JSON.stringify({ schema: "tribe-members/2", sessions: [] }) }] }
                : canaryResult
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["doctor"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result.code).toBe(1)
      expect(result.stdout).toContain(
        `OK — code identity running=${TRIBE_SHA} on_disk=${TRIBE_SHA} pin=${EXPECTED_HOST_PIN}`,
      )
      expect(result.stderr).toContain("CRITICAL — rail canary failed: long-poll returned status=timeout timed_out=true")
      expect(result.stderr).toContain(
        'REMEDY — run `tribe restart --reason "doctor rail canary failed"`, then re-run `tribe doctor`',
      )
      expect(result.stderr).toContain("FINAL FAIL — derived from the worst doctor check")
      expect(methods).toEqual([
        "cli_status",
        "tribe.members",
        "cli_health",
        "register",
        "cli_inbox_wait",
        "tribe.send",
        "tribe.fetch",
      ])
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("doctor against a mismatched daemon prints the exact CRITICAL identity line and remedy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-doctor-mismatch-"))
    const socketPath = join(dir, "tribe.sock")
    const doctorCanaryResponse = createDoctorCanaryResponder()
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string }
          const canaryResult = doctorCanaryResponse(request.method)
          const result =
            request.method === "cli_status"
              ? {
                  sessions: [],
                  daemon: {
                    protocol_version: TRIBE_PROTOCOL_VERSION,
                    code_identity: { cert: "deadbeef", root: TRIBE_ROOT },
                  },
                }
              : request.method === "tribe.members"
                ? { content: [{ type: "text", text: JSON.stringify({ schema: "tribe-members/2", sessions: [] }) }] }
                : canaryResult
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["doctor"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result.code).toBe(1)
      expect(result.stderr).toContain(
        `CRITICAL — code identity: daemon code integrity mismatch running=deadbeef on_disk=${TRIBE_SHA} ` +
          `pin=${EXPECTED_HOST_PIN}`,
      )
      expect(result.stderr).toContain(
        `REMEDY — compare the selected Tribe source root with the daemon-reported root ${TRIBE_ROOT}; reload the daemon from the intended source, then re-run \`tribe doctor\``,
      )
      expect(result.stdout).toContain("OK — rail canary message=00000000-0000-4000-8000-000000000001")
      expect(result.stderr).toContain("FINAL FAIL — derived from the worst doctor check")
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("projects durable message refs as filtered JSON for level-triggered controllers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-log-ref-"))
    const socketPath = join(dir, "tribe.sock")
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    const message = {
      id: "page-message",
      type: "request",
      sender: "@agent/8",
      recipient: "@fleet",
      content: "inspect vanished owner",
      bead_id: null,
      ref: "ball-controller:v1:owner-epoch:@agent/6:launch-1",
      request: "ball-rescue:v1:%40agent%2F6:launch-1",
      reply: null,
      ts: 123,
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> }
          calls.push({ method: request.method, params: request.params })
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result: {
                messages: [message],
                query: {
                  all: true,
                  ref_prefix: "ball-controller:v1:",
                  reply_prefix: "ball-rescue:v1:",
                },
              },
            })}\n`,
          )
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(
        ["log", "--json", "--ref-prefix", "ball-controller:v1:", "--reply-prefix", "ball-rescue:v1:", "--all"],
        {
          ...process.env,
          TRIBE_SOCKET: socketPath,
          TRIBE_NO_AUTOSTART: "1",
        },
      )

      expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" })
      expect(JSON.parse(result.stdout)).toEqual({
        messages: [message],
        query: { all: true, ref_prefix: "ball-controller:v1:", reply_prefix: "ball-rescue:v1:" },
      })
      expect(calls).toEqual([
        {
          method: "cli_log",
          params: { all: true, ref_prefix: "ball-controller:v1:", reply_prefix: "ball-rescue:v1:" },
        },
      ])
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // 30865: exercise actual argv -> RPC timeout_ms, not only help descriptors.
  // Existing waits cover 0s but miss bare milliseconds and the new spelling.
  it.each(["wait", "inbox-wait"])("%s delivers numeric forms, suffixes, defaults and precedence", async (verb) => {
    const cases: Array<[string[], number]> = [
      [[], verb === "wait" ? 300_000 : 30_000],
      [["--timeout", "480000"], 480_000],
      [["--timeout-ms", "480000"], 480_000],
      [["--timeout", "0"], 0],
      [["--timeout-ms", "0"], 0],
      [["--timeout", "bad", "--timeout-ms", "7"], 7],
      [["--timeout", "2s"], 2_000],
      [["--timeout", "2m"], 120_000],
      // 30526: the whole requested time is the deadline; only each RPC stays at 30 s.
      [["--timeout", "54m"], 3_240_000],
      [["--timeout", "1h"], 3_600_000],
    ]
    for (const [flags, timeoutMs] of cases) {
      const { result, calls } = await runManagedPendingCliAgainst(
        (request) => ({
          result:
            request.method === "cli_protocol"
              ? { protocol_version: TRIBE_PROTOCOL_VERSION }
              : {
                  status: request.params?.timeout_ms === 0 && timeoutMs > 0 ? "timeout" : "woken",
                  session: "@chief",
                  unread_count: 1,
                  oldest_unread_age_min: 0,
                  oldest_unread_ts: 1,
                  waited_ms: 0,
                  effective_timeout_ms: timeoutMs,
                  timed_out: request.params?.timeout_ms === 0 && timeoutMs > 0,
                  aborted: false,
                  baseline_seq: 0,
                  attention: {
                    actionable_unread: [],
                    pending_balls: [],
                    pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
                  },
                },
        }),
        { args: [verb, "--session", "@chief", ...flags, "--json"] },
      )
      expect(result, `${verb} ${flags.join(" ")}: ${result.stderr}`).toMatchObject({ code: 0, stderr: "" })
      // The reconnect loop sends at most 30s per RPC and subtracts elapsed
      // time. Its public effective budget stays exact.
      expect((JSON.parse(result.stdout) as { effective_timeout_ms: number }).effective_timeout_ms).toBe(timeoutMs)
      const waitCalls = calls.filter((call) => call.method === "cli_inbox_wait")
      expect(waitCalls[0]?.params?.timeout_ms).toBe(0)
      const sentTimeout = waitCalls.at(-1)?.params?.timeout_ms as number
      const chunkMs = Math.min(timeoutMs, 30_000)
      expect(sentTimeout).toBeLessThanOrEqual(chunkMs)
      expect(sentTimeout).toBeGreaterThanOrEqual(Math.max(0, chunkMs - 1_000))
    }
    for (const flags of [
      ["--timeout", "1.5"],
      ["--timeout", "-1"],
      ["--timeout", "bad"],
      ["--timeout-ms", "1s"],
      ["--timeout-ms", "1.5"],
      ["--timeout-ms", "-1"],
      ["--timeout", "1s", "--timeout-ms", "bad"],
      ["--timeout", "9".repeat(310)],
    ]) {
      const result = runCli([verb, "--session", "@chief", ...flags, "--json"])
      expect(result.code).toBe(2)
      expect(result.stderr).toContain(`bad ${flags.at(-2)}`)
    }
  })

  it("keeps explicit inbox targeting compatible and makes managed targeting reject stale daemons", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-drain-"))
    const socketPath = join(dir, "tribe.sock")
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    const waitResult = {
      status: "woken",
      session: "@chief",
      unread_count: 0,
      oldest_unread_age_min: 0,
      oldest_unread_ts: 0,
      waited_ms: 0,
      effective_timeout_ms: 0,
      timed_out: false,
      aborted: false,
      attention: {
        actionable_unread: [],
        pending_balls: [],
        pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
      },
    }
    const result = {
      ...waitResult,
      drained_count: 1,
      events: [{ from: "@agent/7", type: "request", content: "review carrier" }],
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> }
          calls.push({ method: request.method, params: request.params })
          const response =
            request.method === "cli_protocol"
              ? { jsonrpc: "2.0", id: request.id, result: { protocol_version: TRIBE_PROTOCOL_VERSION } }
              : request.method.endsWith("_by_launch_v1")
                ? {
                    jsonrpc: "2.0",
                    id: request.id,
                    error: { code: -32601, message: `Method not found: ${request.method}` },
                  }
                : {
                    jsonrpc: "2.0",
                    id: request.id,
                    result: request.method === "cli_inbox_wait" ? { ...waitResult, baseline_seq: 0 } : result,
                  }
          socket.write(`${JSON.stringify(response)}\n`)
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      // The runner's own launch identity left out, as every other fixture here leaves it: a suite run from a hab
      // seat or service carries HAB_ID_TOKEN_FILE, which the token reader prefers over the HAB_ID_TOKEN this test
      // sets, so the managed calls below sent the runner's launch instead of the fixture's.
      const ambient: NodeJS.ProcessEnv = { ...process.env }
      for (const name of tribeAmbientEnvironmentNames()) delete ambient[name]
      const explicitEnv = {
        ...ambient,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_OPERATOR_CAPABILITY: "must-not-cross-the-wire",
      }
      const status = await runCliAsync(["inbox-status", "--session", "@chief", "--json"], explicitEnv)
      const wait = await runCliAsync(["inbox-wait", "--session", "@chief", "--timeout", "0s", "--json"], explicitEnv)
      const drain = await runCliAsync(["inbox-drain", "--session", "@chief", "--limit", "1", "--json"], explicitEnv, {
        operatorCapability: "fd-only-operator-secret",
      })

      expect(status).toMatchObject({ code: 0, stderr: "" })
      expect(drain).toMatchObject({
        code: 0,
        stderr:
          "tribe inbox-drain: read was destructive; messages consumed and cursor advanced. Use --peek to read without consuming.\n",
      })
      for (const cli of [status, drain]) {
        expect(JSON.parse(cli.stdout)).toMatchObject({ ...result, waited_ms: expect.any(Number) })
      }
      expect(wait).toMatchObject({ code: 0, stderr: "" })
      expect(JSON.parse(wait.stdout)).toEqual({ ...waitResult, waited_ms: expect.any(Number) })

      const managedEnv = {
        ...ambient,
        TRIBE_SOCKET: socketPath,
        ...launchEnvironment("managed-stale-daemon-launch"),
        TRIBE_NAME: "@dev/2",
        TRIBE_SESSION_NAME: "@dev/2",
        TRIBE_NO_AUTOSTART: "1",
      }
      const managedStatus = await runCliAsync(["inbox-status", "--json"], managedEnv)
      const managedWait = await runCliAsync(["inbox-wait", "--timeout", "0s", "--json"], managedEnv)
      const managedDrain = await runCliAsync(["inbox-drain", "--json"], managedEnv, {
        operatorCapability: "fd-only-operator-secret",
      })
      for (const cli of [managedStatus, managedWait, managedDrain]) {
        expect(cli.code).not.toBe(0)
        expect(cli.stderr).toMatch(/stale.*restart/i)
      }

      expect(calls).toEqual([
        { method: "cli_inbox_status", params: { session: "@chief" } },
        { method: "cli_protocol", params: undefined },
        { method: "cli_inbox_wait", params: { session: "@chief", timeout_ms: 0 } },
        {
          method: "cli_inbox_drain",
          params: { session: "@chief", limit: 1, operator_capability: "fd-only-operator-secret" },
        },
        {
          method: "cli_inbox_status_by_launch_v1",
          params: {
            launch_id: "managed-stale-daemon-launch",
            id_token: launchToken("managed-stale-daemon-launch"),
            persona: "@dev/2",
            receipt: true,
          },
        },
        { method: "cli_protocol", params: undefined },
        {
          method: "cli_inbox_wait_by_launch_v1",
          params: {
            launch_id: "managed-stale-daemon-launch",
            id_token: launchToken("managed-stale-daemon-launch"),
            persona: "@dev/2",
            timeout_ms: 0,
          },
        },
        {
          method: "cli_inbox_drain_by_launch_v1",
          params: {
            launch_id: "managed-stale-daemon-launch",
            id_token: launchToken("managed-stale-daemon-launch"),
            persona: "@dev/2",
            limit: 10,
            operator_capability: "fd-only-operator-secret",
          },
        },
      ])
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("renders an unclassified inbox-drain authority failure as could-not-evaluate JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-drain-authority-"))
    const socketPath = join(dir, "tribe.sock")
    const server = createServer((socket) => {
      socket.once("data", (chunk) => {
        const request = JSON.parse(chunk.toString("utf8").trim()) as { id: number }
        socket.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            error: {
              code: -32004,
              message: "could-not-evaluate inbox drain authority: an operator capability is not configured",
              data: { kind: "could-not-evaluate", reason: "operator-capability-unconfigured" },
            },
          })}\n`,
        )
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["inbox-drain", "--session", "@dev/1", "--json"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result).toMatchObject({ code: 1, stdout: "" })
      expect(JSON.parse(result.stderr)).toEqual({
        error: {
          code: -32004,
          kind: "could-not-evaluate",
          message: "could-not-evaluate inbox drain authority: an operator capability is not configured",
          reason: "operator-capability-unconfigured",
        },
      })
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("inbox --json timeout writes an error object to stdout, not an empty document", async () => {
    // #27089: a silent daemon used to leave stdout empty, so jq of the file
    // read as an empty inbox. The client deadline is 10s; keep this above it.
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-timeout-"))
    const socketPath = join(dir, "tribe.sock")
    const server = createServer((socket) => {
      socket.on("error", () => {
        /* ignore */
      })
      socket.on("data", () => {
        /* hold the request; never reply so the client deadline owns the outcome */
      })
    })

    try {
      await new Promise<void>((listening) => server.listen(socketPath, listening))
      const result = await runCliAsync(
        ["inbox", "--json"],
        {
          ...process.env,
          TRIBE_SOCKET: socketPath,
          TRIBE_NO_AUTOSTART: "1",
          HAB_ID_TOKEN: launchToken("sid-dev13", "@dev/13"),
        },
        { timeoutMs: 20_000 },
      )

      expect(result.code).toBe(1)
      expect(result.stdout.trim().length).toBeGreaterThan(0)
      const body = JSON.parse(result.stdout) as {
        error?: { code?: unknown; kind?: unknown }
        attention?: unknown
      }
      expect(body.error?.code).toBe("TRIBE_DAEMON_CALL_TIMEOUT")
      expect(body.attention).toBeUndefined()
      expect(result.stderr).toMatch(/timed out after 10000ms/)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  }, 25_000)

  it("keeps a pre-existing deadline response visible without publishing a new JSON wake", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-wait-attention-"))
    const socketPath = join(dir, "tribe.sock")
    const attention = {
      actionable_unread: [{ id: "response-at-deadline", type: "response" }],
      pending_balls: [],
      pending_balls_summary: { total: 0, oldest_age_ms: 0, truncated: false },
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string }
          const result =
            request.method === "cli_protocol"
              ? { protocol_version: TRIBE_PROTOCOL_VERSION }
              : {
                  status: "timeout",
                  session: "@chief",
                  unread_count: 0,
                  oldest_unread_age_min: 0,
                  oldest_unread_ts: 0,
                  waited_ms: 0,
                  effective_timeout_ms: 0,
                  timed_out: true,
                  aborted: false,
                  attention,
                  baseline_seq: 0,
                }
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const result = await runCliAsync(["inbox-wait", "--session", "@chief", "--timeout", "0s", "--json"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })

      expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" })
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: "timeout",
        timed_out: true,
        unread_count: 0,
        attention,
      })
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    { signal: "SIGTERM" as const, exitCode: 143, json: true },
    { signal: "SIGINT" as const, exitCode: 130, json: false },
    { signal: "SIGHUP" as const, exitCode: 129, json: true },
  ])(
    "prints one line naming the signal and elapsed wait when inbox-wait is ended by $signal (json=$json) (#44058)",
    async ({ signal, exitCode, json }) => {
      const dir = mkdtempSync(join(tmpdir(), "tribe-wire-inbox-wait-signal-"))
      const socketPath = join(dir, "tribe.sock")
      const sockets = new Set<Socket>()
      let resolveWaiting!: () => void
      const waiting = new Promise<void>((resolveWait) => {
        resolveWaiting = resolveWait
      })
      const server = createServer((socket) => {
        sockets.add(socket)
        socket.on("close", () => sockets.delete(socket))
        let buffer = ""
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8")
          let newline = buffer.indexOf("\n")
          while (newline >= 0) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            newline = buffer.indexOf("\n")
            if (!line.trim()) continue
            const request = JSON.parse(line) as { id: number; method: string }
            if (request.method === "cli_protocol") {
              socket.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocol_version: TRIBE_PROTOCOL_VERSION } })}\n`,
              )
              continue
            }
            if (request.method === "cli_inbox_wait") {
              resolveWaiting()
              // Hold the wait open until the test delivers the signal.
            }
          }
        })
      })

      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          server.once("error", rejectListen)
          server.listen(socketPath, () => {
            server.off("error", rejectListen)
            resolveListen()
          })
        })

        const args = ["inbox-wait", "--session", "@chief", "--timeout", "30s", ...(json ? ["--json"] : [])]
        const child = spawn(BUN_BIN, [CLI, ...args], {
          env: {
            ...process.env,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(dir, "bun-transpiler-cache"),
            TRIBE_SOCKET: socketPath,
            TRIBE_NO_AUTOSTART: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")))
        child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")))

        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
          child.once("exit", (code, sig) => resolveExit({ code, signal: sig }))
        })

        const ready = await Promise.race([
          waiting.then(() => "waiting" as const),
          exited.then((outcome) => ({ kind: "exited" as const, outcome })),
        ])
        if (ready !== "waiting") {
          throw new Error(
            `inbox-wait exited before entering wait: code=${ready.outcome.code} signal=${ready.outcome.signal} stderr=${stderr}`,
          )
        }

        await new Promise((r) => setTimeout(r, 120))
        child.kill(signal)
        const outcome = await exited

        expect(outcome.signal).toBe(signal)
        expect(outcome.code).toBeNull()
        expect(stdout).toBe("")
        const lines = stripAnsi(stderr)
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
        expect(lines, `stderr was: ${JSON.stringify(stderr)}`).toHaveLength(1)
        expect(lines[0]).toContain(signal)
        expect(lines[0]).toContain(`exit ${exitCode}`)
        expect(lines[0]).toMatch(/after \d+\.\ds \(\d+ms\)/)
        const msMatch = lines[0]?.match(/\((\d+)ms\)/)
        expect(Number(msMatch?.[1])).toBeGreaterThanOrEqual(50)
      } finally {
        for (const s of sockets) s.destroy()
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
        safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
      }
    },
    15_000,
  )

  it("stop refuses without --force outside the hab supervisor context — before touching any socket", async () => {
    // TRIBE_SOCKET points at a guaranteed-absent path anyway: this test must
    // never be able to reach a real daemon even if the guard regressed.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_SOCKET: "/tmp/tribe-stop-guard-absent.sock",
    }
    delete env.HAB_SERVICE_NAME
    const result = await runCliAsync(["stop"], env)
    expect(result.code).toBe(2)
    expect(result.stderr).toMatch(/refusing to stop the shared coordination daemon/)
    expect(result.stderr).toMatch(/--force/)
    // The local guard fired before any connection attempt.
    expect(result.stderr).not.toMatch(/No daemon running/)
  })

  it("stop passes the guard without --force when HAB_SERVICE_NAME marks the hab supervisor context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-stop-hab-"))
    try {
      const env = {
        ...process.env,
        TRIBE_NO_AUTOSTART: "1",
        TRIBE_SOCKET: join(dir, "absent.sock"),
        HAB_SERVICE_NAME: "wire",
      }
      const startedAt = Date.now()
      const result = await runCliAsync(["stop"], env)
      // Guard passed; the failure is the absent daemon, not a refusal.
      expect(result.stderr).not.toMatch(/refusing to stop/)
      expect(result.stderr).toMatch(/No daemon running/)
      expect(result.code).toBe(1)
      // 28683 (@cto): stop's answer on an absent socket is a PRESENCE decision ("nothing to stop", exit 1), not a
      // call to bridge across a restart, so cmdStop takes connectRetryWindowMs 0 — the cmdHealth PROBE
      // classification for a different reason. Left on the default 28674 window this verb would retry the absent
      // socket for ~6 s first, so this assertion goes red (>2.5 s, and red against vitest's 5 s default) if that
      // opt-out is ever dropped.
      expect(
        Date.now() - startedAt,
        "an absent socket is answered now, never after the restart-retry window",
      ).toBeLessThan(2_500)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("stop --force cleanly stops a real daemon: RPC acknowledged, then daemon exit 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-stop-e2e-"))
    const socketPath = join(dir, "tribe.sock")
    const dbPath = join(dir, "tribe.db")
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TRIBE_SOCKET: socketPath,
      TRIBE_DB: dbPath,
      TRIBE_NO_AUTOSTART: "1",
      TRIBE_SUMMARIZER_MODEL: "off",
      TRIBE_NO_PLUGINS: "1",
    }
    delete env.HAB_SERVICE_NAME // prove --force alone authorizes
    const daemon = spawn(
      BUN_BIN,
      [DAEMON, "--socket", socketPath, "--db", dbPath, "--idle-quit-after", "never", "--no-lore"],
      {
        env,
        stdio: "ignore",
      },
    )
    const daemonExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) =>
      daemon.once("close", (code, signal) => resolveExit({ code, signal })),
    )
    let stopped = false
    try {
      await waitForSocket(socketPath)
      const result = await runCliAsync(["stop", "--force", "--reason", "cli e2e"], env, { timeoutMs: 10_000 })
      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout).toContain("Stopping tribe daemon")
      expect(result.stdout).toContain("cli e2e")
      const exit = await Promise.race([
        daemonExit,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("daemon did not exit within 10s of tribe stop")), 10_000),
        ),
      ])
      stopped = true
      // The whole point: a CLEAN exit — code 0, no signal, no kill involved.
      expect(exit).toEqual({ code: 0, signal: null })
    } finally {
      if (!stopped) daemon.kill("SIGTERM")
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("bare `help` prints help and exits 0", () => {
    const { stdout, code } = runCli(["help"])
    expect(code).toBe(0)
    expect(stdout).toMatch(/Commands:/)
  })

  it("no args prints help and exits with Commander's usage code", () => {
    // Commander exits 1 on missing-required-command (vs 0 on explicit --help),
    // and routes the help text to STDERR (not stdout) in this code path.
    const { stderr, code } = runCli([])
    expect(code).toBe(1)
    expect(stderr).toMatch(/Usage:/)
  })

  it("unknown subcommand surfaces an error and exits non-zero", () => {
    const { stderr, code } = runCli(["bogus-not-a-real-subcommand"])
    expect(code).not.toBe(0)
    // Commander's exact phrasing: "error: unknown command 'X'"
    expect(stderr).toMatch(/unknown command 'bogus-not-a-real-subcommand'/)
  })

  it("mcp subcommand is argv-forwarded (NOT dispatched as unknown command)", () => {
    // mcp tries to connect to a daemon. With TRIBE_NO_AUTOSTART=1 and no
    // running daemon, it will fail to connect — but the failure must NOT be
    // Commander's "unknown command 'mcp'" path. We give it a short timeout
    // to avoid hanging on the stdio MCP loop.
    const res = runCli(["mcp", "--name", "@test/cli-smoke", "--socket", "/tmp/tribe-non-existent-socket.sock"], {
      timeoutMs: 2000,
    })
    expect(res.stderr).not.toMatch(/unknown command 'mcp'/)
  })

  it("mcp subcommand keeps stdout JSON-only and captures startup diagnostics in DEBUG_LOG", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "tribe-wire-mcp-stdout-"))
    const debugLog = resolve(dir, "debug.log")
    try {
      const res = spawnSync(BUN_BIN, [CLI, "mcp", "--name", "@test/cli-log", "--socket", "/tmp/no-tribe.sock"], {
        encoding: "utf8",
        timeout: 1000,
        env: {
          ...process.env,
          DEBUG_LOG: debugLog,
          LOG_FORMAT: "json",
          LOG_LEVEL: "info",
          TRIBE_NO_AUTOSTART: "1",
        },
      })

      expect(stripAnsi(res.stdout ?? "")).not.toMatch(/tribe:stdio-adapter|Connecting to daemon|INFO/)
      const log = readFileSync(debugLog, "utf8")
      expect(log).toContain('"name":"tribe:stdio-adapter"')
      expect(log).toContain("Connecting to daemon at /tmp/no-tribe.sock")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("mcp subcommand can stream loggily diagnostics to stderr via DEBUG_LOG=/dev/stderr", () => {
    const res = spawnSync(BUN_BIN, [CLI, "mcp", "--name", "@test/cli-stderr", "--socket", "/tmp/no-tribe.sock"], {
      encoding: "utf8",
      timeout: 1000,
      env: {
        ...process.env,
        DEBUG_LOG: "/dev/stderr",
        LOG_FILE: "/dev/stderr",
        LOG_FORMAT: "json",
        LOG_LEVEL: "info",
        TRIBE_NO_AUTOSTART: "1",
      },
    })

    expect(stripAnsi(res.stdout ?? "")).not.toMatch(/tribe:stdio-adapter|Connecting to daemon|INFO/)
    expect(res.stderr ?? "").toContain('"name":"tribe:stdio-adapter"')
    expect(res.stderr ?? "").toContain("Connecting to daemon at /tmp/no-tribe.sock")
  })

  it("pending --help documents its exit-code contract (27235)", () => {
    const { stdout, code } = runCli(["pending", "--help"])
    expect(code).toBe(0)
    expect(stdout).toMatch(/Exit codes:/)
    expect(stdout).toMatch(/0\s+a typed snapshot was produced/)
    expect(stdout).toMatch(/2\s+the daemon refused or returned an unusable snapshot/)
    expect(stdout).toMatch(/1\s+the JSON payload could not be written/)
  })

  it("status names every plugin and its state: active, inactive with reason, or down (#43728)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-wire-status-plugins-"))
    const socketPath = join(dir, "tribe.sock")
    const holder = {
      id: "holder-session",
      name: "@chief",
      role: "member",
      domains: ["coordination"],
      pid: 4242,
      claudeSessionId: null,
      connectedAt: Date.now(),
      uptimeMs: 1_000,
      idleMs: 0,
      cwd: "/repo",
      source: "daemon",
      protocol_versions: [TRIBE_PROTOCOL_VERSION],
      version_state: "current",
    }
    const server = createServer((socket) => {
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          const request = JSON.parse(line) as { id: number; method: string }
          const result =
            request.method === "cli_status"
              ? {
                  sessions: [holder],
                  daemon: {
                    pid: 99,
                    uptime: 10,
                    clients: 1,
                    dbPath: join(dir, "tribe.db"),
                    socketPath,
                    plugins: [
                      { name: "github", active: true },
                      { name: "accountly", active: false, reason: "~/.config/ag/accounts.json is missing" },
                      { name: "broken", active: false, error: "boom\nstack line" },
                    ],
                  },
                }
              : { error: `unexpected method ${request.method}` }
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`)
        }
      })
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      const { stdout, code } = await runCliAsync(["status"], {
        ...process.env,
        TRIBE_SOCKET: socketPath,
        TRIBE_NO_AUTOSTART: "1",
      })
      expect(code, stdout).toBe(0)
      expect(stdout).toContain("github: active")
      expect(stdout).toContain("accountly: inactive — ~/.config/ag/accounts.json is missing")
      expect(stdout).toContain("broken: DOWN — boom")
      expect(stdout).not.toContain("stack line")
      expect(stdout).toContain("NOT being observed")
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
