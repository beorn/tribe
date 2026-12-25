/**
 * 19442 undead reframe — REAL stdio-adapter journey against the REAL daemon.
 *
 * The prior unit tests stopped at the daemon selector or at a faked drain and
 * asserted the wrong invariant (forward 100 arbitrary recent rows). This
 * journey crosses the actual channel boundary: a real tribe-daemon process on
 * a tmp socket with a real SQLite journal seeded with the transcript fixture
 * (49 join broadcasts + 48 health broadcasts + direct attention rows), and a
 * real stdio adapter speaking MCP over stdio.
 *
 * Claiming the loaded name must surface exactly the actionable and response
 * attention rows as channel notifications — zero ambient replay — and a
 * second fresh adapter claiming the same name must surface NOTHING (the
 * durable mailbox remembers the acknowledgement).
 *
 * 21049 launch identity contract:
 * - The provider launcher mints a UUID-strength launch id once and overwrites
 *   any inherited value at every provider-launch boundary. Adapters only
 *   forward that identity; they never mint or coalesce an empty/absent id.
 * - An absent launch id preserves legacy per-transport registration. A stale
 *   inherited id from a dead provider parent must not adopt that dead member,
 *   even when an unsanitized caller also inherits the explicit TRIBE_NAME.
 * - One live launch owns one persisted member id across transport replacement
 *   and daemon restart. Deliberate whole-launch takeover mints a new member id.
 * - Cross-launch refusal remains the existing typed registration/name-claim
 *   exit-2 path. This journey adds no standalone gate surface.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { safeRemoveSync } from "removely"
import { createStatements, openDatabase } from "../../daemon/src/lib/database.ts"
import { createTribeContext } from "../../daemon/src/lib/context.ts"
import { sendMessage } from "../../daemon/src/lib/messaging.ts"
import { connectToDaemon, type DaemonClient } from "../src/client.ts"
import { connectTribeLaunch } from "../src/launch-registration.ts"
import { mcpJsonContent } from "../src/cli/mcp-json-content.ts"
import { TRIBE_PROTOCOL_VERSION } from "../src/lib/socket.ts"
import { tribeAmbientEnvironmentNames } from "../src/daemon-environment.ts"
import { launchToken, writeClaimsVerifier } from "./launch-token.ts"
import { launchSender, registerLaunchSender, releaseLaunchSender, tribeDaemonCalls } from "../src/service-send.ts"
import { activityLogDir } from "../src/activity-log-contract.ts"
import { daemonStderrLogFilename } from "../src/lib/daemon-stderr-log.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const ADAPTER = resolve(HERE, "../src/stdio-adapter.ts")
const PLUGIN_SERVER = resolve(HERE, "../../../plugins/claude/server.ts")
const CLI = resolve(HERE, "../src/cli.ts")
const DAEMON = resolve(HERE, "../../daemon/src/daemon.ts")
const BUN_BIN = process.versions.bun ? process.execPath : "bun"
const TEST_ROOT = realpathSync(tmpdir())
const PROVIDER_PARENT_WRAPPER = `
const command = JSON.parse(process.env.TRIBE_TEST_CHILD_COMMAND)
const child = Bun.spawn(command, { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: process.env })
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal))
process.exit(await child.exited)
`
const CLI_PARENT_WRAPPER = `
const { spawn } = await import("node:child_process")
const command = JSON.parse(process.env.TRIBE_TEST_CHILD_COMMAND)
const child = spawn(command[0], command.slice(1), { env: process.env })
child.stdout.pipe(process.stdout)
child.stderr.pipe(process.stderr)
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal))
process.exitCode = await new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)))
`

const NAME = "@agent/3"

// Hermetic spawn environment. The daemon classifies a session as an "LLM
// sender" (summary required on `send`) whenever CLAUDE_SESSION_ID /
// CLAUDE_SESSION_NAME / BD_ACTOR resolve to a value (see config.ts
// resolveClaudeSessionId/Name + handlers.ts llmSender gate). Plain GitHub CI
// leaves those unset, so this journey is written for the non-LLM sender path.
// When the suite runs under an agent harness (Claude Code, a tribe seat) those
// vars are present in the parent env and would silently leak into every
// spawned daemon/adapter/CLI via `{ ...process.env }`, flipping the summaryless
// `send` calls below into a "summary required" error and diverging from the
// config that ships. Strip them once so every child sees the same
// classification everywhere the suite runs -- through tribe's one statement of
// the ambient names it reads (24644), never a hand-rolled copy of it.
const BASE_ENV: NodeJS.ProcessEnv = (() => {
  const env = { ...process.env }
  for (const name of tribeAmbientEnvironmentNames()) delete env[name]
  return env
})()

function settlementFacts(dbPath: string): Array<Record<string, unknown>> {
  const db = openDatabase(dbPath)
  try {
    return (
      db
        .prepare("SELECT content FROM messages WHERE kind = 'event' AND type = 'event.ball.settled' ORDER BY ts, id")
        .all() as Array<{ content: string }>
    ).map((row) => JSON.parse(row.content) as Record<string, unknown>)
  } finally {
    db.close()
  }
}

function readLifecycleRows(dbPath: string): Array<{ type: string; sender: string; content: string }> {
  const db = openDatabase(dbPath)
  try {
    return db
      .prepare(
        "SELECT type, sender, content FROM messages WHERE type IN ('session', 'event.session.joined', 'event.session.left') ORDER BY rowid ASC",
      )
      .all() as Array<{ type: string; sender: string; content: string }>
  } finally {
    db.close()
  }
}

function seedAttentionFixture(dbPath: string): void {
  const db = openDatabase(dbPath)
  const stmts = createStatements(db)
  const base = Date.now() - 30 * 60_000
  const insert = (spec: {
    id: string
    type: string
    sender: string
    recipient: string
    kind: string
    content: string
    ts: number
    /** The sender's authority stamped at insert (25074 3d-1a); unset is a row from before v37. */
    authority?: "verified" | "bearer" | "claimed"
  }) => {
    stmts.insertMessage.run({
      $id: spec.id,
      $type: spec.type,
      $sender: spec.sender,
      $recipient: spec.recipient,
      $kind: spec.kind,
      $content: spec.content,
      $bead_id: null,
      $ref: null,
      $ts: spec.ts,
      $delivery: "push",
      $topic: null,
      $room_id: null,
      $request: null,
      $reply: null,
      $summary: null,
      $sender_authority: spec.authority ?? null,
    })
  }
  for (let i = 0; i < 49; i++) {
    insert({
      id: `join-${i}`,
      type: "notify",
      sender: "daemon",
      recipient: "*",
      kind: "broadcast",
      content: `unknown-${i} joined (member) pid=${1000 + i}`,
      ts: base + i,
    })
  }
  for (let i = 0; i < 48; i++) {
    insert({
      id: `health-${i}`,
      type: "health:daemon:warn",
      sender: "daemon",
      recipient: "*",
      kind: "broadcast",
      content: "[log-redacted]",
      ts: base + 49 + i,
    })
  }
  insert({
    id: "the-assignment",
    type: "request",
    sender: "@chief",
    recipient: NAME,
    kind: "direct",
    content: "please pick up the wrapper-r4 assembly",
    ts: base + 49 + 48,
    authority: "verified",
  })
  insert({
    id: "the-response",
    type: "response",
    sender: "@chief",
    recipient: NAME,
    kind: "direct",
    content: "use the durable attention seam",
    ts: base + 49 + 49,
    authority: "claimed",
  })
  db.close()
}

async function waitForCondition(
  predicate: () => boolean,
  message: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  // Generous CI-safe default: these journeys drive real bun subprocesses (a
  // daemon + several stdio adapters) over unix sockets, whose cold-start,
  // reconnect backoff, and re-exec cycles routinely exceed a few seconds on a
  // loaded runner. The predicate returns the instant it is satisfied, so a high
  // ceiling never slows the happy path — it only prevents a premature false
  // "timed out" under load (the CI flake this file was hitting).
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000)
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolveTick) => setTimeout(resolveTick, opts.intervalMs ?? 25))
  }
  throw new Error(`timed out waiting for ${message}`)
}

function collectStdoutJson(child: ChildProcessWithoutNullStreams): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = []
  let carry = ""
  child.stdout.on("data", (chunk: Buffer | string) => {
    const parts = (carry + chunk.toString()).split(/\r?\n/u)
    carry = parts.pop() ?? ""
    for (const raw of parts) {
      if (raw.length === 0) continue
      try {
        lines.push(JSON.parse(raw) as Record<string, unknown>)
      } catch {
        /* ignore non-json noise */
      }
    }
  })
  return lines
}

function writeJson(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
  child.stdin.write(`${JSON.stringify(payload)}\n`)
}

function initializePayload(id: number): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "tribe-wire-journey-test", version: "0" },
    },
  }
}

function callToolPayload(id: number, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
}

function channelNotifications(lines: Record<string, unknown>[]): Record<string, unknown>[] {
  // Startup ACK confirmations are control messages, not recovered mailbox rows.
  // Keep every other channel frame: ambient replay must still fail the journeys.
  return lines.filter(
    (line) =>
      line.method === "notifications/claude/channel" &&
      (line.params as { meta?: { from?: string } } | undefined)?.meta?.from !== "tribe-startup",
  )
}

function toolResult(lines: Record<string, unknown>[], id: number): unknown {
  const response = lines.find((line) => line.id === id)
  const result = response?.result as { content?: Array<{ text?: string }> } | undefined
  const text = result?.content?.[0]?.text
  if (typeof text !== "string") return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(text)
  }
}

function sessionDeliveryOffsets(
  dbPath: string,
  name: string,
): { last_delivered_seq: number; last_inbox_pull_seq: number } {
  const db = openDatabase(dbPath)
  try {
    const row = db.prepare("SELECT last_delivered_seq, last_inbox_pull_seq FROM sessions WHERE name = ?").get(name) as {
      last_delivered_seq: number
      last_inbox_pull_seq: number
    } | null
    if (!row) throw new Error(`session ${name} not found in ${dbPath}`)
    return row
  } finally {
    db.close()
  }
}

/** 21757 — the recipient's durable mailbox cursor and its attention-read
 *  receipt, straight from SQLite; null when no read or ack ever happened. */
function mailboxCursor(
  dbPath: string,
  name: string,
): { last_actionable_seq: number; last_attention_read_at: number | null } | null {
  const db = openDatabase(dbPath)
  try {
    return db
      .prepare("SELECT last_actionable_seq, last_attention_read_at FROM mailbox_cursors WHERE recipient = ?")
      .get(name) as { last_actionable_seq: number; last_attention_read_at: number | null } | null
  } finally {
    db.close()
  }
}

describe("19442 actionable-recovery journey (real daemon + real adapter)", () => {
  let tmpDir: string
  let daemonProc: ChildProcessWithoutNullStreams | undefined
  const adapters: ChildProcessWithoutNullStreams[] = []
  const detachedDaemonPids: number[] = []

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-recovery-journey-"))
  })

  function isEsrch(error: unknown): boolean {
    return Boolean(
      error && typeof error === "object" && "code" in error && (error as { code: unknown }).code === "ESRCH",
    )
  }

  /** Adapter `stop()`: SIGTERM → wait close → SIGKILL → wait. ChildProcess only. */
  async function stopChild(child: ChildProcessWithoutNullStreams, label: string): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill("SIGTERM")
    try {
      await waitForCondition(
        () => child.exitCode !== null || child.signalCode !== null,
        `${label} close after SIGTERM`,
        { timeoutMs: 1000 },
      )
    } catch {
      child.kill("SIGKILL")
      await waitForCondition(
        () => child.exitCode !== null || child.signalCode !== null,
        `${label} close after SIGKILL`,
        { timeoutMs: 1000 },
      )
    }
  }

  /** Detached pids have no handle. Only ESRCH means absent; EPERM and others fail loud. */
  async function stopDetachedPid(pid: number, label: string): Promise<void> {
    const gone = (): boolean => {
      try {
        process.kill(pid, 0)
        return false
      } catch (error) {
        if (isEsrch(error)) return true
        throw error
      }
    }
    if (gone()) return
    try {
      process.kill(pid, "SIGTERM")
    } catch (error) {
      if (isEsrch(error)) return
      throw error
    }
    try {
      await waitForCondition(gone, `${label} gone after SIGTERM`, { timeoutMs: 1000 })
    } catch {
      try {
        process.kill(pid, "SIGKILL")
      } catch (error) {
        if (isEsrch(error)) return
        throw error
      }
      await waitForCondition(gone, `${label} gone after SIGKILL`, { timeoutMs: 1000 })
    }
  }

  afterEach(async () => {
    // 24234 / CI287: writers (successor-reply.log, activity.jsonl) outlive SIGTERM.
    for (const [index, adapter] of adapters.entries()) await stopChild(adapter, `adapter[${index}]`)
    adapters.length = 0
    if (daemonProc !== undefined) await stopChild(daemonProc, "daemon")
    daemonProc = undefined
    for (const pid of detachedDaemonPids) await stopDetachedPid(pid, `detached:${pid}`)
    detachedDaemonPids.length = 0
    safeRemoveSync(tmpDir, { within: TEST_ROOT, allowMissing: true })
  })

  async function connectToDaemonPid(
    socketPath: string,
    predicate: (pid: number) => boolean = () => true,
  ): Promise<{ client: DaemonClient; pid: number }> {
    let lastError: unknown
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      let client: DaemonClient | undefined
      try {
        client = await connectToDaemon(socketPath, { callTimeoutMs: 1_000 })
        const status = (await client.call("cli_daemon")) as { pid: number }
        if (predicate(status.pid)) return { client, pid: status.pid }
        client.close()
      } catch (error) {
        lastError = error
        client?.close()
      }
      await new Promise((resolveTick) => setTimeout(resolveTick, 50))
    }
    throw new Error(`timed out connecting to expected daemon pid: ${String(lastError)}`)
  }

  const daemonStderr = new WeakMap<ChildProcessWithoutNullStreams, string[]>()

  function spawnDaemon(
    socketPath: string,
    dbPath: string,
    opts: { operatorCapabilityFd?: number; identityVerifier?: string; env?: NodeJS.ProcessEnv } = {},
  ): ChildProcessWithoutNullStreams {
    const verifierArgs = opts.identityVerifier === undefined ? [] : ["--identity-verifier", opts.identityVerifier]
    const daemonArgs = [DAEMON, "--socket", socketPath, "--db", dbPath, "--foreground", "--no-lore", ...verifierArgs]
    const proc = spawn(BUN_BIN, daemonArgs, {
      cwd: tmpDir,
      env: {
        ...BASE_ENV,
        TRIBE_NO_PLUGINS: "1",
        ...(opts.operatorCapabilityFd === undefined ? {} : { TRIBE_OPERATOR_CAPABILITY_FD: "3" }),
        TRIBE_ACTIVITY_LOG: join(tmpDir, "activity.jsonl"),
        TRIBE_DAEMON_STDERR_LOG: join(tmpDir, "daemon-stderr.log"),
        DEBUG: "tribe:*",
        DEBUG_LOG: join(tmpDir, "daemon.log"),
        LOG_FILE: join(tmpDir, "daemon.log"),
        ...opts.env,
      },
      stdio:
        opts.operatorCapabilityFd === undefined
          ? ["pipe", "pipe", "pipe"]
          : ["pipe", "pipe", "pipe", opts.operatorCapabilityFd],
    }) as ChildProcessWithoutNullStreams
    // Boot failures were invisible: stderr is piped but was never read, and
    // DEBUG_LOG only exists once the logger is up — a daemon that dies while
    // bun is still loading its module graph leaves NO evidence anywhere.
    // Collect stderr so waitForDaemonSocket can tell "crashed at boot" from
    // "still booting" instead of reporting an evidence-free timeout.
    const stderrChunks: string[] = []
    proc.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(chunk.toString())
    })
    daemonStderr.set(proc, stderrChunks)
    return proc
  }

  /**
   * 25074 3d-3: a managed seat reads its own mailbox (so a tracked request reaches it, and a one-shot CLI resolves it)
   * only by a verified token, so a journey about managed seats boots its daemon with this claims verifier. A verdict
   * without gen keys each session by the launch id its adapter sent, so the journeys' launch ids read as before.
   */
  function launchVerifier(): string {
    const verifierPath = join(tmpDir, "launch-verifier.ts")
    writeClaimsVerifier(verifierPath, { gen: false })
    return verifierPath
  }

  /**
   * CI flake, fourth rotating member (run 31771243082 attempt 1): the
   * parked-name journey died at `timed out waiting for daemon socket` — the
   * bare `existsSync(socketPath)` wait raced the daemon's cold start, before
   * any adapter existed, so this is NOT the transport_pids convergence class
   * the other members shared. The socket file only appears after bun loads
   * the daemon's whole module graph and the config→database→recall pipeline
   * initializes; under full-suite contention on a 4-vCPU runner that cold
   * start can outlive the shared 30s waitForCondition budget (every
   * neighboring test in the same run booted in 1-3s — this is tail latency,
   * not steady state). A daemon that crashed at boot produces byte-identical
   * evidence (no socket, ever), so the treatment is budget + instruments in
   * one: a wider boot-only ceiling (the poll returns the instant the socket
   * exists, so it is free when healthy), fail-fast the moment the daemon
   * process exits instead of burning the remaining budget, and an error
   * carrying exit code + stderr + DEBUG_LOG tail so slow-boot vs crashed-boot
   * is classifiable from the failure itself next time.
   */
  async function waitForDaemonSocket(
    proc: ChildProcessWithoutNullStreams,
    socketPath: string,
    label = "daemon socket",
  ): Promise<void> {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline && proc.exitCode === null) {
      if (existsSync(socketPath)) return
      await new Promise((resolveTick) => setTimeout(resolveTick, 25))
    }
    if (existsSync(socketPath)) return
    const logPath = join(tmpDir, "daemon.log")
    const logTail = existsSync(logPath)
      ? readFileSync(logPath, "utf8").split("\n").slice(-30).join("\n")
      : "(no daemon log)"
    const stderrTail = (daemonStderr.get(proc)?.join("") ?? "").slice(-4_000) || "(empty)"
    throw new Error(
      `${proc.exitCode === null ? `timed out waiting for ${label}` : `daemon exited before creating ${label}`}; ` +
        `exit=${String(proc.exitCode)}\n--- daemon stderr ---\n${stderrTail}\n--- daemon log tail ---\n${logTail}`,
    )
  }

  async function spawnAdapterAndJoin(socketPath: string, logName: string, opts: { delivery?: "push" | "pull" } = {}) {
    const child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath], {
      cwd: tmpDir,
      env: {
        ...BASE_ENV,
        TRIBE_LAUNCH_ID: "",
        TRIBE_NAME: "",
        TRIBE_SESSION_NAME: "",
        // 21757: a pull adapter still receives the daemon's wakeup and still
        // runs the full drain, but sendChannel no-ops — the dark pane.
        TRIBE_DELIVERY: opts.delivery ?? "push",
        TRIBE_NO_AUTOSTART: "1",
        DEBUG_LOG: join(tmpDir, logName),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    adapters.push(child)
    const stdout = collectStdoutJson(child)
    let stderr = ""
    let closed = false
    let spawnError: Error | undefined
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr = (stderr + String(chunk)).slice(-4000)
    })
    child.once("close", () => {
      closed = true
    })
    child.once("error", (error) => {
      spawnError = error
    })
    const failure = (error: unknown): Error => {
      const logs = [join(tmpDir, logName), join(tmpDir, "daemon.log")].map(
        (path) =>
          `${path}:\n${existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(-30).join("\n") : "(no log)"}`,
      )
      return new Error(
        `${error instanceof Error ? error.message : String(error)}; adapter=${logName} pid=${child.pid} ` +
          `exit=${child.exitCode} signal=${child.signalCode}\n` +
          `responses=${JSON.stringify(stdout.filter((line) => line.id === 1 || line.id === 2))}\n` +
          `stderr=${stderr || "(empty)"}\n${logs.join("\n")}`,
      )
    }
    const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
      try {
        await waitForCondition(() => {
          if (spawnError) throw spawnError
          if (child.exitCode !== null || child.signalCode !== null) throw new Error(`adapter exited before ${label}`)
          return predicate()
        }, label)
      } catch (error) {
        throw failure(error)
      }
    }
    const stop = async (): Promise<void> => {
      if (closed) return
      child.kill("SIGTERM")
      try {
        await waitForCondition(() => closed, `${logName} close after SIGTERM`, { timeoutMs: 1000 })
      } catch {
        child.kill("SIGKILL")
        try {
          await waitForCondition(() => closed, `${logName} close after SIGKILL`, { timeoutMs: 1000 })
        } catch (error) {
          throw failure(error)
        }
      }
    }
    try {
      writeJson(child, initializePayload(1))
      await waitFor(() => stdout.some((line) => line.id === 1), "adapter initialize response")
      const initialized = stdout.find((line) => line.id === 1)
      expect(initialized).not.toHaveProperty("error")
      expect(initialized?.result).toMatchObject({ protocolVersion: expect.any(String) })
      writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      // Claim the loaded name explicitly; an error response is not a claim.
      writeJson(child, callToolPayload(2, "join", { name: NAME }))
      await waitFor(() => stdout.some((line) => line.id === 2), "join response")
      const joined = stdout.find((line) => line.id === 2)
      expect(joined).not.toHaveProperty("error")
      expect(joined?.result).not.toHaveProperty("isError", true)
      expect(toolResult(stdout, 2)).toMatchObject({ name: NAME })
    } catch (error) {
      const diagnostic = failure(error)
      await stop()
      throw diagnostic
    }
    return { child, stdout, waitFor, stop }
  }

  async function spawnLaunchAdapter(
    socketPath: string,
    logName: string,
    launchId: string | undefined,
    opts: {
      name?: string
      takeover?: boolean
      distinctProviderParent?: boolean
      throughPluginSupervisor?: boolean
      delivery?: "push" | "pull"
      filterMode?: "focus" | "normal" | "ambient"
      idToken?: string
    } = {},
  ): Promise<{ child: ChildProcessWithoutNullStreams; stdout: Record<string, unknown>[]; logPath: string }> {
    const logPath = join(tmpDir, logName)
    const name = opts.name ?? NAME
    const adapterCommand = [
      BUN_BIN,
      opts.throughPluginSupervisor ? PLUGIN_SERVER : ADAPTER,
      "--socket",
      socketPath,
      "--name",
      name,
    ]
    const child = spawn(
      BUN_BIN,
      opts.distinctProviderParent ? ["-e", PROVIDER_PARENT_WRAPPER] : adapterCommand.slice(1),
      {
        cwd: tmpDir,
        env: {
          ...BASE_ENV,
          TRIBE_LAUNCH_ID: launchId ?? "",
          TRIBE_NAME: "",
          TRIBE_SESSION_NAME: "",
          TRIBE_DELIVERY: opts.delivery ?? "pull",
          ...(opts.filterMode === undefined ? {} : { TRIBE_FILTER_MODE: opts.filterMode }),
          TRIBE_PULL_TRANSPORT: "mcp",
          TRIBE_NO_AUTOSTART: "1",
          TRIBE_REQUIRE_JOIN: "0",
          TRIBE_TAKEOVER: opts.takeover === false ? "0" : "1",
          TRIBE_PLUGIN_ADAPTER_CHILD: "",
          // A managed plugin wrapper preserves its explicit provider parent;
          // direct adapters ignore stale provenance without the child marker.
          // The test plays the provider, so the harness it declares is its own
          // parent: a harness starts the provider, which starts the wrapper (29567).
          TRIBE_PLUGIN_PROVIDER_PARENT_PID: opts.throughPluginSupervisor ? String(process.ppid) : "1",
          // Explicit, never the runner's own. A launch carries its own token, as hab gives every launch one: since 3d-2
          // an adapter reads its launch from the token's sid alone. An empty token is a launch without one (25074 3b).
          HAB_ID_TOKEN: opts.idToken ?? (launchId ? launchToken(launchId, name) : ""),
          ...(opts.distinctProviderParent
            ? {
                // Hostile/unsanitized nested launch: both identity inputs are
                // inherited unchanged; only real OS-parent provenance differs.
                TRIBE_NAME: name,
                TRIBE_TEST_CHILD_COMMAND: JSON.stringify(adapterCommand),
              }
            : {}),
          DEBUG: "tribe:*",
          DEBUG_LOG: logPath,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    ) as ChildProcessWithoutNullStreams
    adapters.push(child)
    const stdout = collectStdoutJson(child)
    writeJson(child, initializePayload(1))
    await waitForCondition(() => stdout.some((line) => line.id === 1), `${logName} initialize response`)
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    return { child, stdout, logPath }
  }

  async function callLaunchTool(
    adapter: { child: ChildProcessWithoutNullStreams; stdout: Record<string, unknown>[]; logPath: string },
    id: number,
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    writeJson(adapter.child, callToolPayload(id, name, args))
    try {
      await waitForCondition(() => adapter.stdout.some((line) => line.id === id), `${name} response`)
    } catch (error) {
      const log = existsSync(adapter.logPath) ? readFileSync(adapter.logPath, "utf8") : "(no adapter log)"
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; exit=${String(adapter.child.exitCode)}\n${log}`,
      )
    }
    return toolResult(adapter.stdout, id)
  }

  /** First tool call after a spawn can race the adapter's asynchronous daemon
   * registration on a loaded runner — retry (fresh id each round, so stale
   * response lines can't satisfy the wait) while the required-MCP gate still
   * reports "awaiting daemon registration". Tests that assert the not-ready
   * state itself must keep using callLaunchTool directly. */
  async function callLaunchToolWhenRegistered(
    adapter: { child: ChildProcessWithoutNullStreams; stdout: Record<string, unknown>[]; logPath: string },
    firstId: number,
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const deadline = Date.now() + 30_000
    let id = firstId
    for (;;) {
      try {
        return await callLaunchTool(adapter, id, name, args)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const registrationPending =
          message.includes("awaiting daemon registration") || message.includes("daemon connection closed; reconnecting")
        if (!registrationPending || Date.now() >= deadline) throw error
        id += 1_000
        await Bun.sleep(250)
      }
    }
  }

  /**
   * `callLaunchToolWhenRegistered` only proves the ONE adapter it is called
   * against has its own transport registered — it says nothing about whether
   * the daemon's shared member record has also caught up with every OTHER
   * concurrently (re)connecting transport for the same logical member. A
   * multi-adapter convergence check (transport_pids containing every sibling
   * adapter's pid) that fires right after a concurrent spawn, replace, or
   * daemon-restart step races that catch-up window: the queried adapter can
   * legitimately answer before a sibling's registration has committed.
   * Poll the same call until `ready` accepts the parsed result instead of
   * asserting on the first successful round trip (@km/tribe/ci-deflake-wire-daemon).
   */
  async function callLaunchToolUntil<T>(
    adapter: { child: ChildProcessWithoutNullStreams; stdout: Record<string, unknown>[]; logPath: string },
    firstId: number,
    name: string,
    args: Record<string, unknown>,
    ready: (result: T) => boolean,
    label: string,
  ): Promise<T> {
    const deadline = Date.now() + 30_000
    let id = firstId
    for (;;) {
      const result = (await callLaunchToolWhenRegistered(adapter, id, name, args)) as T
      if (ready(result)) return result
      if (Date.now() >= deadline) throw new Error(`${label}: content never converged within deadline`)
      id += 1_000
      await Bun.sleep(250)
    }
  }

  async function runCli(
    args: string[],
    env: NodeJS.ProcessEnv,
    opts: { operatorCapabilityPath?: string; idToken?: string; throughParent?: boolean } = {},
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const capabilityFd =
      opts.operatorCapabilityPath === undefined ? undefined : openSync(opts.operatorCapabilityPath, "r")
    const command = [BUN_BIN, CLI, ...args]
    const child = spawn(BUN_BIN, opts.throughParent ? ["-e", CLI_PARENT_WRAPPER] : command.slice(1), {
      cwd: tmpDir,
      env: {
        ...env,
        TRIBE_DAEMON_STDERR_LOG: env.TRIBE_DAEMON_STDERR_LOG ?? join(tmpDir, "daemon-stderr.log"),
        ...(opts.throughParent ? { TRIBE_TEST_CHILD_COMMAND: JSON.stringify(command) } : {}),
        ...(capabilityFd === undefined ? {} : { TRIBE_OPERATOR_CAPABILITY_FD: "3" }),
        // The launch's identity token, in place of any the env carries: the one-shot self-read credential (3d-3).
        ...(opts.idToken === undefined ? {} : { HAB_ID_TOKEN: opts.idToken }),
      },
      stdio: capabilityFd === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", capabilityFd],
    })
    if (capabilityFd !== undefined) closeSync(capabilityFd)
    if (!child.stdout || !child.stderr) throw new Error("CLI test child did not expose piped output")
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString()
    })
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    await once(child, "exit")
    return { exitCode: child.exitCode, stdout, stderr }
  }

  // @failure A verifierless daemon strands its managed owner while health reports healthy, then its key blocks recovery.
  // @level l3 @consumer Managed launch owners survive daemon replacement without a seat relaunch (33946).
  it("recovers a launch owner after a verifierless daemon is replaced by a verified daemon", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    const launchId = "sid-reboot-recovery"
    const healthEnv = {
      ...BASE_ENV,
      TRIBE_SOCKET: socketPath,
      TRIBE_LAUNCH_ID: launchId,
      TRIBE_LAUNCH_PARENT_PID: String(process.pid),
      HAB_ID_TOKEN: launchToken(launchId, NAME),
      TRIBE_NO_AUTOSTART: "1",
    }
    daemonProc = spawnDaemon(socketPath, dbPath)
    await waitForDaemonSocket(daemonProc, socketPath)
    const standaloneHealth = await runCli(["health", "--json"], healthEnv)
    expect(JSON.parse(standaloneHealth.stdout)).toMatchObject({ state: "healthy" })
    expect(standaloneHealth.exitCode, standaloneHealth.stderr).toBe(0)
    const owner = await connectTribeLaunch(
      {
        name: NAME,
        principalClass: "agent",
        launchId,
        cwd: tmpDir,
        domains: [],
        takeover: true,
        idToken: launchToken(launchId, NAME),
      },
      {
        connect: connectToDaemon,
        socketPath: () => socketPath,
        sleep: (ms) => new Promise((resolveTick) => setTimeout(resolveTick, ms)),
        processId: () => process.pid,
      },
    )
    try {
      expect(owner.launchId).toBe(`${launchId}::${encodeURIComponent(NAME)}`)
      const firstSession = owner.sessionId
      if (firstSession === undefined) throw new Error("recovery fixture requires the daemon session id")
      const fixtureDb = openDatabase(dbPath)
      let queuedId: string
      try {
        fixtureDb.prepare("UPDATE sessions SET filter_mode = 'focus' WHERE id = ?").run(firstSession)
        const fixtureCtx = createTribeContext({
          db: fixtureDb,
          stmts: createStatements(fixtureDb),
          sessionId: "recovery-fixture",
          sessionRole: "daemon",
          initialName: "daemon",
          domains: [],
          claudeSessionId: null,
          claudeSessionName: null,
          onMessageInserted: undefined,
        })
        const queued = sendMessage(fixtureCtx, NAME, "queued before verified recovery", "request")
        queuedId = queued.id
        fixtureDb
          .prepare(
            "INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at) VALUES (?, ?, ?) ON CONFLICT(recipient) DO UPDATE SET last_actionable_seq = excluded.last_actionable_seq",
          )
          .run(NAME, queued.rowid - 1, Date.now())
      } finally {
        fixtureDb.close()
      }
      const readStored = () => {
        const db = openDatabase(dbPath)
        try {
          return {
            session: db.prepare("SELECT id, delivery, filter_mode FROM sessions WHERE name = ?").get(NAME),
            cursor: db.prepare("SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = ?").get(NAME),
            queued: db.prepare("SELECT id, content, recipient FROM messages WHERE id = ?").get(queuedId),
          }
        } finally {
          db.close()
        }
      }
      const before = readStored()
      expect(before.session).toMatchObject({ id: firstSession, delivery: "pull", filter_mode: "focus" })
      expect(before.queued).toMatchObject({ id: queuedId, content: "queued before verified recovery", recipient: NAME })
      // 33946: a responding socket does not establish that a managed owner can read its mailbox.
      // Reuse this real recovery journey so health is checked against the same failed authority, not a mock field.
      const unavailableInbox = await runCli(["inbox", "--consume", "--json"], healthEnv)
      expect(unavailableInbox.exitCode, unavailableInbox.stderr).not.toBe(0)
      expect(unavailableInbox.stderr).toContain("authority")
      const unavailableHealth = await runCli(["health", "--json"], healthEnv)
      expect.soft(JSON.parse(unavailableHealth.stdout)).toMatchObject({
        schema: "hab-service-health/2",
        service: "wire",
        state: "unhealthy",
      })
      expect.soft(unavailableHealth.exitCode, unavailableHealth.stderr).toBe(2)
      await stopChild(daemonProc, "verifierless daemon")
      await waitForCondition(() => !existsSync(socketPath), "verifierless socket removal")
      const verifierPath = join(tmpDir, "verified-recovery.ts")
      writeClaimsVerifier(verifierPath)
      daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
      await waitForDaemonSocket(daemonProc, socketPath, "verified replacement daemon")
      await owner.ensureRegistered()
      expect(owner.launchId).toBe(`${launchId}@1`)
      expect(owner.isConnected()).toBe(true)
      expect(owner.sessionId).toBe(firstSession)
      expect(readStored()).toEqual(before)
      const promotedDb = openDatabase(dbPath)
      try {
        const event = promotedDb
          .prepare("SELECT content FROM messages WHERE type = 'event.session.identity-promoted'")
          .get() as { content: string }
        expect(JSON.parse(event.content)).toMatchObject({
          session_id: firstSession,
          from_launch_id: `${launchId}::${encodeURIComponent(NAME)}`,
          sid: launchId,
          gen: 1,
        })
      } finally {
        promotedDb.close()
      }
      await owner.attachWatch(() => {})
      expect(owner.sessionId).toBe(firstSession)
      expect(readStored()).toEqual(before)
      const recoveredHealth = await runCli(["health", "--json"], healthEnv)
      expect(JSON.parse(recoveredHealth.stdout)).toMatchObject({
        schema: "hab-service-health/2",
        service: "wire",
        state: "healthy",
      })
      expect(recoveredHealth.exitCode, recoveredHealth.stderr).toBe(0)
    } finally {
      owner.close()
    }
  }, 180_000)

  it("keeps ambient supervisor traffic fetchable without waking and still wakes actionables", async () => {
    const socketPath = join(tmpDir, "notification-diet.sock")
    const dbPath = join(tmpDir, "notification-diet.db")
    const observerName = "@notification-diet"
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)

    const observer = await spawnLaunchAdapter(
      socketPath,
      "notification-diet-observer.log",
      "notification-diet-launch",
      {
        name: observerName,
        delivery: "push",
        filterMode: "focus",
      },
    )
    await callLaunchToolWhenRegistered(observer, 2, "members", {})
    const beforeAmbient = sessionDeliveryOffsets(dbPath, observerName)

    const sender = await connectToDaemon(socketPath)
    try {
      await sender.call("register", {
        name: "@chief",
        idToken: launchToken("notification-sender", "@chief"),
        launchId: "notification-sender",
        launchParentPid: process.pid,
        role: "member",
        domains: ["test"],
        project: tmpDir,
        projectName: "test",
        protocolVersion: TRIBE_PROTOCOL_VERSION,
        pid: process.pid,
        delivery: "pull",
      })

      const ambientCases = [{ type: "notify", content: "notification-only diet row" }]
      for (const ambientCase of ambientCases) {
        const sent = (await sender.call("tribe.send", {
          to: observerName,
          message: ambientCase.content,
          type: ambientCase.type,
          summary: ambientCase.content,
        })) as { structuredContent?: Record<string, unknown> }
        expect(sent.structuredContent).toMatchObject({ sent: true })
      }

      // 28200: a member can no longer forge a topic-shaped type through
      // tribe.send. The daemon's open vocabulary belongs to its PRODUCERS —
      // github-plugin calls api.broadcast → sendMessage(daemonCtx, "*", …) —
      // not to a member's tool call, which the daemon now refuses.
      const forged = (await sender.call("tribe.send", {
        to: observerName,
        message: "forged github row",
        type: "github:push",
        summary: "forged github row",
      })) as { structuredContent?: Record<string, unknown> }
      expect(forged.structuredContent?.error).toBe(
        "tribe.send: invalid type 'github:push' - expected one of: assign, status, query, response, notify, request, verdict",
      )
      expect(
        channelNotifications(observer.stdout).some((line) => JSON.stringify(line).includes("forged github row")),
        "a refused send must not reach the observer",
      ).toBe(false)
      const afterAmbient = sessionDeliveryOffsets(dbPath, observerName)
      expect(afterAmbient).toEqual(beforeAmbient)
      for (const ambientCase of ambientCases) {
        expect(
          channelNotifications(observer.stdout).some((line) => JSON.stringify(line).includes(ambientCase.content)),
        ).toBe(false)
      }

      writeJson(observer.child, callToolPayload(3, "fetch", {}))
      await waitForCondition(() => observer.stdout.some((line) => line.id === 3), "observer fetch response")
      const fetched = toolResult(observer.stdout, 3) as { events?: Array<{ content?: string }> }
      for (const ambientCase of ambientCases) {
        expect(fetched.events?.some((event) => event.content === ambientCase.content)).toBe(true)
      }

      for (const type of ["request", "query", "assign", "verdict"]) {
        const content = `${type} actionable diet row`
        const sent = (await sender.call("tribe.send", {
          to: observerName,
          message: content,
          type,
          summary: content,
        })) as { structuredContent?: Record<string, unknown> }
        expect(sent.structuredContent).toMatchObject({ sent: true })
        await waitForCondition(
          () => channelNotifications(observer.stdout).some((line) => JSON.stringify(line).includes(content)),
          `${type} observer wake`,
        )
      }
      expect(sessionDeliveryOffsets(dbPath, observerName).last_delivered_seq).toBeGreaterThan(
        afterAmbient.last_delivered_seq,
      )
    } finally {
      sender.close()
    }
  }, 90_000)

  it("preserves daemon-owned operator authority through standalone hot reload", async () => {
    const socketPath = join(tmpDir, "operator-lifecycle.sock")
    const dbPath = join(tmpDir, "operator-lifecycle.db")
    const capability = "operator-lifecycle-secret"
    const capabilityPath = join(tmpDir, "operator-capability")
    writeFileSync(capabilityPath, capability, { mode: 0o600 })
    const daemonHome = join(tmpDir, "daemon-home")
    mkdirSync(daemonHome, { recursive: true })
    const capabilityFd = openSync(capabilityPath, "r")
    daemonProc = spawnDaemon(socketPath, dbPath, {
      operatorCapabilityFd: capabilityFd,
      env: { HOME: daemonHome },
    })
    closeSync(capabilityFd)
    await waitForDaemonSocket(daemonProc, socketPath, "operator lifecycle daemon socket")

    const child = spawn(BUN_BIN, [ADAPTER, "--socket", socketPath, "--name", "@agent/operator-test"], {
      cwd: tmpDir,
      env: {
        ...BASE_ENV,
        HOME: daemonHome,
        TRIBE_DB: dbPath,
        TRIBE_DELIVERY: "pull",
        TRIBE_PULL_TRANSPORT: "mcp",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_NO_PLUGINS: "1",
        TRIBE_NO_AUTORELOAD: "1",
        TRIBE_OPERATOR_CAPABILITY: "must-not-cross-the-spawn-boundary",
        TRIBE_OPERATOR_CAPABILITY_FD: "3",
        DEBUG_LOG: join(tmpDir, "operator-adapter.log"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    adapters.push(child)
    const stdout = collectStdoutJson(child)
    writeJson(child, initializePayload(1))
    await waitForCondition(() => stdout.some((line) => line.id === 1), "operator adapter initialize")
    writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    const first = await connectToDaemonPid(socketPath)
    detachedDaemonPids.push(first.pid)
    await expect(
      first.client.call("cli_inbox_drain", {
        session: "@chief",
        limit: 1,
        operator_capability: capability,
      }),
    ).resolves.toMatchObject({ session: "@chief", drained_count: 0 })
    // A capability IS configured here (read from FD 3, "operator-lifecycle-
    // secret" above) and this call supplies a different, wrong value — that
    // is the "rejected" verdict, not "unconfigured". 0c2acf65 ("fix(tribe):
    // distinguish unavailable inbox authority") deliberately split the old
    // single generic message into these two; this assertion just never got
    // updated to the new one (@km/tribe/ci-green-wire-codepin).
    await expect(
      first.client.call("cli_inbox_drain", {
        session: "@chief",
        limit: 1,
        operator_capability: "must-not-cross-the-spawn-boundary",
      }),
    ).rejects.toThrow(/unauthenticated inbox drain: the operator capability was rejected/i)

    await first.client.call("tribe.restart", { reason: "operator capability lifecycle test" })
    first.client.close()
    const successor = await connectToDaemonPid(socketPath, (pid) => pid !== first.pid)
    detachedDaemonPids.push(successor.pid)
    await expect(
      successor.client.call("cli_inbox_drain", {
        session: "@chief",
        limit: 1,
        operator_capability: capability,
      }),
    ).resolves.toMatchObject({ session: "@chief", drained_count: 0 })
    successor.client.close()

    // 25664: the tests' daemons write to their own sink, never the production daemon-stderr log
    // Evaluated under daemonHome so concurrent/prior tests sharing suite HOME do not collide.
    const productionLog = join(activityLogDir({ HOME: daemonHome }), daemonStderrLogFilename(new Date()))
    expect(existsSync(productionLog), `production daemon-stderr log ${productionLog} was created by test`).toBe(false)
    const ownSink = join(tmpDir, "daemon-stderr.log")
    expect(existsSync(ownSink), `test daemon stderr sink ${ownSink} was not created`).toBe(true)
    expect(readFileSync(ownSink, "utf8")).toContain("operator-lifecycle.sock")
  }, 120_000)

  /** @failure A consuming inbox piped to tail hides which verdicts were acknowledged (30096).
   * @level l4 @consumer the actual CLI's human output and its downstream tail process. */
  it("retains consumed verdict identities after tail truncates bodies", async () => {
    const socketPath = join(tmpDir, "tailed-verdict.sock")
    const dbPath = join(tmpDir, "tailed-verdict.db")
    const name = "@test/30096-tail"
    const launchId = "tailed-verdict-launch"
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)
    const reader = await spawnLaunchAdapter(socketPath, "tailed-verdict-reader.log", launchId, { name })
    await callLaunchToolWhenRegistered(reader, 600, "members", {})
    const sender = await connectToDaemon(socketPath)
    try {
      await sender.call("register", {
        name: "@dev/6",
        idToken: launchToken("tailed-verdict-sender", "@dev/6"),
        launchId: "tailed-verdict-sender",
        launchParentPid: process.pid,
        role: "member",
        domains: ["test"],
        project: tmpDir,
        projectName: "test",
        protocolVersion: TRIBE_PROTOCOL_VERSION,
        pid: process.pid,
        delivery: "pull",
      })
      const acknowledgedIds: string[] = []
      for (const message of [
        "GO variant-neutral half\nREVISE placement seam\n" +
          Array.from({ length: 30 }, (_, i) => `review condition ${i}`).join("\n") +
          "\nFinal rule: scoped resources; no new timer or service.",
        "Other work merged.\nMerge identity proved.\nFull acceptance remains open.",
      ]) {
        const sent = (await sender.call("tribe.send", {
          to: name,
          type: "verdict",
          message,
          summary: "review verdict",
        })) as { structuredContent: { sent: boolean; id: string } }
        expect(sent.structuredContent.sent).toBe(true)
        acknowledgedIds.push(sent.structuredContent.id)
      }
      const read = await runCli(
        ["inbox", "--consume"],
        {
          ...BASE_ENV,
          TRIBE_SOCKET: socketPath,
          HAB_ID_TOKEN: launchToken(launchId, name),
          TRIBE_NO_AUTOSTART: "1",
        },
        { throughParent: true },
      )
      expect(read.exitCode, read.stderr).toBe(0)
      const tail = Bun.spawn(["tail", "-12"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
      tail.stdin.write(read.stdout)
      tail.stdin.end()
      const [tailed, tailCode] = await Promise.all([new Response(tail.stdout).text(), tail.exited])
      expect(tailCode).toBe(0)
      expect(read.stdout).toContain("GO variant-neutral half")
      expect(read.stdout).toContain("REVISE placement seam")
      expect(tailed).not.toContain("GO variant-neutral half")
      expect(tailed).not.toContain("REVISE placement seam")
      expect(tailed).toContain("2 actionable unread")
      for (const id of acknowledgedIds) expect(tailed).toContain(`${id} verdict from @dev/6`)
      const after = (await callLaunchTool(reader, 601, "fetch", {})) as { attention: { actionable_unread: unknown[] } }
      expect(after.attention.actionable_unread).toEqual([])
    } finally {
      sender.close()
    }
  }, 120_000)

  it("drains the managed launch mailbox instead of a foreign environment identity when MCP is unavailable", async () => {
    const socketPath = join(tmpDir, "managed-cli-inbox.sock")
    const dbPath = join(tmpDir, "managed-cli-inbox.db")
    const ownLaunchId = "managed-cli-own-launch"
    const spawnTimeName = "@agent/3-spawn"
    // wire-rename-refuse (@cto 6f0a6862): a verified seat may rename only within its pair, so the runtime name is the
    // exempt `/prev` form; the old out-of-pair target stays as the stdio refusal case below.
    const runtimeName = "@agent/3-spawn/prev"
    const foreignName = "@agent/foreign"
    // Each launch's own token, as its adapter presents it: the only self-read credential since 25074 3d-3.
    const ownToken = launchToken(ownLaunchId, spawnTimeName)
    const foreignToken = launchToken("managed-cli-foreign-launch", foreignName)

    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)

    // This test process stands in for one long-lived provider parent. The MCP
    // adapter is its direct child, while the recovery CLI intentionally runs
    // through an extra package/shim parent. Its ppid therefore cannot be the
    // launch key: the daemon must derive the authoritative parent pid from its
    // persisted launch row. A second launch supplies the hostile environment
    // identity to ignore.
    const own = await spawnLaunchAdapter(socketPath, "managed-cli-own.log", ownLaunchId, {
      name: spawnTimeName,
      throughPluginSupervisor: true,
    })
    const foreign = await spawnLaunchAdapter(socketPath, "managed-cli-foreign.log", "managed-cli-foreign-launch", {
      name: foreignName,
    })
    await callLaunchToolWhenRegistered(own, 60, "members", {})
    await callLaunchToolWhenRegistered(foreign, 61, "members", {})
    // stdio refusal coverage: the out-of-pair rename is refused with both names and the allowed pair.
    await expect(callLaunchTool(own, 162, "rename", { new_name: "@agent/3-runtime" })).rejects.toThrow(
      'tribe.rename refused: requested "@agent/3-runtime", verified "@agent/3-spawn" by this session\'s HAB_ID_TOKEN; allowed "@agent/3-spawn" or "@agent/3-spawn/prev"',
    )
    await callLaunchTool(own, 62, "rename", { new_name: runtimeName })

    // Simulate the reported recovery state: the managed launch remains in the
    // daemon's durable authority store, but its MCP transport is unavailable.
    own.child.kill("SIGTERM")
    await once(own.child, "exit")

    const fixtureDb = openDatabase(dbPath)
    const fixtureStatements = createStatements(fixtureDb)
    const now = Date.now()
    for (const [id, recipient, content] of [
      ["managed-cli-own-request", runtimeName, "own launch request"],
      ["managed-cli-foreign-request", foreignName, "foreign launch request"],
    ] as const) {
      fixtureStatements.insertMessage.run({
        $id: id,
        $type: "request",
        $sender: "@chief",
        $recipient: recipient,
        $kind: "direct",
        $content: content,
        $bead_id: null,
        $ref: null,
        $ts: now,
        $delivery: "pull",
        $topic: null,
        $room_id: null,
        $request: id,
        $reply: null,
        $summary: null,
      })
      // A production request opens a ball; an untracked request is settled and must not wake a fresh wait.
      fixtureStatements.openPendingRequest.run({
        $request_id: id,
        $recipient: recipient,
        $sender: "@chief",
        $opened_at: now,
        $expires_at: null,
        $message_id: id,
        $fanout: "first",
      })
    }
    fixtureDb.close()

    const cliEnv = {
      ...BASE_ENV,
      TRIBE_SOCKET: socketPath,
      TRIBE_LAUNCH_ID: ownLaunchId,
      HAB_ID_TOKEN: ownToken,
      // Neither mutable identity hint may select the mailbox.
      TRIBE_NAME: foreignName,
      TRIBE_SESSION_NAME: foreignName,
      TRIBE_NO_AUTOSTART: "1",
    }
    const statusRun = await runCli(["inbox-status", "--json"], cliEnv, { throughParent: true })
    expect(statusRun.exitCode, statusRun.stderr).toBe(0)
    expect(JSON.parse(statusRun.stdout)).toMatchObject({ session: runtimeName, unread_count: 1 })

    const waitRun = await runCli(["inbox-wait", "--timeout", "0s", "--json"], cliEnv, { throughParent: true })
    expect(waitRun.exitCode, waitRun.stderr).toBe(0)
    expect(JSON.parse(waitRun.stdout)).toMatchObject({ session: runtimeName, unread_count: 1, timed_out: false })

    // 25074 3d-3: with no token the CLI refuses before the daemon, naming the token and the hand-session cures.
    const absentAuthority = await runCli(["inbox", "--json"], cliEnv, { idToken: "", throughParent: true })
    expect(absentAuthority.exitCode).toBe(1)
    expect(absentAuthority.stderr).toContain(
      "HAB_ID_TOKEN is missing; tribe inbox reads a managed launch's own mailbox",
    )
    expect(absentAuthority.stderr).toContain("--session <name>")
    expect(absentAuthority.stderr).toContain("--anonymous")

    // End foreign's wake obligation so its one-time drain clears it; keep own's ball open across the
    // foreign read so post-foreign cli_inbox_status verifies unread_count=1 under #38730 (settled balls
    // stop counting as unread immediately).
    const settledDb = openDatabase(dbPath)
    const settledStatements = createStatements(settledDb)
    settledStatements.closePendingRequest.run({
      $request_id: "managed-cli-foreign-request",
      $recipient: foreignName,
    })
    settledDb.close()

    const foreignRead = await runCli(["inbox", "--consume", "--json"], cliEnv, {
      idToken: foreignToken,
      throughParent: true,
    })
    expect(foreignRead.exitCode, foreignRead.stderr).toBe(0)
    const foreignReadJson = JSON.parse(foreignRead.stdout) as {
      attention?: { actionable_unread?: Array<{ id?: string; content: string }> }
      events?: Array<{ id?: string; content: string }>
    }
    // 27488 must-hold A — the delivered view is the UNION of attention and
    // events, each body once: an actionable body is carried by
    // attention.actionable_unread and is never repeated in events.
    const foreignRows = [...(foreignReadJson.attention?.actionable_unread ?? []), ...(foreignReadJson.events ?? [])]
    const foreignIds = foreignRows.map((event) => event.id).filter((id): id is string => id !== undefined)
    expect(new Set(foreignIds).size).toBe(foreignIds.length)
    expect(foreignRows.some((event) => event.content === "foreign launch request")).toBe(true)
    expect(foreignRows.some((event) => event.content === "own launch request")).toBe(false)
    const postForeignObserver = await connectToDaemon(socketPath)
    await expect(postForeignObserver.call("cli_inbox_status", { session: runtimeName })).resolves.toMatchObject({
      session: runtimeName,
      unread_count: 1,
    })
    postForeignObserver.close()

    // End own's wake obligation before testing one-time cursor drain and transport replacement.
    const settleOwnDb = openDatabase(dbPath)
    createStatements(settleOwnDb).closePendingRequest.run({
      $request_id: "managed-cli-own-request",
      $recipient: runtimeName,
    })
    settleOwnDb.close()

    const drainRun = await runCli(["inbox", "--consume", "--json"], cliEnv, { throughParent: true })
    expect(drainRun.exitCode, drainRun.stderr).toBe(0)

    const drained = JSON.parse(drainRun.stdout) as {
      attention: { actionable_unread: Array<{ id?: string; content: string }> }
      events: Array<{ id?: string; content: string }>
    }
    expect(drained.attention.actionable_unread).toEqual([expect.objectContaining({ content: "own launch request" })])
    // 27488 must-hold A — the body appears once over attention ∪ events.
    const drainedIds = [...drained.attention.actionable_unread, ...drained.events]
      .map((event) => event.id)
      .filter((id): id is string => id !== undefined)
    expect(new Set(drainedIds).size).toBe(drainedIds.length)
    expect(drained.events.some((event) => event.content === "own launch request")).toBe(false)
    expect(drained.events.some((event) => event.content === "foreign launch request")).toBe(false)

    const secondRead = await runCli(["inbox", "--json"], cliEnv, { throughParent: true })
    expect(secondRead.exitCode, secondRead.stderr).toBe(0)
    expect(JSON.parse(secondRead.stdout)).toMatchObject({ attention: { actionable_unread: [] }, events: [] })

    const successor = await spawnLaunchAdapter(socketPath, "managed-cli-successor.log", ownLaunchId, {
      name: spawnTimeName,
      throughPluginSupervisor: true,
    })
    await callLaunchToolWhenRegistered(successor, 63, "members", {})

    const successorRead = await runCli(["inbox", "--json"], cliEnv, { throughParent: true })
    expect(successorRead.exitCode, successorRead.stderr).toBe(0)
    expect(JSON.parse(successorRead.stdout)).toMatchObject({ attention: { actionable_unread: [] }, events: [] })

    const humanRead = await runCli(["inbox", "--consume"], cliEnv, { throughParent: true })
    expect(humanRead.exitCode, humanRead.stderr).toBe(0)
    expect(humanRead.stdout).toContain("inbox: 0 actionable unread; 0 pending ball(s)")

    const observer = await connectToDaemon(socketPath)
    await expect(observer.call("cli_inbox_status", { session: foreignName })).resolves.toMatchObject({
      session: foreignName,
      unread_count: 0,
    })
    observer.close()

    const membershipDb = openDatabase(dbPath)
    const sessions = membershipDb.prepare("SELECT name, launch_id FROM sessions ORDER BY name").all() as Array<{
      name: string
      launch_id: string | null
    }>
    membershipDb.close()
    expect(sessions).toEqual([
      { name: runtimeName, launch_id: `${ownLaunchId}::${encodeURIComponent(spawnTimeName)}` },
      {
        name: foreignName,
        launch_id: `managed-cli-foreign-launch::${encodeURIComponent(foreignName)}`,
      },
    ])
  }, 120_000)

  // G9 P0 row 7: a seat's tribe adapter can die while the seat keeps working,
  // because one-shot CLI calls still authenticate through launch authority.
  // Those calls are where the seat can learn it, so the daemon names the
  // caller's own transport when it is not connected and the CLI warns.
  it("tells a managed seat its own tribe transport is gone, and says nothing while it is connected", async () => {
    const socketPath = join(tmpDir, "self-transport.sock")
    const dbPath = join(tmpDir, "self-transport.db")
    const launchId = "self-transport-launch"
    const seatName = "@agent/7"
    const derivedLaunchId = `${launchId}::${encodeURIComponent(seatName)}`
    const warning = "this seat's push transport is disconnected"

    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)
    const seat = await spawnLaunchAdapter(socketPath, "self-transport.log", launchId, {
      name: seatName,
      throughPluginSupervisor: true,
    })
    await callLaunchToolWhenRegistered(seat, 70, "members", {})
    const cliEnv = {
      ...BASE_ENV,
      TRIBE_SOCKET: socketPath,
      TRIBE_LAUNCH_ID: launchId,
      HAB_ID_TOKEN: launchToken(launchId, seatName),
      TRIBE_NO_AUTOSTART: "1",
    }

    const connected = await runCli(["inbox-status", "--json"], cliEnv, { throughParent: true })
    expect(connected.exitCode, connected.stderr).toBe(0)
    expect(JSON.parse(connected.stdout)).toMatchObject({ session: seatName })
    expect(JSON.parse(connected.stdout)).not.toHaveProperty("transport_state")
    expect(connected.stderr).not.toContain(warning)

    seat.child.kill("SIGTERM")
    await once(seat.child, "exit")

    // The daemon learns of the closed socket asynchronously; poll the real read.
    let dead = await runCli(["inbox-status", "--json"], cliEnv, { throughParent: true })
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      if (dead.exitCode === 0 && "transport_state" in (JSON.parse(dead.stdout) as object)) break
      await Bun.sleep(250)
      dead = await runCli(["inbox-status", "--json"], cliEnv, { throughParent: true })
    }
    expect(dead.exitCode, dead.stderr).toBe(0)
    expect(JSON.parse(dead.stdout)).toMatchObject({
      session: seatName,
      unread_count: 0,
      launch_id: derivedLaunchId,
      transport_state: "disconnected",
      transport_reason: "owner-unknown-no-transport",
    })
    expect(dead.stderr).toContain(warning)
    expect(dead.stderr).toContain(derivedLaunchId)
    expect(dead.stderr).toContain("Run a canonical inbox read")
    expect(dead.stderr).toContain("If this seat should receive pushes")

    // tribe send resolves its caller through the same launch read, so it warns too.
    const send = await runCli(["send", "@chief", "still here", "--type", "notify"], cliEnv, { throughParent: true })
    expect(send.exitCode, send.stderr).toBe(0)
    expect(send.stderr).toContain(warning)
  }, 120_000)

  it("successor takeover closes the base role ball through daemon-derived launch ownership", async () => {
    const socketPath = join(tmpDir, "successor-reply.sock")
    const dbPath = join(tmpDir, "successor-reply.db")
    const launchId = "successor-reply-launch"
    const requestId = "successor-reply-request"

    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)

    const successor = await spawnLaunchAdapter(socketPath, "successor-reply.log", launchId, {
      name: "@chief/next",
    })
    await callLaunchToolWhenRegistered(successor, 70, "members", {})
    await callLaunchTool(successor, 71, "rename", { new_name: "@chief" })

    const requester = await connectToDaemon(socketPath)
    await requester.call("register", {
      name: "@agent/3",
      idToken: launchToken("successor-requester", "@agent/3"),
      launchId: "successor-requester",
      launchParentPid: process.pid,
      role: "member",
      domains: ["test"],
      project: tmpDir,
      projectName: "test",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
      pid: process.pid,
      delivery: "pull",
    })
    await requester.call("tribe.send", {
      to: "@chief",
      message: "please answer after takeover",
      type: "request",
      summary: "successor takeover request",
      request: requestId,
    })
    requester.close()

    const reply = await runCli(
      [
        "send",
        "@agent/3",
        "answered after takeover",
        "--type",
        "response",
        "--summary",
        "successor takeover answer",
        "--reply",
        requestId,
      ],
      {
        ...BASE_ENV,
        TRIBE_SOCKET: socketPath,
        TRIBE_LAUNCH_ID: launchId,
        HAB_ID_TOKEN: launchToken(launchId, "@chief/next"),
        // Both spawn-time hints are intentionally stale after takeover.
        TRIBE_NAME: "@chief/next",
        TRIBE_SESSION_NAME: "@chief/next",
        TRIBE_NO_AUTOSTART: "1",
      },
      { throughParent: true },
    )

    expect(reply.exitCode, reply.stderr).toBe(0)
    expect(reply.stdout).toContain(`Closed 1 pending request row(s) for @chief: ${requestId}`)

    const notify = await runCli(
      ["send", "@agent/3", "post-takeover checkpoint", "--type", "notify", "--summary", "post-takeover checkpoint"],
      {
        ...BASE_ENV,
        TRIBE_SOCKET: socketPath,
        TRIBE_LAUNCH_ID: launchId,
        HAB_ID_TOKEN: launchToken(launchId, "@chief/next"),
        TRIBE_NAME: "@chief/next",
        TRIBE_SESSION_NAME: "@chief/next",
        TRIBE_NO_AUTOSTART: "1",
      },
      { throughParent: true },
    )
    expect(notify.exitCode, notify.stderr).toBe(0)

    const db = openDatabase(dbPath)
    const remaining = db
      .prepare("SELECT COUNT(*) AS count FROM pending_request WHERE recipient = ? AND request_id = ?")
      .get("@chief", requestId) as { count: number }
    const attributed = db.prepare("SELECT sender FROM messages WHERE content = ?").get("post-takeover checkpoint") as {
      sender: string
    }
    db.close()
    expect(remaining.count).toBe(0)
    expect(attributed.sender).toBe("@chief")
  }, 120_000)

  /**
   * @failure CLI evidence is discarded between parsing and authenticated close RPC (28159).
   * @level l4
   * @consumer Managed seats using pending --close --evidence.
   */
  it("authenticates managed CLI pending reads and closes through the launch's identity token", async () => {
    const socketPath = join(tmpDir, "managed-cli-pending-close.sock")
    const dbPath = join(tmpDir, "managed-cli-pending-close.db")
    const owner = "@agent/pending-owner"
    const sender = "@agent/pending-sender"
    const thirdPersona = "@agent/pending-third"
    // Each seat's launch token is its one-shot credential (25074 3d-3). A verified token naming no registered session
    // stands in for a credential that matches no live managed session.
    const ownerToken = launchToken("pending-owner-launch", owner)
    const senderToken = launchToken("pending-sender-launch", sender)
    const thirdPersonaToken = launchToken("pending-third-launch", thirdPersona)
    const unregisteredToken = launchToken("pending-unregistered-launch", "@agent/pending-unregistered")
    const ownerRequestId = "11111111-1111-4111-8111-111111111111"
    const senderRequestId = "22222222-2222-4222-8222-222222222222"
    const thirdPersonaRequestId = "33333333-3333-4333-8333-333333333333"
    const missingAuthorityRequestId = "44444444-4444-4444-8444-444444444444"
    const rejectedAuthorityRequestId = "55555555-5555-4555-8555-555555555555"

    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)

    const ownerAdapter = await spawnLaunchAdapter(socketPath, "managed-cli-pending-owner.log", "pending-owner-launch", {
      name: owner,
    })
    const senderAdapter = await spawnLaunchAdapter(
      socketPath,
      "managed-cli-pending-sender.log",
      "pending-sender-launch",
      { name: sender },
    )
    const thirdPersonaAdapter = await spawnLaunchAdapter(
      socketPath,
      "managed-cli-pending-third.log",
      "pending-third-launch",
      { name: thirdPersona },
    )
    await callLaunchToolWhenRegistered(ownerAdapter, 70, "members", {})
    await callLaunchToolWhenRegistered(senderAdapter, 71, "members", {})
    await callLaunchToolWhenRegistered(thirdPersonaAdapter, 72, "members", {})

    const open = async (id: number, requestId: string) => {
      const result = (await callLaunchToolWhenRegistered(senderAdapter, id, "send", {
        to: owner,
        message: `tracked ${requestId}`,
        type: "request",
        summary: `tracked ${requestId}`,
        request: requestId,
      })) as { sent?: boolean }
      expect(result.sent).toBe(true)
    }
    const cliEnv = {
      ...BASE_ENV,
      TRIBE_SOCKET: socketPath,
      TRIBE_NAME: "@agent/hostile-hint",
      TRIBE_SESSION_NAME: "@agent/hostile-hint",
      TRIBE_LAUNCH_ID: "hostile-launch-hint",
      TRIBE_NO_AUTOSTART: "1",
    }

    await open(73, ownerRequestId)
    const expiryDb = openDatabase(dbPath)
    try {
      expiryDb.prepare("UPDATE pending_request SET expires_at = 0 WHERE request_id = ?").run(ownerRequestId)
    } finally {
      expiryDb.close()
    }

    // Regression-class detector: every implicit seat-scoped one-shot read
    // resolves the authenticated current session or refuses; it never answers
    // for the transport's pending-* placeholder identity.
    // retire-when: one-shot CLI transports cannot acquire a pending-* context
    // before current-session authentication by construction.
    //
    // @ag/tribe/expired-pending-loses-identity: the exact managed-seat
    // reproduction has no --owner. Only daemon-authenticated current-session
    // resolution can return the owner's known expired ball instead of a
    // plausible count:0 for nobody.
    const implicitOwner = await runCli(["pending", "--expired", "--owed", "--json"], cliEnv, {
      idToken: ownerToken,
      throughParent: true,
    })
    expect(implicitOwner.exitCode, implicitOwner.stderr).toBe(0)
    expect(JSON.parse(implicitOwner.stdout)).toMatchObject({
      owner,
      expired: true,
      owed: true,
      count: 1,
      pending: [expect.objectContaining({ request_id: ownerRequestId, recipient: owner, backing: "live" })],
    })

    const beforeOwnerClose = await runCli(["pending", "--owner", owner, "--expired", "--owed", "--json"], cliEnv, {
      throughParent: true,
    })
    expect(beforeOwnerClose.exitCode, beforeOwnerClose.stderr).toBe(0)
    expect(JSON.parse(beforeOwnerClose.stdout)).toMatchObject({
      owner,
      expired: true,
      owed: true,
      count: 1,
      pending: [expect.objectContaining({ request_id: ownerRequestId, sender, recipient: owner, backing: "live" })],
    })

    const missingAuthority = await runCli(["pending", "--expired", "--owed", "--json"], cliEnv, {
      throughParent: true,
    })
    expect(missingAuthority.exitCode).toBe(2)
    expect(missingAuthority.stdout).toBe("")
    expect(missingAuthority.stderr).toBe(
      "tribe pending: current session authority is missing: this call carries no HAB_ID_TOKEN. A managed seat inherits " +
        "HAB_ID_TOKEN from its launch; from a hand session, read with --session <name> or send with --anonymous. " +
        "No pending query ran. For an explicit recovery or audit read, run " +
        "'tribe pending --owner <seat> --expired --owed --json'.\n",
    )

    const rejectedAuthority = await runCli(["pending", "--expired", "--owed", "--json"], cliEnv, {
      idToken: unregisteredToken,
      throughParent: true,
    })
    expect(rejectedAuthority.exitCode).toBe(2)
    expect(rejectedAuthority.stdout).toBe("")
    expect(rejectedAuthority.stderr).toBe(
      "tribe pending: current session authority was rejected: @agent/pending-unregistered's token is verified, but no " +
        "session is registered under its sid pending-unregistered-launch yet; the adapter registers with the token on " +
        "its next connect, so retry after it does. No pending query ran. For an explicit recovery or audit read, run " +
        "'tribe pending --owner <seat> --expired --owed --json'.\n",
    )

    const ownerClose = await runCli(["pending", "--owner", owner, "--close", ownerRequestId, "--json"], cliEnv, {
      idToken: ownerToken,
      throughParent: true,
    })
    expect(ownerClose.exitCode, ownerClose.stderr).toBe(0)
    expect(JSON.parse(ownerClose.stdout)).toMatchObject({
      owner,
      request_id: ownerRequestId,
      closed: 1,
    })

    await open(74, senderRequestId)
    const senderClose = await runCli(["pending", "--owner", owner, "--close", senderRequestId, "--json"], cliEnv, {
      idToken: senderToken,
      throughParent: true,
    })
    expect(senderClose.exitCode, senderClose.stderr).toBe(0)
    expect(JSON.parse(senderClose.stdout)).toMatchObject({
      owner,
      request_id: senderRequestId,
      closed: 1,
    })

    await open(75, thirdPersonaRequestId)
    const thirdPersonaClose = await runCli(["pending", "--owner", owner, "--close", thirdPersonaRequestId], cliEnv, {
      idToken: thirdPersonaToken,
      throughParent: true,
    })
    expect(thirdPersonaClose.exitCode).toBe(2)
    expect(thirdPersonaClose.stdout).toBe("")
    expect(thirdPersonaClose.stderr).toBe(
      `tribe pending: tribe.pending: refusing --close before mutation: authenticated caller ${JSON.stringify(thirdPersona)} ` +
        `is neither owner ${JSON.stringify(owner)} nor original sender ${JSON.stringify(sender)} for ball ` +
        `${JSON.stringify(thirdPersonaRequestId)}. Allowed closers are the owner (manual-close) or original sender ` +
        `(sender-withdrawn), or @chief after its structured deadline with an observed offline owner ` +
        `(offline-owner-close); ball ${JSON.stringify(thirdPersonaRequestId)} remains open, and no pending row was mutated.\n`,
    )

    await open(76, missingAuthorityRequestId)
    const missingClose = await runCli(
      ["pending", "--owner", owner, "--close", missingAuthorityRequestId, "--json"],
      cliEnv,
      { throughParent: true },
    )
    expect(missingClose.exitCode).toBe(2)
    expect(missingClose.stdout).toBe("")
    expect(missingClose.stderr).toBe(
      "tribe pending: current session authority is missing: this call carries no HAB_ID_TOKEN. A managed seat inherits " +
        "HAB_ID_TOKEN from its launch; from a hand session, read with --session <name> or send with --anonymous\n",
    )

    await open(77, rejectedAuthorityRequestId)
    const rejectedClose = await runCli(
      ["pending", "--owner", owner, "--close", rejectedAuthorityRequestId, "--json"],
      cliEnv,
      { idToken: unregisteredToken, throughParent: true },
    )
    expect(rejectedClose.exitCode).toBe(2)
    expect(rejectedClose.stdout).toBe("")
    expect(rejectedClose.stderr).toBe(
      "tribe pending: current session authority was rejected: @agent/pending-unregistered's token is verified, but no " +
        "session is registered under its sid pending-unregistered-launch yet; the adapter registers with the token on " +
        "its next connect, so retry after it does\n",
    )

    const overrideProbe = await connectToDaemon(socketPath)
    try {
      const placeholderRead = (await overrideProbe.call("tribe.pending", {
        expired: true,
        owed: true,
      })) as { structuredContent?: { owner?: string; error?: string; count?: number } }
      expect(placeholderRead.structuredContent).toMatchObject({
        owner: expect.stringMatching(/^pending-/u),
        error: expect.stringContaining("implicit owner resolved to an unauthenticated one-shot session"),
      })
      expect(placeholderRead.structuredContent).not.toHaveProperty("count")

      const nullOwnerRead = (await overrideProbe.call("tribe.pending", {
        owner: null,
        expired: true,
        owed: true,
      })) as { structuredContent?: { owner?: string; error?: string; count?: number } }
      expect(nullOwnerRead.structuredContent).toMatchObject({
        owner: expect.stringMatching(/^pending-/u),
        error: expect.stringContaining("implicit owner resolved to an unauthenticated one-shot session"),
      })
      expect(nullOwnerRead.structuredContent).not.toHaveProperty("count")

      const invalidFilter = (await overrideProbe.call("cli_session_pending_read_v1", {
        idToken: ownerToken,
        owed: true,
      })) as { structuredContent?: { owner?: string; error?: string; count?: number } }
      expect(invalidFilter.structuredContent).toMatchObject({
        owner,
        error: "tribe.pending: owed filters the expired view; pass expired: true.",
      })
      expect(invalidFilter.structuredContent).not.toHaveProperty("count")

      for (const [field, value, message] of [
        ["close_evidence", "qualified clear", "Authenticated pending read does not accept close evidence"],
        ["expired", "yes", "Authenticated pending read filter 'expired' must be boolean"],
        ["owed", 1, "Authenticated pending read filter 'owed' must be boolean"],
        ["stale_ms", -1, "Authenticated pending read filter 'stale_ms' must be a finite non-negative number"],
      ] as const) {
        await expect(
          overrideProbe.call("cli_session_pending_read_v1", {
            idToken: ownerToken,
            [field]: value,
          }),
        ).rejects.toThrow(message)
      }

      await expect(
        overrideProbe.call("cli_session_pending_read_v1", {
          idToken: ownerToken,
          owner: sender,
          expired: true,
          owed: true,
        }),
      ).rejects.toThrow(/pending read derives owner identity from authority; owner override is forbidden/i)
      await expect(
        overrideProbe.call("cli_session_pending_close_v1", {
          idToken: ownerToken,
          owner,
          close: rejectedAuthorityRequestId,
          prune: true,
        }),
      ).rejects.toThrow(/identity and non-close operation overrides are forbidden/i)
    } finally {
      overrideProbe.close()
    }

    expect(settlementFacts(dbPath)).toEqual([
      expect.objectContaining({
        request_id: ownerRequestId,
        recipient: owner,
        sender,
        settlement: "manual-close",
        settled_by: owner,
      }),
      expect.objectContaining({
        request_id: senderRequestId,
        recipient: owner,
        sender,
        settlement: "sender-withdrawn",
        settled_by: sender,
      }),
    ])
    const db = openDatabase(dbPath)
    try {
      const remaining = db
        .prepare("SELECT request_id FROM pending_request WHERE recipient = ? ORDER BY request_id")
        .all(owner) as Array<{ request_id: string }>
      expect(remaining).toEqual([
        { request_id: thirdPersonaRequestId },
        { request_id: missingAuthorityRequestId },
        { request_id: rejectedAuthorityRequestId },
      ])
      const refusedEvents = db
        .prepare(
          "SELECT type, sender, ref, content FROM messages WHERE type IN ('event.ball.close-refused', 'event.session.capability-refused') ORDER BY rowid",
        )
        .all() as Array<{ type: string; sender: string; ref: string | null; content: string }>
      expect(refusedEvents.map((event) => ({ ...event, content: JSON.parse(event.content) }))).toEqual([
        {
          type: "event.ball.close-refused",
          sender: thirdPersona,
          ref: thirdPersonaRequestId,
          content: expect.objectContaining({
            reason: "caller-not-owner-or-original-sender",
            caller: thirdPersona,
            owner,
            request_id: thirdPersonaRequestId,
            original_sender: sender,
            pending_mutation: "none",
          }),
        },
        {
          type: "event.session.capability-refused",
          sender: "daemon",
          ref: missingAuthorityRequestId,
          content: expect.objectContaining({
            capability: "pending-close",
            reason: "session-authority-missing",
            authority_env: "HAB_ID_TOKEN",
            owner,
            attempted_ids: [missingAuthorityRequestId],
            pending_mutation: "none",
          }),
        },
        {
          type: "event.session.capability-refused",
          sender: "daemon",
          ref: rejectedAuthorityRequestId,
          content: expect.objectContaining({
            capability: "pending-close",
            reason: "identity-not-registered",
            authority_env: "HAB_ID_TOKEN",
            owner,
            attempted_ids: [rejectedAuthorityRequestId],
            pending_mutation: "none",
          }),
        },
      ])
    } finally {
      db.close()
    }
  }, 120_000)

  it("routes attributed CLI replies from two personas sharing one provider launch", async () => {
    const socketPath = join(tmpDir, "shared-launch-personas.sock")
    const dbPath = join(tmpDir, "shared-launch-personas.db")
    const launchId = "shared-persona-launch"
    const personas = ["@chief", "@cto"] as const

    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath, "shared-persona daemon socket")

    const seats = await Promise.all(
      personas.map((name) => spawnLaunchAdapter(socketPath, `shared-persona-${name.slice(1)}.log`, launchId, { name })),
    )
    const firstSeat = seats.at(0)
    if (firstSeat === undefined) throw new Error("shared-persona journey started no seats")
    // Same first-round-trip class as the transport_pids races treated in the
    // fans-three journey below: the two persona adapters spawned concurrently,
    // and callLaunchToolWhenRegistered only proves the QUERIED seat's own
    // registration — @cto's can still be in flight when @chief's first members
    // call answers. Poll until the shared member record lists every persona
    // before asserting on its contents.
    const members = await callLaunchToolUntil<{
      sessions?: Array<{ name?: string; launch_id?: string; registration?: { source?: string; state?: string } }>
    }>(
      firstSeat,
      80,
      "members",
      {},
      (result) => personas.every((persona) => result.sessions?.some((session) => session.name === persona)),
      "shared-launch persona registration convergence",
    )
    for (const persona of personas) {
      expect(members.sessions?.find((session) => session.name === persona)).toMatchObject({
        launch_id: `${launchId}::${encodeURIComponent(persona)}`,
        registration: { source: "durable-launch", state: "registered" },
      })
    }

    const requester = await connectToDaemon(socketPath)
    await requester.call("register", {
      name: "@requester",
      idToken: launchToken("reply-requester", "@requester"),
      launchId: "reply-requester",
      launchParentPid: process.pid,
      role: "member",
      domains: ["test"],
      project: tmpDir,
      projectName: "test",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
      pid: process.pid,
      delivery: "pull",
    })

    try {
      for (const [index, persona] of personas.entries()) {
        const requestId = `shared-persona-request-${index}`
        const replyText = `reply from ${persona}. Checked: the request · Assumed: nothing`
        await requester.call("tribe.send", {
          to: persona,
          message: `request for ${persona}`,
          type: "request",
          summary: `request for ${persona}`,
          request: requestId,
        })

        const reply = await runCli(
          ["send", "@requester", replyText, "--type", "response", "--summary", replyText, "--reply", requestId],
          {
            ...BASE_ENV,
            TRIBE_SOCKET: socketPath,
            TRIBE_LAUNCH_ID: launchId,
            HAB_ID_TOKEN: launchToken(launchId, persona),
            TRIBE_NAME: persona,
            TRIBE_SESSION_NAME: persona,
            TRIBE_NO_AUTOSTART: "1",
          },
          { throughParent: true },
        )
        expect(reply.exitCode, reply.stderr).toBe(0)
        expect(reply.stdout).toContain(`Closed 1 pending request row(s) for ${persona}: ${requestId}`)

        const log = await runCli(["log", "--json", "--reply-prefix", requestId], {
          ...BASE_ENV,
          TRIBE_SOCKET: socketPath,
          TRIBE_NO_AUTOSTART: "1",
        })
        expect(log.exitCode, log.stderr).toBe(0)
        const snapshot = JSON.parse(log.stdout) as {
          messages: Array<{ sender?: string; content?: string; reply?: string }>
        }
        expect(snapshot.messages).toEqual([
          expect.objectContaining({ sender: persona, content: replyText, reply: requestId }),
        ])
      }
    } finally {
      requester.close()
    }
  }, 120_000)

  it("claiming a parked name forwards actionable and response attention without ambient replay", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    seedAttentionFixture(dbPath)

    daemonProc = spawnDaemon(socketPath, dbPath)
    await waitForDaemonSocket(daemonProc, socketPath)

    // --- First adapter: the claim must recover both durable attention rows.
    const first = await spawnAdapterAndJoin(socketPath, "adapter-1.log")
    await first.waitFor(
      () => channelNotifications(first.stdout).length >= 2,
      "recovered attention channel notifications",
    )
    // Settle: give any (wrong) ambient replay a chance to arrive, then assert
    // the recovered attention rows are alone.
    await new Promise((resolveTick) => setTimeout(resolveTick, 500))
    const forwarded = channelNotifications(first.stdout)
    const payloads = forwarded.map((line) => JSON.stringify(line))
    expect(payloads.some((p) => p.includes("please pick up the wrapper-r4 assembly"))).toBe(true)
    expect(payloads.some((p) => p.includes("use the durable attention seam"))).toBe(true)
    expect(payloads.some((p) => p.includes("joined (member)"))).toBe(false)
    expect(payloads.some((p) => p.includes("log-redacted"))).toBe(false)
    expect(forwarded).toHaveLength(2)
    // 25074 3d-1a + 31111 (@cto 88bd9852 / f49f779d): verified rows omit authority/unverified (absence = verified);
    // unverified rows carry unverified="<source>" so a claimed sender's message never reads like a verified seat's.
    const metaOf = (content: string) =>
      (
        forwarded.find((line) => JSON.stringify(line).includes(content)) as
          | { params?: { meta?: Record<string, unknown> } }
          | undefined
      )?.params?.meta
    expect(metaOf("please pick up the wrapper-r4 assembly")?.authority).toBeUndefined()
    expect(metaOf("please pick up the wrapper-r4 assembly")?.unverified).toBeUndefined()
    expect(metaOf("use the durable attention seam")?.authority).toBeUndefined()
    expect(metaOf("use the durable attention seam")?.unverified).toBe("unknown")

    // --- Second adapter (fresh process = reconnect/reclaim). 21757: the first
    // adapter's drain forwarded fire-and-forget and was not a model read, so
    // the mailbox is NOT acknowledged — both rows are forwarded again. Before
    // 21757 this asserted toHaveLength(0): the drain had acked rows no model
    // had seen, which is how eight officer rows were lost on 2026-09-02.
    await first.stop()
    expect(mailboxCursor(dbPath, NAME)?.last_actionable_seq ?? 0).toBe(0)
    const second = await spawnAdapterAndJoin(socketPath, "adapter-2.log")
    await second.waitFor(
      () => channelNotifications(second.stdout).length >= 2,
      "re-forwarded attention after an un-receipted drain",
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 500))
    expect(channelNotifications(second.stdout)).toHaveLength(2)

    // --- The model's own read through the second adapter IS the receipt: an
    // MCP fetch (CallTool) delivers the rows into its context and acknowledges.
    writeJson(second.child, callToolPayload(3, "fetch", {}))
    await second.waitFor(() => second.stdout.some((line) => line.id === 3), "model fetch response")
    expect(mailboxCursor(dbPath, NAME)?.last_actionable_seq ?? 0).toBeGreaterThan(0)

    // --- Third adapter: acknowledged by a model read, so NOTHING is forwarded.
    await second.stop()
    const third = await spawnAdapterAndJoin(socketPath, "adapter-3.log")
    await new Promise((resolveTick) => setTimeout(resolveTick, 700))
    expect(channelNotifications(third.stdout)).toHaveLength(0)
  }, 120_000)

  it("a dark pane drains without acknowledging: the rows stay owed, visible to the idle gate, until the model's own read (21757)", async () => {
    // The 2026-09-02 class: the adapter receives the daemon's wakeup, drains,
    // and forwards into a pane that never renders. A pull adapter reproduces
    // it with zero daemon changes — it gets the wakeup and runs the full
    // drain while sendChannel no-ops.
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    seedAttentionFixture(dbPath)
    daemonProc = spawnDaemon(socketPath, dbPath)
    await waitForDaemonSocket(daemonProc, socketPath)

    const dark = await spawnAdapterAndJoin(socketPath, "adapter-dark.log", { delivery: "pull" })
    // Positive control that the drain actually ran: its fetch advances the
    // AMBIENT session cursor past the seeded broadcasts. Without this the
    // assertions below pass trivially on an adapter that ignored the wakeup.
    await dark.waitFor(
      () => sessionDeliveryOffsets(dbPath, NAME).last_inbox_pull_seq > 0,
      "dark adapter's drain advanced the ambient cursor",
    )
    await new Promise((resolveTick) => setTimeout(resolveTick, 500))
    expect(channelNotifications(dark.stdout)).toHaveLength(0)
    // Not acknowledged and not a read receipt.
    const afterDrain = mailboxCursor(dbPath, NAME)
    expect(afterDrain?.last_actionable_seq ?? 0).toBe(0)
    expect(afterDrain?.last_attention_read_at ?? null).toBeNull()
    // The idle gate's half of the bug: the Stop hook reads inbox-status
    // unread_count, and it must still see both rows.
    const statusEnv = { ...BASE_ENV, TRIBE_SOCKET: socketPath, TRIBE_NO_AUTOSTART: "1" }
    const statusRun = await runCli(["inbox-status", "--session", NAME, "--json"], statusEnv)
    expect(statusRun.exitCode, statusRun.stderr).toBe(0)
    expect(JSON.parse(statusRun.stdout)).toMatchObject({ session: NAME, unread_count: 2 })

    // A live pane claiming the name is forwarded both rows.
    await dark.stop()
    const lit = await spawnAdapterAndJoin(socketPath, "adapter-lit.log", { delivery: "push" })
    await lit.waitFor(() => channelNotifications(lit.stdout).length >= 2, "forwarded after the dark drain")
    await new Promise((resolveTick) => setTimeout(resolveTick, 500))
    expect(channelNotifications(lit.stdout)).toHaveLength(2)

    // The model's own read acknowledges; the third adapter and the idle gate see nothing.
    writeJson(lit.child, callToolPayload(3, "fetch", {}))
    await lit.waitFor(() => lit.stdout.some((line) => line.id === 3), "model fetch response")
    expect(mailboxCursor(dbPath, NAME)?.last_actionable_seq ?? 0).toBeGreaterThan(0)
    await lit.stop()
    const third = await spawnAdapterAndJoin(socketPath, "adapter-third.log")
    await new Promise((resolveTick) => setTimeout(resolveTick, 700))
    expect(channelNotifications(third.stdout)).toHaveLength(0)
    const statusAfter = await runCli(["inbox-status", "--session", NAME, "--json"], statusEnv)
    expect(statusAfter.exitCode, statusAfter.stderr).toBe(0)
    expect(JSON.parse(statusAfter.stdout)).toMatchObject({ session: NAME, unread_count: 0 })
  }, 150_000)

  it("keeps pull obligations readable while a managed persona transport is stopped", async () => {
    const socketPath = join(tmpDir, "stopped-persona.sock")
    const dbPath = join(tmpDir, "stopped-persona.db")
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)

    const launchId = "stopped-persona-launch"
    const initial = await spawnLaunchAdapter(socketPath, "stopped-persona-initial.log", launchId, { name: NAME })
    await callLaunchToolWhenRegistered(initial, 10, "members", {})
    initial.child.kill("SIGTERM")
    await once(initial.child, "exit")

    const chief = await spawnLaunchAdapter(socketPath, "stopped-persona-chief.log", "stopped-persona-chief", {
      name: "@chief",
    })
    await callLaunchToolWhenRegistered(chief, 20, "members", {})
    const sent = (await callLaunchTool(chief, 21, "send", {
      to: NAME,
      message: "resume the durable stopped-persona review",
      type: "request",
      request: true,
      delivery: "pull",
    })) as { id?: string }
    expect(sent).toMatchObject({ id: expect.any(String) })

    const waitRun = await runCli(
      ["inbox-wait", "--timeout", "0s", "--json"],
      {
        ...BASE_ENV,
        TRIBE_SOCKET: socketPath,
        TRIBE_LAUNCH_ID: launchId,
        HAB_ID_TOKEN: launchToken(launchId),
        TRIBE_NAME: NAME,
        TRIBE_NO_AUTOSTART: "1",
      },
      { throughParent: true },
    )
    expect(waitRun.exitCode, waitRun.stderr).toBe(0)
    expect(JSON.parse(waitRun.stdout)).toMatchObject({ session: NAME, unread_count: 1, timed_out: false })

    const successor = await spawnLaunchAdapter(socketPath, "stopped-persona-successor.log", launchId, { name: NAME })
    const fetched = (await callLaunchToolWhenRegistered(successor, 30, "fetch", { limit: 10 })) as {
      attention?: {
        actionable_unread?: Array<{ id?: string; type?: string; from?: string }>
        pending_balls?: Array<{ request_id?: string; message_id?: string; sender?: string }>
      }
    }
    expect(fetched.attention?.actionable_unread).toEqual([
      expect.objectContaining({ id: sent.id, type: "request", from: "@chief" }),
    ])
    expect(fetched.attention?.pending_balls).toEqual([
      expect.objectContaining({ request_id: sent.id, message_id: sent.id, sender: "@chief" }),
    ])
  }, 120_000)

  // 25074 P2-A (@cto §8): a seat that cannot be observed right now (starting, or live but silent) is undecided,
  // never contradicted. hh's verifier then THROWS naming the resolution, the daemon refuses the register as
  // identity-verifier-fault, and the adapter retries it; the seat registers verified once its liveness reads.
  // A contradicted token (a dead instance) stays refused. The stub stands in for hh's module: undecided throws,
  // contradicted and verified are returned.
  function writeStubVerifier(verifierPath: string, verdictPath: string): void {
    writeFileSync(
      verifierPath,
      `import { readFileSync } from "node:fs"
       export const IDENTITY_VERIFIER_INTERFACE = 1
       export async function verifyIdentity(token) {
         const verdict = readFileSync(${JSON.stringify(verdictPath)}, "utf8")
         if (verdict === "undecided") {
           throw new Error("the liveness of ${NAME} sid-p2@1 is undecided (seat-starting: the start may still be in flight); no verdict yet, retry")
         }
         if (verdict === "contradicted") return { result: "contradicted", reason: "instance-is-live: seat-dead: the supervisor is gone" }
         return { result: "verified", actor: ${JSON.stringify(NAME)}, sid: "sid-p2" }
       }`,
    )
  }

  /** members through the adapter until NAME reads verified or the budget ends; the last answer or error. */
  async function pollVerified(
    adapter: Awaited<ReturnType<typeof spawnLaunchAdapter>>,
    budgetMs: number,
  ): Promise<{ verified: boolean; last: unknown }> {
    const deadline = Date.now() + budgetMs
    let id = 50
    let last: unknown
    while (Date.now() < deadline) {
      try {
        last = await callLaunchTool(adapter, id, "members", {})
        const members = last as { sessions?: Array<{ name?: string; authority?: string }> } | undefined
        if (members?.sessions?.some((session) => session.name === NAME && session.authority === "verified")) {
          return { verified: true, last }
        }
      } catch (error) {
        last = error
      }
      id += 1
      await Bun.sleep(500)
    }
    return { verified: false, last }
  }

  it("a seat whose first register finds its liveness undecided registers verified on a later call once it reads live", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const verdictPath = join(tmpDir, "verdict")
    const verifierPath = join(tmpDir, "verifier.ts")
    writeFileSync(verdictPath, "undecided")
    writeStubVerifier(verifierPath, verdictPath)
    daemonProc = spawnDaemon(socketPath, join(tmpDir, "tribe.db"), { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)
    const adapter = await spawnLaunchAdapter(socketPath, "undecided-then-live.log", "sid-p2", {
      idToken: launchToken("sid-p2", NAME),
    })
    await waitForCondition(
      () =>
        existsSync(adapter.logPath) && readFileSync(adapter.logPath, "utf8").includes("is undecided (seat-starting"),
      "the first register's verifier-fault refusal, naming the undecided resolution",
    )

    writeFileSync(verdictPath, "verified")
    const { verified, last } = await pollVerified(adapter, 30_000)
    expect(verified, `the seat never re-registered verified; last answer: ${String(last)}`).toBe(true)
    expect(adapter.child.exitCode).toBeNull()
  }, 60_000)

  it("a seat whose token is contradicted stays refused: a dead instance is final", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const verdictPath = join(tmpDir, "verdict")
    const verifierPath = join(tmpDir, "verifier.ts")
    writeFileSync(verdictPath, "contradicted")
    writeStubVerifier(verifierPath, verdictPath)
    daemonProc = spawnDaemon(socketPath, join(tmpDir, "tribe.db"), { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)
    const adapter = await spawnLaunchAdapter(socketPath, "contradicted-final.log", "sid-p2", {
      idToken: launchToken("sid-p2", NAME),
    })
    await waitForCondition(
      () => existsSync(adapter.logPath) && readFileSync(adapter.logPath, "utf8").includes("is contradicted"),
      "the first register's contradicted refusal",
    )
    const { verified } = await pollVerified(adapter, 3_000)
    expect(verified).toBe(false)
  }, 60_000)

  // 25074 3d-1c (@cto 082a4259): ONE answer to "who am I on the wire" for every sender. The witnesses run through the
  // one sender against a real daemon whose verifier reads the token's claims: a service token registers as the
  // service; a seat token registers as the seat, with the producer riding in the message; no token refuses naming both.
  function sentRows(dbPath: string): Array<{ sender: string; content: string; sender_authority: string | null }> {
    const db = openDatabase(dbPath)
    try {
      return db
        .prepare("SELECT sender, content, sender_authority FROM messages WHERE kind = 'direct' ORDER BY rowid")
        .all() as Array<{ sender: string; content: string; sender_authority: string | null }>
    } finally {
      db.close()
    }
  }

  it("the one sender: a service token registers as the service, verified", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    const verifierPath = join(tmpDir, "verifier.ts")
    writeClaimsVerifier(verifierPath, { gen: true })
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)

    const serviceToken = launchToken("quota-wall:1790361566026", "quota-wall", "service")
    const outcome = await tribeDaemonCalls("quota-wall", {
      socketPath,
      env: { HAB_ID_TOKEN: serviceToken },
    }).sendAs({ to: NAME, message: "quota wall: 7-day 100%", type: "notify" })

    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "ok" })
    expect(sentRows(dbPath)).toEqual([
      { sender: "quota-wall", content: "quota wall: 7-day 100%", sender_authority: "verified" },
    ])
  }, 60_000)

  it("the one sender: a seat token registers through registerLaunchSender as the seat, the producer rides in the message, and the seat's adapter stays live (@cto 26ff1f69 rider 2a)", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    const verifierPath = join(tmpDir, "verifier.ts")
    writeClaimsVerifier(verifierPath, { gen: true })
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)
    const seatToken = launchToken("sid-seat-3d1c", NAME)
    const seat = await spawnLaunchAdapter(socketPath, "seat-3d1c.log", "sid-seat-3d1c", { idToken: seatToken })
    const { verified } = await pollVerified(seat, 30_000)
    expect(verified).toBe(true)

    const outcome = await tribeDaemonCalls("onfail", { socketPath, env: { HAB_ID_TOKEN: seatToken } }).sendAs({
      to: "@peer",
      message: "onfail: the scoped fix failed (raised by onfail)",
      type: "notify",
    })

    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "ok" })
    expect(sentRows(dbPath)).toEqual([
      { sender: NAME, content: "onfail: the scoped fix failed (raised by onfail)", sender_authority: "verified" },
    ])
    // The one-shot send did not displace the seat's own transport.
    expect(seat.child.exitCode).toBeNull()
    expect((await pollVerified(seat, 10_000)).verified).toBe(true)
  }, 90_000)

  it("the one sender: no token refuses before the daemon, naming HAB_ID_TOKEN and the producer", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    daemonProc = spawnDaemon(socketPath, dbPath)
    await waitForDaemonSocket(daemonProc, socketPath)

    const outcome = await tribeDaemonCalls("onfail", { socketPath, env: {} }).sendAs({
      to: "@peer",
      message: "should never land",
      type: "notify",
    })

    expect(outcome).toMatchObject({ kind: "error" })
    const message = (outcome as { message?: string }).message ?? ""
    expect(message).toContain("HAB_ID_TOKEN")
    expect(message).toContain("onfail")
    expect(sentRows(dbPath)).toEqual([])
  }, 60_000)

  it("fans three native adapters from one provider launch into one live member", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    const verifierPath = launchVerifier()
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)

    const launchId = "provider-launch-a"
    const launchAdapters = await Promise.all([
      spawnLaunchAdapter(socketPath, "launch-adapter-1.log", launchId),
      spawnLaunchAdapter(socketPath, "launch-adapter-2.log", launchId),
      spawnLaunchAdapter(socketPath, "launch-adapter-3.log", launchId),
    ])

    // Force every transport through daemon registration, then give displaced
    // transports time to reconnect. A provider launch is one logical member:
    // none of its independently spawned MCP adapters may evict another.
    for (const [index, adapter] of launchAdapters.entries()) {
      writeJson(adapter.child, callToolPayload(index + 2, "members", {}))
    }
    await waitForCondition(
      () =>
        launchAdapters.every((adapter, index) => adapter.stdout.some((line) => line.id === index + 2)) ||
        (existsSync(join(tmpDir, "daemon.log")) &&
          readFileSync(join(tmpDir, "daemon.log"), "utf8").includes(`takeover: superseding live holder of "${NAME}"`)),
      "all same-launch members responses or a takeover violation",
    )

    const exitCodes = launchAdapters.map(({ child }) => child.exitCode)
    const logs = launchAdapters.map(({ logPath }) => (existsSync(logPath) ? readFileSync(logPath, "utf8") : ""))
    expect(exitCodes, logs.join("\n--- adapter ---\n")).toEqual([null, null, null])
    const daemonLog = readFileSync(join(tmpDir, "daemon.log"), "utf8")
    expect(daemonLog).not.toContain(`takeover: superseding live holder of "${NAME}"`)

    for (const [index, adapter] of launchAdapters.entries()) {
      const id = index + 2
      await waitForCondition(
        () => adapter.stdout.some((line) => line.id === id),
        `adapter ${index + 1} members response`,
      )
      // The concurrent id=2..4 calls above deliberately fire before any
      // registration is proven (they double as the takeover provocation), so a
      // first response can legitimately be the adapter's "awaiting daemon
      // registration" gate error instead of a members payload — the same
      // first-round-trip class as the transport_pids polls below. Re-ask
      // through the registration-aware helper instead of failing on gate text.
      let result: { sessions?: Array<{ name?: string; transport_state?: string }> }
      try {
        result = toolResult(adapter.stdout, id) as typeof result
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const registrationPending =
          message.includes("awaiting daemon registration") || message.includes("daemon connection closed; reconnecting")
        if (!registrationPending) throw error
        result = (await callLaunchToolWhenRegistered(adapter, 200 + index, "members", {})) as typeof result
      }
      expect(
        result.sessions?.filter((session) => session.name === NAME && session.transport_state === "connected"),
      ).toHaveLength(1)
    }

    const members = await callLaunchToolUntil<{
      sessions?: Array<{
        name?: string
        member_id?: string
        launch_id?: string
        transport_pids?: number[]
      }>
    }>(
      launchAdapters[0]!,
      20,
      "members",
      {},
      (result) =>
        (result.sessions?.find((session) => session.name === NAME)?.transport_pids?.length ?? 0) ===
        launchAdapters.length,
      "same-launch member transport_pids convergence",
    )
    const member = members.sessions?.find((session) => session.name === NAME)
    expect(member).toMatchObject({
      launch_id: `${launchId}::${encodeURIComponent(NAME)}`,
      registration: { source: "durable-launch", state: "registered" },
    })
    expect(member?.member_id).toEqual(expect.any(String))
    const initialMemberId = member!.member_id!
    expect(member?.transport_pids?.toSorted((a, b) => a - b)).toEqual(
      launchAdapters.map(({ child }) => child.pid!).toSorted((a, b) => a - b),
    )
    const health = (await callLaunchToolWhenRegistered(launchAdapters[1]!, 19, "health", {})) as {
      members?: Array<{
        name?: string
        member_id?: string
        launch_id?: string
        launch_parent_pid?: number
        transport_pids?: number[]
      }>
    }
    expect(health.members?.find((session) => session.name === NAME)).toMatchObject({
      member_id: initialMemberId,
      launch_id: `${launchId}::${encodeURIComponent(NAME)}`,
      launch_parent_pid: process.pid,
      transport_pids: expect.arrayContaining(launchAdapters.map(({ child }) => child.pid!)),
    })

    const sent = (await callLaunchTool(launchAdapters[0]!, 21, "send", {
      to: NAME,
      message: "same-launch fan-in request",
      type: "request",
      request: true,
    })) as { id?: string }
    expect(sent.id).toEqual(expect.any(String))
    const [pending, fetched] = (await Promise.all([
      callLaunchTool(launchAdapters[1]!, 22, "pending", { owner: NAME }),
      callLaunchToolWhenRegistered(launchAdapters[2]!, 23, "fetch", { ids: [sent.id], limit: 50 }),
    ])) as [{ pending?: Array<{ request_id?: string }> }, { events?: Array<{ id?: string; content?: string }> }]
    expect(pending.pending?.some((request) => request.request_id === sent.id)).toBe(true)
    expect(
      fetched.events?.some((event) => event.id === sent.id && event.content === "same-launch fan-in request"),
    ).toBe(true)

    // A one-shot CLI inherits the managed launch environment in native Codex,
    // but it is not a member transport and cannot claim the persona as its
    // sender. Sending and then exiting must not claim, evict, or announce
    // departure for the logical launch that owns the live MCP adapters.
    const cli = spawn(BUN_BIN, [CLI, "send", NAME, "one-shot same-name query", "--type", "query"], {
      cwd: tmpDir,
      env: {
        ...BASE_ENV,
        TRIBE_SOCKET: socketPath,
        TRIBE_NAME: NAME,
        TRIBE_TAKEOVER: "1",
        TRIBE_LAUNCH_ID: launchId,
        HAB_ID_TOKEN: launchToken(launchId, NAME),
        TRIBE_NO_AUTOSTART: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let cliStderr = ""
    cli.stderr.on("data", (chunk: Buffer | string) => {
      cliStderr += chunk.toString()
    })
    await once(cli, "exit")
    expect(cli.exitCode, cliStderr).toBe(0)
    expect(launchAdapters.map(({ child }) => child.exitCode)).toEqual([null, null, null])
    const afterCli = await Promise.all(
      launchAdapters.map((adapter, index) => callLaunchToolWhenRegistered(adapter, 50 + index, "members", {})),
    )
    for (const result of afterCli as Array<{
      sessions?: Array<{ name?: string; member_id?: string; launch_id?: string; transport_pids?: number[] }>
    }>) {
      expect(result.sessions?.find((session) => session.name === NAME)).toMatchObject({
        member_id: initialMemberId,
        launch_id: `${launchId}::${encodeURIComponent(NAME)}`,
        transport_pids: expect.arrayContaining(launchAdapters.map(({ child }) => child.pid!)),
      })
    }
    expect(readFileSync(join(tmpDir, "activity.jsonl"), "utf8")).not.toContain(`${NAME} left`)

    const lifecycleRowsBefore = readLifecycleRows(dbPath)
    const cliJoin = await runCli(["join", NAME, "--domain", "test-lean", "--delivery", "pull", "--json"], {
      ...BASE_ENV,
      TRIBE_SOCKET: socketPath,
      TRIBE_NAME: NAME,
      TRIBE_TAKEOVER: "1",
      TRIBE_LAUNCH_ID: launchId,
      HAB_ID_TOKEN: launchToken(launchId),
      TRIBE_NO_AUTOSTART: "1",
    })
    expect(cliJoin.exitCode, cliJoin.stderr).toBe(0)
    expect(JSON.parse(cliJoin.stdout)).toMatchObject({
      joined: true,
      observed: true,
      name: NAME,
      memberId: initialMemberId,
    })
    expect(launchAdapters.map(({ child }) => child.exitCode)).toEqual([null, null, null])
    expect(readLifecycleRows(dbPath)).toEqual(lifecycleRowsBefore)

    // Replacing one transport inside the same provider launch retains the
    // logical member and restores the three-transport diagnostic set.
    launchAdapters[1]!.child.kill("SIGTERM")
    await once(launchAdapters[1]!.child, "exit")
    const replacement = await spawnLaunchAdapter(socketPath, "launch-adapter-2b.log", launchId)
    launchAdapters[1] = replacement
    const afterReconnect = await callLaunchToolUntil<{
      sessions?: Array<{ name?: string; member_id?: string; launch_id?: string; transport_pids?: number[] }>
    }>(
      replacement,
      24,
      "members",
      {},
      (result) =>
        (result.sessions?.find((session) => session.name === NAME)?.transport_pids?.length ?? 0) ===
        launchAdapters.length,
      "post-replace member transport_pids convergence",
    )
    expect(afterReconnect.sessions?.find((session) => session.name === NAME)).toMatchObject({
      member_id: initialMemberId,
      launch_id: `${launchId}::${encodeURIComponent(NAME)}`,
      transport_pids: expect.arrayContaining(launchAdapters.map(({ child }) => child.pid!)),
    })

    // A direct adapter has no host supervisor that can replace it. After the
    // daemon generation changes, all three transports must re-register in
    // process and preserve the persisted logical member.
    daemonProc.kill("SIGTERM")
    await once(daemonProc, "exit")
    await waitForCondition(() => !existsSync(socketPath), "old daemon socket removal")
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath, "restarted daemon socket")
    // Each adapter reconnects and re-registers with the fresh daemon
    // independently; Promise.all resolves each leg on its OWN transport_pids
    // convergence, not merely on that adapter's own call succeeding, so a
    // slower sibling can never be observed as still-missing.
    const afterDaemonRestart = await Promise.all(
      launchAdapters.map((adapter, index) =>
        callLaunchToolUntil<{
          sessions?: Array<{ name?: string; member_id?: string; launch_id?: string; transport_pids?: number[] }>
        }>(
          adapter,
          30 + index,
          "members",
          {},
          (result) =>
            (result.sessions?.find((session) => session.name === NAME)?.transport_pids?.length ?? 0) ===
            launchAdapters.length,
          `post-restart member transport_pids convergence (adapter ${index + 1})`,
        ),
      ),
    )
    expect(launchAdapters.map(({ child }) => child.exitCode)).toEqual([null, null, null])
    for (const result of afterDaemonRestart as Array<{
      sessions?: Array<{ name?: string; member_id?: string; launch_id?: string; transport_pids?: number[] }>
    }>) {
      expect(result.sessions?.filter((session) => session.name === NAME)).toHaveLength(1)
      expect(result.sessions?.find((session) => session.name === NAME)).toMatchObject({
        member_id: initialMemberId,
        launch_id: `${launchId}::${encodeURIComponent(NAME)}`,
        transport_pids: expect.arrayContaining(launchAdapters.map(({ child }) => child.pid!)),
      })
    }

    // A different provider launch must fail loud without takeover.
    const refused = await spawnLaunchAdapter(socketPath, "launch-b-refused.log", "provider-launch-b", {
      takeover: false,
    })
    writeJson(refused.child, callToolPayload(40, "members", {}))
    await waitForCondition(() => refused.child.exitCode !== null, "different launch refusal exit")
    expect(refused.child.exitCode).toBe(2)
    expect(readFileSync(refused.logPath, "utf8")).toContain(`Name "${NAME}" is already taken by live pid`)

    // A deliberate new launch with takeover supersedes the whole old launch
    // as one set, leaving no suffixed or -dead- session rows. Like every
    // managed launch it carries its own verified token: a claimed registration
    // never displaces a managed holder (25074 3b).
    const successor = await spawnLaunchAdapter(socketPath, "launch-b-successor.log", "provider-launch-b")
    const successorMembers = (await callLaunchToolWhenRegistered(successor, 41, "members", {})) as {
      sessions?: Array<{ name?: string; member_id?: string; launch_id?: string; transport_pids?: number[] }>
    }
    await waitForCondition(
      () => launchAdapters.every(({ child }) => child.exitCode !== null),
      "superseded launch adapters to exit",
    )
    expect(successorMembers.sessions?.filter((session) => session.name === NAME)).toEqual([
      expect.objectContaining({
        launch_id: `provider-launch-b::${encodeURIComponent(NAME)}`,
        transport_pids: [successor.child.pid],
      }),
    ])
    expect(successorMembers.sessions?.find((session) => session.name === NAME)?.member_id).not.toBe(initialMemberId)
    const db = openDatabase(dbPath)
    const rows = db.prepare("SELECT name FROM sessions ORDER BY name").all() as Array<{ name: string }>
    db.close()
    expect(rows).toEqual([{ name: NAME }])

    // Replacing or reconnecting an adapter from the displaced launch must not
    // replay the launch's inherited takeover bit. The launch already consumed
    // that authority before the daemon restart above; each fresh transport
    // now fails closed while the deliberate successor remains authoritative.
    for (let attempt = 0; attempt < 2; attempt++) {
      const replay = await spawnLaunchAdapter(socketPath, `displaced-launch-replay-${attempt + 1}.log`, launchId)
      writeJson(replay.child, callToolPayload(42 + attempt, "members", {}))
      await waitForCondition(() => replay.child.exitCode !== null, `displaced launch replay ${attempt + 1} exit`)
      expect(replay.child.exitCode, readFileSync(replay.logPath, "utf8")).toBe(2)
      expect(successor.child.exitCode).toBeNull()

      const current = (await callLaunchTool(successor, 44 + attempt, "members", {})) as {
        sessions?: Array<{ name?: string; launch_id?: string; transport_pids?: number[] }>
      }
      expect(current.sessions?.filter((session) => session.name === NAME)).toEqual([
        expect.objectContaining({
          launch_id: `provider-launch-b::${encodeURIComponent(NAME)}`,
          transport_pids: [successor.child.pid],
        }),
      ])
    }

    const finalDaemonLog = readFileSync(join(tmpDir, "daemon.log"), "utf8")
    expect(finalDaemonLog.match(/takeover: superseding live holder/g)).toHaveLength(1)
    // Heaviest journey: it drives a daemon restart + three transport re-execs +
    // respawns + a cross-launch takeover, each gated on real subprocess timing.
  }, 180_000)

  it("fans three plugin-supervised MCP transports from one native provider without closing stdio", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    daemonProc = spawnDaemon(socketPath, dbPath)
    await waitForDaemonSocket(daemonProc, socketPath)

    const launchId = "plugin-supervised-provider-launch"
    const first = await spawnLaunchAdapter(socketPath, "plugin-adapter-1.log", launchId, {
      throughPluginSupervisor: true,
    })
    await callLaunchToolWhenRegistered(first, 2, "members", {})
    const second = await spawnLaunchAdapter(socketPath, "plugin-adapter-2.log", launchId, {
      throughPluginSupervisor: true,
    })
    await callLaunchToolWhenRegistered(second, 3, "members", {})
    const third = await spawnLaunchAdapter(socketPath, "plugin-adapter-3.log", launchId, {
      throughPluginSupervisor: true,
    })
    // This is the production topology that direct-adapter coverage misses:
    // three host-spawned plugin wrappers must stay callable as transports of
    // one launch, even though each wrapper has its own ephemeral PID. The old
    // wait here closed over ONE parsed members snapshot, so its transport_pids
    // predicate could never change value — a snapshot short of three pids
    // meant a guaranteed hang into a bare outer timeout with no diagnostics.
    // Poll the live call instead (the transport_pids convergence treatment),
    // keeping the closed-predecessor disjunction so a dying wrapper still
    // exits the wait into the loud exit-code assertion below.
    const members = await callLaunchToolUntil<{
      sessions?: Array<{
        name?: string
        launch_id?: string
        registration?: { source?: string; state?: string }
        transport_pids?: number[]
      }>
    }>(
      third,
      4,
      "members",
      {},
      (result) =>
        first.child.exitCode !== null ||
        second.child.exitCode !== null ||
        result.sessions?.find((session) => session.name === NAME)?.transport_pids?.length === 3,
      "three supervised transports or a closed predecessor",
    )
    const member = members.sessions?.find((session) => session.name === NAME)
    const logs = [first, second, third]
      .map(({ logPath }) => (existsSync(logPath) ? readFileSync(logPath, "utf8") : ""))
      .join("\n--- plugin adapter ---\n")
    expect([first.child.exitCode, second.child.exitCode, third.child.exitCode], logs).toEqual([null, null, null])
    // The test plays the native provider; the harness its supervisors declare is the test's own parent (29567).
    expect(member).toMatchObject({
      launch_id: `${launchId}::${encodeURIComponent(NAME)}`,
      registration: { source: "durable-launch", state: "registered" },
    })
    expect(member?.transport_pids).toHaveLength(3)
    expect(readFileSync(join(tmpDir, "daemon.log"), "utf8")).not.toContain(
      `takeover: superseding live holder of "${NAME}"`,
    )

    await Promise.all([callLaunchTool(first, 5, "members", {}), callLaunchTool(second, 6, "members", {})])
  }, 90_000)

  it("does not adopt a dead launch when a new provider inherits its stale launch id", async () => {
    const socketPath = join(tmpDir, "tribe.sock")
    const dbPath = join(tmpDir, "tribe.db")
    daemonProc = spawnDaemon(socketPath, dbPath)
    await waitForDaemonSocket(daemonProc, socketPath)

    const staleLaunchId = "stale-dead-provider-launch"
    const first = await spawnLaunchAdapter(socketPath, "stale-launch-1.log", staleLaunchId)
    const firstMembers = (await callLaunchToolWhenRegistered(first, 50, "members", {})) as {
      sessions?: Array<{ name?: string; member_id?: string }>
    }
    const firstMemberId = firstMembers.sessions?.find((session) => session.name === NAME)?.member_id
    expect(firstMemberId).toEqual(expect.any(String))
    first.child.kill("SIGTERM")
    await once(first.child, "exit")

    const inherited = await spawnLaunchAdapter(socketPath, "stale-launch-2.log", staleLaunchId, {
      distinctProviderParent: true,
    })
    const inheritedMembers = (await callLaunchToolWhenRegistered(inherited, 51, "members", {})) as {
      sessions?: Array<{ name?: string; member_id?: string; launch_id?: string }>
    }
    const inheritedMember = inheritedMembers.sessions?.find((session) => session.name === NAME)
    expect(inheritedMember).toMatchObject({
      launch_id: `${staleLaunchId}::${encodeURIComponent(NAME)}`,
    })
    expect(inheritedMember?.member_id).toEqual(expect.any(String))
    expect(inheritedMember?.member_id).not.toBe(firstMemberId)
  }, 120_000)

  it("delivers unacknowledged requests on push channel when a fresh seat attaches push adapter (#26969 order 1: queued while down)", async () => {
    const socketPath = join(tmpDir, "queued-while-down.sock")
    const dbPath = join(tmpDir, "queued-while-down.db")
    seedAttentionFixture(dbPath)

    const verifierPath = launchVerifier()
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)

    const launchId = "provider-launch-26969-order1"
    const adapter = await spawnLaunchAdapter(socketPath, "order1-push.log", launchId, {
      name: NAME,
      delivery: "push",
    })

    await waitForCondition(
      () =>
        channelNotifications(adapter.stdout).some((line) =>
          JSON.stringify(line).includes("please pick up the wrapper-r4 assembly"),
        ),
      "unacknowledged request delivered via native push channel on fresh register",
      { timeoutMs: 5000 },
    )
  }, 60_000)

  it("delivers unacknowledged requests on push channel when push adapter attaches after pull bootstrap (#26969 order 2: sent between pull bootstrap and push adapter)", async () => {
    const socketPath = join(tmpDir, "sent-between-bootstrap-and-push.sock")
    const dbPath = join(tmpDir, "sent-between-bootstrap-and-push.db")

    const verifierPath = launchVerifier()
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)

    const launchId = "provider-launch-26969-order2"
    // 1. Bootstrap attaches with pull delivery
    await spawnLaunchAdapter(socketPath, "order2-bootstrap.log", launchId, {
      name: NAME,
      delivery: "pull",
    })

    // 2. While bootstrap is running, send a request to NAME
    const db = openDatabase(dbPath)
    try {
      const now = Date.now()
      db.prepare(`
        INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, sender_authority)
        VALUES (?, 'request', '@chief', ?, 'direct', 'request sent between bootstrap and push adapter', ?, 'push', 'verified')
      `).run("order2-request", NAME, now)
    } finally {
      db.close()
    }

    // 3. Push adapter attaches from the same launch (launch fan-in)
    const pushAdapter = await spawnLaunchAdapter(socketPath, "order2-push.log", launchId, {
      name: NAME,
      delivery: "push",
    })

    await waitForCondition(
      () =>
        channelNotifications(pushAdapter.stdout).some((line) =>
          JSON.stringify(line).includes("request sent between bootstrap and push adapter"),
        ),
      "unacknowledged request delivered via native push channel on fan-in register",
      { timeoutMs: 5000 },
    )
  }, 60_000)

  it("delivers nudge to push connection when a session has both pull bootstrap and push connections (#26969 order 3)", async () => {
    const socketPath = join(tmpDir, "order3-pull-and-push.sock")
    const dbPath = join(tmpDir, "order3-pull-and-push.db")

    const verifierPath = launchVerifier()
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)

    const launchId = "provider-launch-26969-order3"
    const seatName = "@dev/order3"

    // 1. Connect pull bootstrap client
    const pullClient = await connectToDaemon(socketPath)
    const pullNotifications: Array<{ method: string; params?: Record<string, unknown> }> = []
    pullClient.onNotification((method, params) => {
      pullNotifications.push({ method, params })
    })

    await pullClient.call("register", {
      name: seatName,
      idToken: launchToken(launchId, seatName),
      launchId,
      launchParentPid: process.pid,
      role: "member",
      domains: ["test"],
      project: tmpDir,
      projectName: "test",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
      pid: process.pid,
      delivery: "pull",
    })

    // 2. Queue an actionable message for the seat
    const db = openDatabase(dbPath)
    try {
      const now = Date.now()
      db.prepare(`
        INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, sender_authority)
        VALUES ('order3-msg', 'request', '@chief', ?, 'direct', 'order 3 request', ?, 'push', 'verified')
      `).run(seatName, now)
    } finally {
      db.close()
    }

    // 3. Connect push client for the same session (same launchId)
    const pushClient = await connectToDaemon(socketPath)
    const pushNotifications: Array<{ method: string; params?: Record<string, unknown> }> = []
    pushClient.onNotification((method, params) => {
      pushNotifications.push({ method, params })
    })

    await pushClient.call("register", {
      name: seatName,
      idToken: launchToken(launchId, seatName),
      launchId,
      launchParentPid: process.pid,
      role: "member",
      domains: ["test"],
      project: tmpDir,
      projectName: "test",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
      pid: process.pid,
      delivery: "push",
    })

    // 4. Verify push client receives the actionable-recovery wakeup notification
    await waitForCondition(
      () => pushNotifications.some((n) => n.method === "wakeup" && n.params?.reason === "actionable-recovery"),
      "push connection receives actionable-recovery wakeup",
      { timeoutMs: 5000 },
    )

    // 5. Verify pull client did NOT receive the wakeup notification
    expect(pullNotifications.some((n) => n.method === "wakeup")).toBe(false)

    // 6. Test rename trigger for notifyWakeupForReplay: when renamed with unacked messages for the new name,
    // notifyWakeupForReplay selects the push connection and sends a wakeup, while pull connection receives none.
    const dbRename = openDatabase(dbPath)
    try {
      const now = Date.now()
      dbRename
        .prepare(`
        INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, sender_authority)
        VALUES ('order3-rename-msg', 'request', '@chief', '@dev/order3/prev', 'direct', 'rename request', ?, 'push', 'verified')
      `)
        .run(now)
    } finally {
      dbRename.close()
    }

    await pushClient.call("tribe.rename", { new_name: "@dev/order3/prev" })
    await waitForCondition(
      () =>
        pushNotifications.filter((n) => n.method === "wakeup" && n.params?.claimed_name === "@dev/order3/prev").length >
        0,
      "push connection receives wakeup after rename",
      { timeoutMs: 5000 },
    )
    expect(pullNotifications.some((n) => n.method === "wakeup")).toBe(false)

    pullClient.close()
    pushClient.close()
  }, 60_000)

  it("a session that reconnects after a daemon restart still reads what it was sent before it (#48599)", async () => {
    const socketPath = join(tmpDir, "restart-unread.sock")
    const dbPath = join(tmpDir, "restart-unread.db")
    const identityVerifier = launchVerifier()
    const launchId = "provider-launch-48599"
    const seatName = "@dev/restart"
    const connectSeat = async (): Promise<DaemonClient> => {
      const client = await connectToDaemon(socketPath)
      await client.call("register", {
        name: seatName,
        idToken: launchToken(launchId, seatName),
        launchId,
        launchParentPid: process.pid,
        role: "member",
        domains: ["test"],
        project: tmpDir,
        projectName: "test",
        protocolVersion: TRIBE_PROTOCOL_VERSION,
        pid: process.pid,
        delivery: "push",
        showsText: true,
        filterMode: "focus",
      })
      return client
    }
    const read = async (client: DaemonClient): Promise<string[]> => {
      const result = mcpJsonContent(await client.call("tribe.fetch", { limit: 10 })) as {
        attention: { actionable_unread: Array<{ id: string }> }
        events: Array<{ id: string }>
      }
      return [...result.attention.actionable_unread, ...result.events].map((row) => row.id).toSorted()
    }
    const insert = (id: string, type: string, attention: 0 | 1, recipient = seatName): void => {
      const db = openDatabase(dbPath)
      try {
        db.prepare(`
          INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, sender_authority, attention_required)
          VALUES (?, ?, '@chief', ?, ?, ?, ?, 'push', 'verified', ?)
        `).run(id, type, recipient, recipient === "*" ? "broadcast" : "direct", id, Date.now(), attention)
      } finally {
        db.close()
      }
    }

    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier })
    await waitForDaemonSocket(daemonProc, socketPath)
    const before = await connectSeat()
    insert("read-before", "notify", 0)
    expect(await read(before)).toEqual(["read-before"])
    insert("unread-answer", "response", 1)
    insert("unread-notify", "notify", 0)
    insert("unread-to-all", "notify", 1, "*")
    before.close()
    await stopChild(daemonProc, "daemon")

    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier })
    await waitForDaemonSocket(daemonProc, socketPath)
    const after = await connectSeat()
    await after.call("tribe.send", { to: "@chief", type: "notify", message: "the seat acts before it reads" })
    expect(await read(after)).toEqual(["unread-answer", "unread-notify", "unread-to-all"])
    expect(await read(after)).toEqual([])
    after.close()
  }, 60_000)

  it("does not send wakeup when a session has only pull connections (#26969 order 4: no-push-connection no-op)", async () => {
    const socketPath = join(tmpDir, "order4-pull-only.sock")
    const dbPath = join(tmpDir, "order4-pull-only.db")

    const verifierPath = launchVerifier()
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: verifierPath })
    await waitForDaemonSocket(daemonProc, socketPath)

    const launchId = "provider-launch-26969-order4"
    const seatName = "@dev/order4"

    // 1. Queue an actionable message for the seat
    const db = openDatabase(dbPath)
    try {
      const now = Date.now()
      db.prepare(`
        INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, sender_authority)
        VALUES ('order4-msg', 'request', '@chief', ?, 'direct', 'order 4 request', ?, 'push', 'verified')
      `).run(seatName, now)
      db.prepare(`
        INSERT INTO messages (id, type, sender, recipient, kind, content, ts, delivery, sender_authority)
        VALUES ('order4-rename-msg', 'request', '@chief', '@dev/order4/prev', 'direct', 'rename request', ?, 'push', 'verified')
      `).run(now)
    } finally {
      db.close()
    }

    // 2. Connect pull-only client
    const pullClient = await connectToDaemon(socketPath)
    const pullNotifications: Array<{ method: string; params?: Record<string, unknown> }> = []
    pullClient.onNotification((method, params) => {
      pullNotifications.push({ method, params })
    })

    await pullClient.call("register", {
      name: seatName,
      idToken: launchToken(launchId, seatName),
      launchId,
      launchParentPid: process.pid,
      role: "member",
      domains: ["test"],
      project: tmpDir,
      projectName: "test",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
      pid: process.pid,
      delivery: "pull",
    })

    // 3. Rename with pull delivery — notifyWakeupForReplay is called but has no push connection
    await pullClient.call("tribe.rename", { new_name: "@dev/order4/prev" })

    // Give any event loop turns a moment to execute
    await new Promise((resolveTick) => setTimeout(resolveTick, 250))

    // Pull client received no wakeup notifications (no-op)
    expect(pullNotifications.some((n) => n.method === "wakeup")).toBe(false)

    pullClient.close()
  }, 60_000)

  // #43642: senders of one service queue on a host lock for its name (service-send.ts). Against the real daemon's name
  // rule, eight at once all deliver and none is refused. Not the red row: a fast test daemon frees each name within the
  // client's retries; production clashed when a slow daemon (cli_health 2.6 s at 07:28:53 PST) stretched the holder's
  // time past them. service-send.test.ts's held-name row is the red one.
  it("many senders of one service at once all deliver, and the daemon refuses none of them (#43642)", async () => {
    const socketPath = join(tmpDir, "service-overlap.sock")
    const dbPath = join(tmpDir, "service-overlap.db")
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)
    const recipient = await connectToDaemon(socketPath)
    try {
      await recipient.call("register", {
        name: "@dev/hallo",
        idToken: launchToken("overlap-recipient", "@dev/hallo"),
        launchId: "overlap-recipient",
        launchParentPid: process.pid,
        role: "member",
        domains: ["test"],
        project: tmpDir,
        projectName: "test",
        protocolVersion: TRIBE_PROTOCOL_VERSION,
        pid: process.pid,
        delivery: "pull",
      })
      const env = { HAB_ID_TOKEN: launchToken("yrd-hightea:overlap", "yrd-hightea", "service") }
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          tribeDaemonCalls(`overlap-${String(index)}`, { socketPath, deadlineMs: 15_000, env }).sendAs({
            to: "@dev/hallo",
            message: `overlap ${String(index)}`,
            type: "notify",
          }),
        ),
      )
      expect(
        outcomes.map((outcome) => outcome.kind),
        JSON.stringify(outcomes),
      ).toEqual(Array(8).fill("ok"))
      const db = openDatabase(dbPath)
      try {
        const rows = db.prepare("SELECT content FROM messages WHERE content LIKE 'overlap %'").all() as {
          content: string
        }[]
        expect(rows.map((row) => row.content).sort()).toEqual(
          Array.from({ length: 8 }, (_, index) => `overlap ${String(index)}`),
        )
      } finally {
        db.close()
      }
      expect(readFileSync(join(tmpDir, "daemon.log"), "utf8")).not.toMatch(/NameConflict on register: "yrd-hightea"/)
    } finally {
      recipient.close()
    }
  }, 60_000)

  // #43642 acceptance row 1: the two real callers due in one round. The submitter notifier (yrd-notify: one connection,
  // registered once, sends, then leaves) holds the service name "yrd-hightea" while the release outbox's approval read
  // (the `tribe fetch --ids` CLI under the same service token) starts. At 07:28:53 PST that read failed with 'managed
  // Tribe bootstrap failed after 3 attempts: Name "yrd-hightea" is already taken'; now it waits for the notifier's
  // leave and reads.
  it("the release approval read and a submitter notification due together both complete as yrd-hightea (#43642)", async () => {
    const socketPath = join(tmpDir, "release-round.sock")
    const dbPath = join(tmpDir, "release-round.db")
    daemonProc = spawnDaemon(socketPath, dbPath, { identityVerifier: launchVerifier() })
    await waitForDaemonSocket(daemonProc, socketPath)
    const recipient = await connectToDaemon(socketPath)
    const serviceToken = launchToken("yrd-hightea:release-round", "yrd-hightea", "service")
    let notifier: DaemonClient | undefined
    try {
      await recipient.call("register", {
        name: "@dev/hallo",
        idToken: launchToken("release-round-recipient", "@dev/hallo"),
        launchId: "release-round-recipient",
        launchParentPid: process.pid,
        role: "member",
        domains: ["test"],
        project: tmpDir,
        projectName: "test",
        protocolVersion: TRIBE_PROTOCOL_VERSION,
        pid: process.pid,
        delivery: "pull",
      })
      const ask = mcpJsonContent(
        await recipient.call("tribe.send", { to: "@dev/hallo", message: "release approval ask", type: "request" }),
      ) as { id?: string }
      expect(typeof ask.id).toBe("string")

      notifier = await connectToDaemon(socketPath)
      const sender = launchSender("yrd-notify", { HAB_ID_TOKEN: serviceToken })
      expect(await registerLaunchSender(notifier, sender, { producer: "yrd-notify", socketPath })).toBe("yrd-hightea")
      const readStarted = Date.now()
      const approvalRead = runCli(
        ["fetch", "--ids", String(ask.id), "--json"],
        { ...BASE_ENV, TRIBE_SOCKET: socketPath },
        { idToken: serviceToken },
      )
      // Hold the name well past the CLI's own three register attempts, as the slow daemon did at 07:28.
      await Bun.sleep(1_500)
      await notifier.call("tribe.send", { to: "@dev/hallo", message: "submitter verdict", type: "notify" })
      await releaseLaunchSender(notifier, sender)
      notifier.close()
      notifier = undefined

      const read = await approvalRead
      expect(read.exitCode, `${read.stderr}\n${read.stdout}`).toBe(0)
      expect(read.stdout).toContain(String(ask.id))
      expect(Date.now() - readStarted).toBeGreaterThanOrEqual(1_400)
      const db = openDatabase(dbPath)
      try {
        const verdicts = db.prepare("SELECT sender FROM messages WHERE content = 'submitter verdict'").all() as {
          sender: string
        }[]
        expect(verdicts).toEqual([{ sender: "yrd-hightea" }])
      } finally {
        db.close()
      }
      expect(readFileSync(join(tmpDir, "daemon.log"), "utf8")).not.toMatch(/NameConflict on register: "yrd-hightea"/)
    } finally {
      notifier?.close()
      recipient.close()
    }
  }, 60_000)
})
