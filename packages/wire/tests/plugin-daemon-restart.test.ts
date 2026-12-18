/**
 * 21416 — literal host-plugin recovery across the daemon's real
 * close/unlink/fresh-bind SIGHUP path.
 *
 * Production safety: every process is pointed at a temporary socket/database,
 * plugins are disabled, and no production daemon is signalled.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { connectToDaemon, isDaemonCallTimeoutError, type DaemonClient } from "../src/client.ts"
import { deriveTribePersonaLaunchIdentity, formatInstanceId } from "../src/lib/persona-launch-identity.ts"
import { RELOAD_REJOIN_MAX_MS, RELOAD_SLOT_MS } from "../src/lib/reload-pacing.ts"
import { REEXEC_BACKOFF_BASE_MS, REEXEC_BACKOFF_MAX_MS } from "../../../plugins/claude/supervisor-policy.ts"
import { TRIBE_PROTOCOL_VERSION } from "../src/lib/socket.ts"
import { launchEnvironment, launchToken, writeClaimsVerifier, writeContradictsVerifier } from "./launch-token.ts"
import { assertSingleStatement } from "@bearly/sqlite"

const HERE = dirname(fileURLToPath(import.meta.url))
const DAEMON = resolve(HERE, "../../daemon/src/daemon.ts")
const PLUGIN_SERVER = resolve(HERE, "../../../plugins/claude/server.ts")
const STDIO_ADAPTER = resolve(HERE, "../src/stdio-adapter.ts")
const BUN_BIN = process.versions.bun ? process.execPath : "bun"
const PERSONA = "@agent/restart-test"
// 7443489 ("fix(tribe): derive seat identity from persona", 2026-08-07) made
// every named launch's reported launch_id the composite
// `providerLaunchId::encodeURIComponent(persona)` (persona-launch-identity.ts)
// — one provider launch can host more than one named seat, so the bare
// provider launch id alone is no longer unique per seat. This file's
// assertions predate that commit by a day and were never revisited
// (@km/tribe/ci-green-round3). Deriving expected ids through the same
// canonical function the production code uses (rather than hand-encoding a
// string here) is what persona-launch-identity.ts's own docstring asks every
// consumer to do.
const personaLaunchId = (providerLaunchId: string, persona: string = PERSONA) =>
  deriveTribePersonaLaunchIdentity(persona, providerLaunchId).providerLaunchKey

type JsonObject = Record<string, unknown>
type Member = {
  member_id?: string
  name?: string
  delivery?: "push" | "pull"
  launch_id?: string
  transport_pids?: number[]
  transport_state?: "connected" | "disconnected"
  owner_state?: "live" | "dead" | "unknown"
  transport_reason?: string
  adapter_exit_record?: string
  foreign_transport?: { name?: string; launch_id?: string; pid?: number }
}
type MembershipDiscrepancy = {
  status?: "degraded"
  connected_durable_launches?: number
  known_durable_launches?: number
  expected_count?: number
  roster_loaded_at?: number
  missing_count?: number
  missing?: Array<{
    member_id?: string
    name?: string
    launch_id?: string
    state?: "missing-transport" | "never-registered" | "foreign-identity-transport"
    foreign_transport?: { name?: string; launch_id?: string; pid?: number }
  }>
  meaning?: string
}
type ToolJson = {
  sessions?: Member[]
  transport_wedges?: Array<Record<string, unknown>>
  anonymous_disconnected?: number
  membership_discrepancy?: MembershipDiscrepancy
  joined?: boolean
  name?: string
  delivery?: "push" | "pull"
  id?: string
  sent?: boolean
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolveTick) => setTimeout(resolveTick, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/**
 * How long every seat may take to re-exec after a daemon generation change. Seats no longer re-exec at once: each waits
 * for its rank's slot (25663), so the last of `seats` goes within seats × RELOAD_SLOT_MS, plus its own rejoin — the
 * module's own slowest measured rejoin, not a smaller literal that a CI-loaded rejoin can outrun.
 */
function pacedRestartBudgetMs(seats: number): number {
  return seats * RELOAD_SLOT_MS + RELOAD_REJOIN_MAX_MS
}

/**
 * How long the wrapper can take to bring back its adapter after the n-th consecutive crash. Its backoff is decorrelated
 * jitter (25663), which can triple the previous delay each time up to the cap, plus the new adapter's own rejoin. The
 * wait ends as soon as the adapter is back, so this bounds only the rare long draw.
 */
function reexecRecoveryBudgetMs(consecutiveReexecs: number): number {
  return Math.min(REEXEC_BACKOFF_MAX_MS, REEXEC_BACKOFF_BASE_MS * 3 ** consecutiveReexecs) + 5_000
}

function collectJsonLines(child: ChildProcessWithoutNullStreams): JsonObject[] {
  const lines: JsonObject[] = []
  let carry = ""
  child.stdout.on("data", (chunk: Buffer | string) => {
    const parts = (carry + chunk.toString()).split(/\r?\n/u)
    carry = parts.pop() ?? ""
    for (const line of parts) {
      try {
        lines.push(JSON.parse(line) as JsonObject)
      } catch {
        /* diagnostics never count as MCP frames */
      }
    }
  })
  return lines
}

function writeJson(child: ChildProcessWithoutNullStreams, payload: JsonObject): void {
  child.stdin.write(`${JSON.stringify(payload)}\n`)
}

function initializePayload(id: number): JsonObject {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "tribe-restart-test", version: "0" },
    },
  }
}

function callToolPayload(id: number, name: string, args: JsonObject): JsonObject {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
}

function parseToolJson(result: unknown): ToolJson {
  const content = (result as { content?: Array<{ text?: string }> } | undefined)?.content
  const text = content?.[0]?.text
  return typeof text === "string" ? (JSON.parse(text) as ToolJson) : {}
}

function mcpToolJson(lines: JsonObject[], id: number): ToolJson {
  return parseToolJson(lines.find((line) => line.id === id)?.result)
}

/**
 * The per-call budget for assertions taken after attribution. The one second below exists to fail
 * fast on an unresponsive socket while attributing a generation; an assertion over a live daemon
 * needs the settle window to own the bound instead (25236). This is a POLICY choice — one third of
 * `waitFor`'s 15 s window, so several polls can fit — not a measured daemon bound.
 */
const SETTLE_CALL_TIMEOUT_MS = 5_000

/**
 * One roster read inside a settle wait. A daemon-call timeout means "not answered yet", never a
 * failed assertion: the wait owns the bound, so a single slow reply must not abort it (25236).
 */
async function readRosterOrPending(client: DaemonClient): Promise<ToolJson | undefined> {
  try {
    return await readRosterSettled(client)
  } catch (error) {
    if (isDaemonCallTimeoutError(error)) return undefined
    throw error
  }
}

/** A roster read that asserts, not waits: it takes the settled budget and surfaces every failure. */
async function readRosterSettled(client: DaemonClient): Promise<ToolJson> {
  return parseToolJson(await client.call("tribe.members", { all: true }, { timeoutMs: SETTLE_CALL_TIMEOUT_MS }))
}

async function connectToGeneration(
  socketPath: string,
  predicate: (pid: number) => boolean = () => true,
): Promise<{ client: DaemonClient; pid: number }> {
  let lastError: unknown
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    let probe: DaemonClient | undefined
    try {
      probe = await connectToDaemon(socketPath, { callTimeoutMs: 1_000 })
      const status = (await probe.call("cli_daemon")) as { pid: number }
      if (predicate(status.pid)) return { client: probe, pid: status.pid }
      probe.close()
    } catch (error) {
      lastError = error
      probe?.close()
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 50))
  }
  throw new Error(`timed out connecting to expected daemon generation: ${String(lastError)}`)
}

// 25236: on a loaded runner a roster read can outlive a bounded call. That is the condition the wait
// is waiting on, not a failed assertion, so the read must be retried and the wait must still settle.
it("a roster read that times out is retried inside the settle wait (25236)", async () => {
  let calls = 0
  const budgets: Array<number | undefined> = []
  const client = {
    call: async (_method: string, _params: unknown, opts?: { timeoutMs?: number }) => {
      calls += 1
      budgets.push(opts?.timeoutMs)
      if (calls === 1) {
        throw Object.assign(new Error("Request tribe.members timed out after 1000ms"), {
          name: "DaemonCallTimeoutError",
          code: "TRIBE_DAEMON_CALL_TIMEOUT",
        })
      }
      return { content: [{ text: JSON.stringify({ sessions: [{ name: "@agent/settled" }] }) }] }
    },
  } as unknown as DaemonClient
  await waitFor(async () => (await readRosterOrPending(client)) !== undefined, "roster after a timed-out read", 1_000)
  expect(calls).toBe(2)
  // The settle budget travels with every read, so the probe's one second never bounds an assertion.
  expect(budgets).toEqual([SETTLE_CALL_TIMEOUT_MS, SETTLE_CALL_TIMEOUT_MS])
  // A non-timeout error is still a failure: only the bounded-call condition is retried.
  await expect(
    readRosterOrPending({
      call: async () => {
        throw new Error("daemon refused the request")
      },
    } as unknown as DaemonClient),
  ).rejects.toThrow("daemon refused the request")
})

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function terminateTestProcess(pid: number): Promise<void> {
  if (!pidExists(pid)) return
  try {
    process.kill(pid, "SIGTERM")
  } catch {
    return
  }
  try {
    await waitFor(() => !pidExists(pid), `test process ${pid} exit`, 2_000)
    return
  } catch {
    if (!pidExists(pid)) return
  }
  process.kill(pid, "SIGKILL")
  await waitFor(() => !pidExists(pid), `test process ${pid} forced exit`, 2_000)
}

async function waitForSameRootReload(
  dbPath: string,
  persona: string,
  occurrence: number,
  timeoutMs = 15_000,
): Promise<void> {
  // Membership can reconnect before pacing finishes. Observe the daemon's
  // actual decision for each generation before asserting that the PID stays.
  const db = new Database(dbPath, { readonly: true })
  try {
    const decisions = db.query<{ n: number }, [string]>(
      assertSingleStatement(
        "SELECT count(*) AS n FROM messages WHERE type = 'event.adapter_reload_decision' " +
          "AND json_extract(content, '$.self') = ? AND json_extract(content, '$.decision') = 'no-reexec' " +
          "AND json_extract(content, '$.daemonRoot') = json_extract(content, '$.selfRoot')",
      ),
    )
    await waitFor(
      () => (decisions.get(persona)?.n ?? 0) >= occurrence,
      `${persona} same-root reload decision ${occurrence}`,
      timeoutMs,
    ).catch((error: unknown) => {
      const events = db.query("SELECT content FROM messages WHERE type = 'event.adapter_reload_decision'").all()
      throw new Error(`${String(error)}; observed decisions: ${JSON.stringify(events)}`, { cause: error })
    })
  } finally {
    db.close()
  }
}

describe("Claude plugin daemon-restart self-heal", () => {
  let tmpDir: string
  let socketPath: string
  const plugins = new Set<ChildProcessWithoutNullStreams>()
  const daemonPids = new Set<number>()
  const adapterPids = new Set<number>()

  function spawnTestDaemon(
    dbPath: string,
    logPath: string,
    extraEnv: Record<string, string> = {},
    opts: { identityVerifier?: string } = {},
  ): ChildProcessWithoutNullStreams {
    const verifierArgs = opts.identityVerifier === undefined ? [] : ["--identity-verifier", opts.identityVerifier]
    const daemonArgs = [DAEMON, "--socket", socketPath, "--db", dbPath, "--foreground", "--no-lore", ...verifierArgs]
    const child = spawn(BUN_BIN, daemonArgs, {
      cwd: tmpDir,
      env: {
        ...process.env,
        HAB_SESSION_HABITAT_ROOT: "",
        TRIBE_EXPECTED_MEMBERS_FILE: "",
        TRIBE_EXPECTED_MEMBERS: "",
        AG_HOST_SESSION_STATE_DIR: "",
        TRIBE_NO_PLUGINS: "1",
        TRIBE_NO_AUTORELOAD: "1",
        DEBUG_LOG: logPath,
        LOG_FILE: logPath,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    child.stdout.resume()
    child.stderr.resume()
    if (child.pid) daemonPids.add(child.pid)
    return child
  }

  function spawnTestPlugin(opts: {
    dbPath: string
    logPath: string
    name: string
    launchId: string
    claudeSessionId?: string
    /** The launch's identity token, in place of launchEnvironment's; the daemon's verifier judges it. */
    idToken?: string
    /**
     * The harness PID the launch declares. A managed launch's harness starts the provider, which starts the plugin
     * (29567), so a plugin this test spawns directly names the test's own parent: the test plays the provider.
     */
    providerParentPid?: string
    /** Spawn through a harness that declares itself and a provider under it, as `ag code` and its provider do. */
    providerShim?: boolean
    launchStateDir?: string
    delivery: "push" | "pull"
    requireJoin: boolean
  }): ChildProcessWithoutNullStreams {
    const pluginArgv = [PLUGIN_SERVER, "--socket", socketPath, "--name", opts.name]
    // The harness declares itself and starts a provider hop, which starts the plugin: the declared PID is the
    // plugin's grandparent, as on every live seat (29567). Each hop forwards stop signals and its child's exit.
    const providerShim = `
const argv = JSON.parse(process.env.TRIBE_TEST_PLUGIN_ARGV ?? "[]")
const harness = process.env.TRIBE_TEST_PROVIDER_HOP !== "1"
const env = { ...process.env }
if (harness) {
  env.TRIBE_PLUGIN_PROVIDER_PARENT_PID = String(process.pid)
  env.TRIBE_TEST_PROVIDER_HOP = "1"
} else {
  delete env.TRIBE_TEST_PROVIDER_HOP
  delete env.TRIBE_TEST_PROVIDER_SHIM
}
const child = Bun.spawn(harness ? [process.execPath, "-e", process.env.TRIBE_TEST_PROVIDER_SHIM ?? ""] : argv, {
  env,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
})
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal))
process.exit(await child.exited)
`
    const child = spawn(BUN_BIN, opts.providerShim === true ? ["-e", providerShim] : pluginArgv, {
      cwd: tmpDir,
      env: {
        ...process.env,
        ...(opts.providerShim === true
          ? { TRIBE_TEST_PLUGIN_ARGV: JSON.stringify([BUN_BIN, ...pluginArgv]), TRIBE_TEST_PROVIDER_SHIM: providerShim }
          : {}),
        TRIBE_DB: opts.dbPath,
        TRIBE_DELIVERY: opts.delivery,
        ...(opts.delivery === "pull" ? { TRIBE_PULL_TRANSPORT: "mcp" } : {}),
        // Explicit both ways: a seat running this test exports TRIBE_REQUIRE_JOIN=0, which would join a require-join
        // fixture at register and report push before any tribe.join.
        TRIBE_REQUIRE_JOIN: opts.requireJoin ? "1" : "0",
        TRIBE_TAKEOVER: "1",
        ...launchEnvironment(opts.launchId),
        // This fixture supplies its own legacy token, never the runner's preferred file.
        HAB_ID_TOKEN_FILE: "",
        ...(opts.claudeSessionId === undefined ? {} : { CLAUDE_SESSION_ID: opts.claudeSessionId }),
        ...(opts.idToken === undefined ? {} : { HAB_ID_TOKEN: opts.idToken }),
        ...(opts.launchStateDir === undefined
          ? { AG_HOST_SESSION_STATE_DIR: "" }
          : { AG_HOST_SESSION_STATE_DIR: opts.launchStateDir }),
        TRIBE_PLUGIN_ADAPTER_CHILD: "",
        ...(opts.providerParentPid === undefined
          ? { TRIBE_PLUGIN_PROVIDER_PARENT_PID: "" }
          : { TRIBE_PLUGIN_PROVIDER_PARENT_PID: opts.providerParentPid }),
        TRIBE_NO_PLUGINS: "1",
        TRIBE_NO_AUTORELOAD: "1",
        DEBUG_LOG: opts.logPath,
        LOG_FILE: opts.logPath,
        LOG_LEVEL: "info",
      },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    plugins.add(child)
    return child
  }

  /**
   * @failure A decided managed-persona refusal exits the adapter, but the stable wrapper retries it forever.
   * @level l1
   * @consumer 26524: one real wrapper and verifier daemon stop after one refusal and one health row.
   */
  it("stops after one tokenless managed-persona refusal", async () => {
    const dbPath = join(tmpDir, "tribe-tokenless-persona.db")
    const verifierPath = join(tmpDir, "verifier.ts")
    const launchStateDir = join(tmpDir, "tokenless-persona-state")
    mkdirSync(launchStateDir)
    const recordPath = join(launchStateDir, "tribe-adapter-exits.jsonl")
    writeClaimsVerifier(verifierPath, { gen: false })
    spawnTestDaemon(dbPath, join(tmpDir, "daemon-tokenless-persona.log"), {}, { identityVerifier: verifierPath })
    await waitFor(() => existsSync(socketPath), "tokenless-persona daemon socket")
    const daemon = await connectToGeneration(socketPath)
    daemonPids.add(daemon.pid)

    const plugin = spawnTestPlugin({
      dbPath,
      logPath: join(tmpDir, "adapter-tokenless-persona.log"),
      name: PERSONA,
      launchId: "tokenless-persona-launch",
      idToken: "",
      launchStateDir,
      delivery: "pull",
      requireJoin: false,
    })
    let stderr = ""
    plugin.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    writeJson(plugin, initializePayload(60))
    await waitFor(() => plugin.exitCode !== null, "tokenless-persona wrapper stop", 5_000)
    expect(plugin.exitCode).not.toBe(0)
    expect(stderr.match(/tribe stdio adapter: register refused: explicit persona/g)).toHaveLength(1)
    expect(stderr).toContain("HAB_ID_TOKEN")
    expect(stderr).not.toContain("retrying in")

    const exits = readFileSync(recordPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JsonObject)
    expect(exits).toHaveLength(1)
    expect(exits[0]).toMatchObject({ instance_id: null, decision: "stop" })
    const db = new Database(dbPath, { readonly: true })
    try {
      expect(
        db.prepare("SELECT count(*) AS n FROM messages WHERE type = 'health:identity-token-missing'").get(),
      ).toEqual({ n: 1 })
    } finally {
      db.close()
    }
    daemon.client.close()
  }, 10_000)

  /**
   * The always-restart-a..d multi-seat journey above, parameterized by a
   * declared roster (`TRIBE_EXPECTED_MEMBERS`) and by what "after restart 2"
   * should look like. restart-c is still KILLED (no departure fact, so
   * missing-transport either way); restart-d's HARNESS still closes its
   * stdin (the adapter announces the exit before closing, so it always
   * settles). Whether that settled departure for restart-d reads as a live
   * discrepancy or as history depends entirely on the declaration:
   * `expected: true` -> `missing` state `exited-not-remounted` (THE
   * regression this bead closes — an expected seat hab never remounted was
   * silently read as finished); `expected: false` -> `finished_launches`,
   * reproducing the pre-declaration reading exactly
   * (@ag/tribe/tribe-membership-projection-counts-permanent-history-as-degraded).
   */
  async function runDeclaredRosterMultiSeatJourney(opts: {
    label: string
    expectedMembersEnv: string
    assertAfterRestart2: (
      rosterAfterRestart2: ToolJson,
      identities: {
        withheld: { member_id: string; name: string; launch_id: string }
        finished: { member_id: string; name: string; launch_id: string }
      },
    ) => void
  }): Promise<void> {
    const dbPath = join(tmpDir, `tribe-${opts.label}.db`)
    const daemonLog = join(tmpDir, `daemon-${opts.label}.log`)
    spawnTestDaemon(dbPath, daemonLog, { TRIBE_EXPECTED_MEMBERS: opts.expectedMembersEnv })
    await waitFor(() => existsSync(socketPath), `${opts.label} initial daemon socket`)
    let generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)

    const personas = ["a", "b", "c", "d"].map((suffix) => `@agent/${opts.label}-${suffix}`)
    const harnesses: Array<{
      child: ChildProcessWithoutNullStreams
      persona: string
      stdout: JsonObject[]
      stderr: () => string
      logPath: string
    }> = []
    const initialMembers = new Map<string, Member>()
    try {
      // Spawn each independent provider seat only after the preceding seat
      // owns its durable membership — see the plain multi-seat journey above
      // for why merely serializing notifications still races the durable
      // name claims.
      for (const [index, persona] of personas.entries()) {
        const adapterLog = join(tmpDir, `adapter-${opts.label}-${index}.log`)
        const child = spawnTestPlugin({
          dbPath,
          logPath: adapterLog,
          name: persona,
          launchId: `${opts.label}-${index}`,
          claudeSessionId: `${opts.label}-session-${index}`,
          providerShim: true,
          delivery: "pull",
          requireJoin: false,
        })
        let stderr = ""
        child.stderr.on("data", (chunk: Buffer | string) => {
          stderr += chunk.toString()
        })
        const stdout = collectJsonLines(child)
        harnesses.push({ child, persona, stdout, stderr: () => stderr, logPath: adapterLog })
        writeJson(child, initializePayload(index + 1))
        await waitFor(() => stdout.some((line) => line.id === index + 1), `plugin initialization for ${persona}`)
        writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
        await waitFor(async () => {
          const roster = await readRosterOrPending(generation.client)
          if (roster === undefined) return false
          const rosterRows = roster.sessions ?? []
          const member = rosterRows.find(
            (session) => session.name === persona && session.transport_state === "connected",
          )
          if (member) initialMembers.set(persona, member)
          return member !== undefined
        }, `initial membership for ${persona}`)
      }
    } catch (error) {
      // Diagnostics must not mask the failure they describe: an unreadable roster is named, not thrown.
      let rosterText: string
      try {
        rosterText = JSON.stringify((await readRosterSettled(generation.client)).sessions ?? [])
      } catch (rosterError) {
        rosterText = `unreadable: ${String(rosterError)}`
      }
      const diagnostics = harnesses
        .map(({ persona, stderr, logPath }) => `${persona}: stderr=${stderr()} log=${readFileSync(logPath, "utf8")}`)
        .join("\n")
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nroster=${rosterText}\n${diagnostics}`)
    }

    let priorTransportPids = new Map(
      personas.map((persona) => [persona, initialMembers.get(persona)!.transport_pids![0]!]),
    )
    const withheldPersona = personas[2]!
    const finishedPersona = personas[3]!
    const goneBeforeRestart2 = new Set([withheldPersona, finishedPersona])
    let afterRestart2Roster: ToolJson = {}
    for (let restart = 1; restart <= 2; restart += 1) {
      const expectedPersonas = restart === 1 ? personas : personas.filter((persona) => !goneBeforeRestart2.has(persona))
      if (restart === 2) {
        const withheld = harnesses.find(({ persona }) => persona === withheldPersona)!
        await terminateTestProcess(withheld.child.pid!)
        const finished = harnesses.find(({ persona }) => persona === finishedPersona)!
        finished.child.stdin.end()
        await waitFor(() => finished.child.exitCode !== null, `harness exit for ${finishedPersona}`, 10_000)
      }

      const priorDaemonPid = generation.pid
      await generation.client.call("tribe.restart", { reason: `declared-roster multi-seat restart ${restart}` })
      generation.client.close()
      generation = await connectToGeneration(socketPath, (pid) => pid !== priorDaemonPid)
      daemonPids.add(generation.pid)

      const rejoined = new Map<string, Member>()
      await waitFor(
        async () => {
          const roster = await readRosterOrPending(generation.client)
          if (roster === undefined) return false
          const rosterRows = roster.sessions ?? []
          for (const persona of expectedPersonas) {
            const candidate = rosterRows.find(
              (session) =>
                session.name === persona &&
                session.transport_state === "connected" &&
                session.transport_pids?.length === 1 &&
                session.transport_pids[0] === priorTransportPids.get(persona),
            )
            if (candidate) rejoined.set(persona, candidate)
          }
          return rejoined.size === expectedPersonas.length
        },
        `all ${opts.label} memberships after daemon restart ${restart}`,
        pacedRestartBudgetMs(expectedPersonas.length),
      )

      await Promise.all(
        expectedPersonas.map((persona) =>
          waitForSameRootReload(dbPath, persona, restart, pacedRestartBudgetMs(expectedPersonas.length)),
        ),
      )

      // 25663 P3: each adapter read cli_status just after its own re-register, yet every one ranked itself from the
      // declared roster, so each took its roster place and no two shared a slot. Ranking on sessions[].name collided.
      const slots = expectedPersonas.map((persona) => {
        const { logPath } = harnesses.find((harness) => harness.persona === persona)!
        const lines = [...readFileSync(logPath, "utf8").matchAll(/rank \d+ of \d+ peers, slot (\d+)/gu)]
        expect(lines.length, `${persona}'s reload rank lines after restart ${restart}`).toBeGreaterThanOrEqual(restart)
        return Number(lines.at(-1)![1])
      })
      expect(slots).toEqual(expectedPersonas.map((persona) => personas.indexOf(persona)))

      for (const persona of expectedPersonas) {
        const member = rejoined.get(persona)!
        expect(member.member_id).toBe(initialMembers.get(persona)?.member_id)
        expect(member.launch_id).toBe(initialMembers.get(persona)?.launch_id)
        for (const pid of member.transport_pids ?? []) adapterPids.add(pid)
      }
      priorTransportPids = new Map(
        expectedPersonas.map((persona) => [persona, rejoined.get(persona)!.transport_pids![0]!]),
      )
      expect(
        harnesses.filter(({ persona }) => !goneBeforeRestart2.has(persona)).map(({ child }) => child.exitCode),
      ).toEqual([null, null])

      if (restart === 2) {
        afterRestart2Roster = await readRosterSettled(generation.client)
      }
    }

    opts.assertAfterRestart2(afterRestart2Roster, {
      withheld: {
        member_id: initialMembers.get(withheldPersona)!.member_id!,
        name: withheldPersona,
        launch_id: personaLaunchId(`${opts.label}-2`, withheldPersona),
      },
      finished: {
        member_id: initialMembers.get(finishedPersona)!.member_id!,
        name: finishedPersona,
        launch_id: personaLaunchId(`${opts.label}-3`, finishedPersona),
      },
    })

    const finalRoster = (await readRosterSettled(generation.client)).sessions ?? []
    expect(
      finalRoster
        .filter((session) => session.transport_state === "connected")
        .map((session) => session.name)
        .sort(),
    ).toEqual(personas.filter((persona) => !goneBeforeRestart2.has(persona)).sort())
    generation.client.close()
  }

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    // These tests stop the daemon on purpose, so this process's own client may see its connection reset; any other
    // warning still reaches the suite's console check.
    const before = console.warn
    const forward = vi.isMockFunction(before) ? before.getMockImplementation() : before.bind(console)
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      if (args.some((arg) => typeof arg === "string" && arg.includes("ECONNRESET"))) return
      forward?.(...args)
    })
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-plugin-restart-"))
    socketPath = join(tmpDir, "tribe.sock")
  })

  afterEach(async () => {
    if (existsSync(socketPath)) {
      try {
        const current = await connectToDaemon(socketPath, { callTimeoutMs: 500 })
        const status = (await current.call("cli_daemon")) as { pid?: number }
        if (typeof status.pid === "number") daemonPids.add(status.pid)
        current.close()
      } catch {
        /* no reachable daemon remains */
      }
    }
    for (const plugin of plugins) {
      const pluginPid = plugin.pid
      if (pluginPid) await terminateTestProcess(pluginPid)
    }
    for (const pid of adapterPids) await terminateTestProcess(pid)
    for (const pid of daemonPids) await terminateTestProcess(pid)
    plugins.clear()
    adapterPids.clear()
    daemonPids.clear()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("keeps host stdio and the same adapter across two same-root daemon restarts", async () => {
    const dbPath = join(tmpDir, "tribe.db")
    const daemonLog = join(tmpDir, "daemon.log")
    const adapterLog = join(tmpDir, "adapter.log")
    // C8: the existing clean restart journey did not start the real owner with
    // power-cut diagnostic tails. These are owned files; custody remains SQLite.
    const activityLog = join(tmpDir, "activity.jsonl")
    const stderrLog = join(tmpDir, "daemon-stderr.log")
    const damaged = `${JSON.stringify({ ts: 1, source: "tribe", kind: "event", session: "fixture-A" })}\n${"\u0000".repeat(32)}${JSON.stringify({ ts: 2, source: "tribe", kind: "event", session: "fixture-B" })}\n${"\u0000".repeat(32)}`
    writeFileSync(activityLog, damaged)
    writeFileSync(stderrLog, damaged)
    // 25074 3d-3: a push seat reads its own mailbox (so a tracked request reaches it) only when its token verified.
    const verifierPath = join(tmpDir, "verifier.ts")
    writeClaimsVerifier(verifierPath, { gen: false })
    spawnTestDaemon(
      dbPath,
      daemonLog,
      {
        HOME: tmpDir,
        XDG_CONFIG_HOME: tmpDir,
        XDG_DATA_HOME: tmpDir,
        XDG_STATE_HOME: tmpDir,
        TRIBE_ACTIVITY_LOG: activityLog,
        TRIBE_DAEMON_STDERR_LOG: stderrLog,
      },
      { identityVerifier: verifierPath },
    )
    await waitFor(() => existsSync(socketPath), "initial daemon socket")
    const firstDaemon = await connectToGeneration(socketPath)
    daemonPids.add(firstDaemon.pid)

    const harnessParentPid = process.ppid
    expect(harnessParentPid).not.toBe(process.pid)
    const plugin = spawnTestPlugin({
      dbPath,
      logPath: adapterLog,
      name: PERSONA,
      launchId: "restart-journey-launch",
      idToken: launchToken("restart-journey-launch", PERSONA),
      providerParentPid: String(harnessParentPid),
      delivery: "push",
      requireJoin: true,
    })
    let pluginStderr = ""
    plugin.stderr.on("data", (chunk: Buffer | string) => {
      pluginStderr += chunk.toString()
    })
    const stdout = collectJsonLines(plugin)
    writeJson(plugin, initializePayload(1))
    await waitFor(() => stdout.some((line) => line.id === 1), "plugin initialize")
    writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitFor(async () => {
      const roster = parseToolJson(await firstDaemon.client.call("tribe.members", { all: true }))
      return (
        roster.sessions?.some((session) => session.name === PERSONA && session.transport_state === "connected") ?? false
      )
    }, "initial daemon-side membership")
    writeJson(plugin, callToolPayload(10, "join", { name: PERSONA }))
    await waitFor(() => stdout.some((line) => line.id === 10), "shipping-mode explicit join")
    expect(mcpToolJson(stdout, 10)).toMatchObject({ joined: true, name: PERSONA, delivery: "push" })
    await firstDaemon.client.call("register", {
      name: "@agent/restart-sender",
      idToken: launchToken("restart-sender", "@agent/restart-sender"),
      launchId: "restart-sender",
      launchParentPid: process.pid,
      role: "member",
      domains: ["test"],
      project: tmpDir,
      projectName: "test",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
      pid: process.pid,
      delivery: "pull",
    })
    await firstDaemon.client.call("tribe.send", {
      to: PERSONA,
      message: "22322 channel before restart",
      type: "request",
    })
    await waitFor(
      () =>
        stdout.some(
          (line) =>
            line.method === "notifications/claude/channel" &&
            JSON.stringify(line).includes("22322 channel before restart"),
        ),
      "pre-restart push channel delivery",
    )
    writeJson(plugin, callToolPayload(2, "members", { all: true }))
    await waitFor(() => stdout.some((line) => line.id === 2), "initial members tool call")

    const firstMember = mcpToolJson(stdout, 2).sessions?.find((session) => session.name === PERSONA)
    expect(firstMember).toMatchObject({
      member_id: expect.any(String),
      launch_id: personaLaunchId("restart-journey-launch"),
      transport_state: "connected",
      owner_state: "live",
      transport_pids: [expect.any(Number)],
    })
    const firstTransportPid = firstMember!.transport_pids![0]!
    adapterPids.add(firstTransportPid)

    await firstDaemon.client.call("tribe.restart", { reason: "21416 restart acceptance" })
    firstDaemon.client.close()
    const successor = await connectToGeneration(socketPath, (pid) => pid !== firstDaemon.pid)
    daemonPids.add(successor.pid)

    let rejoined: Member | undefined
    await waitFor(async () => {
      const result = await successor.client.call("tribe.members", { all: true })
      const candidate = parseToolJson(result).sessions?.find((session) => session.name === PERSONA)
      if (
        candidate?.transport_state === "connected" &&
        candidate.transport_pids?.length === 1 &&
        candidate.transport_pids[0] === firstTransportPid
      ) {
        rejoined = candidate
      }
      return rejoined !== undefined
    }, "supervised adapter rejoin")

    expect(rejoined).toMatchObject({
      member_id: firstMember?.member_id,
      launch_id: personaLaunchId("restart-journey-launch"),
      transport_state: "connected",
      owner_state: "live",
    })
    for (const pid of rejoined?.transport_pids ?? []) adapterPids.add(pid)
    const firstRejoinedPid = rejoined!.transport_pids![0]!
    await waitForSameRootReload(dbPath, PERSONA, 1)
    expect(rejoined?.transport_pids).toEqual([firstTransportPid])
    expect(pidExists(firstTransportPid)).toBe(true)
    expect(plugin.exitCode, pluginStderr).toBeNull()

    writeJson(plugin, callToolPayload(3, "members", { all: true }))
    await waitFor(() => stdout.some((line) => line.id === 3), "post-restart tool call")
    expect(mcpToolJson(stdout, 3).sessions?.find((session) => session.name === PERSONA)).toMatchObject({
      member_id: firstMember?.member_id,
      transport_state: "connected",
      transport_pids: rejoined?.transport_pids,
    })

    // Production incident 22322 restarted the daemon twice ten seconds apart.
    // The first generation replacement succeeded, but the wrapper's one-reexec
    // budget killed the bridge on the second legitimate generation change.
    await successor.client.call("tribe.restart", { reason: "22322 rapid second restart acceptance" })
    successor.client.close()
    const secondSuccessor = await connectToGeneration(socketPath, (pid) => pid !== successor.pid)
    daemonPids.add(secondSuccessor.pid)

    let secondRejoined: Member | undefined
    await waitFor(async () => {
      const result = await secondSuccessor.client.call("tribe.members", { all: true })
      const candidate = parseToolJson(result).sessions?.find((session) => session.name === PERSONA)
      if (
        candidate?.transport_state === "connected" &&
        candidate.transport_pids?.length === 1 &&
        candidate.transport_pids[0] === firstRejoinedPid
      ) {
        secondRejoined = candidate
      }
      return secondRejoined !== undefined
    }, "supervised adapter rejoin after a rapid second daemon generation")

    expect(secondRejoined).toMatchObject({
      member_id: firstMember?.member_id,
      launch_id: personaLaunchId("restart-journey-launch"),
      transport_state: "connected",
      owner_state: "live",
    })
    for (const pid of secondRejoined?.transport_pids ?? []) adapterPids.add(pid)
    await waitForSameRootReload(dbPath, PERSONA, 2)
    expect(secondRejoined?.transport_pids).toEqual([firstRejoinedPid])
    expect(pidExists(firstRejoinedPid)).toBe(true)
    expect(plugin.exitCode, pluginStderr).toBeNull()

    writeJson(plugin, callToolPayload(4, "members", { all: true }))
    await waitFor(() => stdout.some((line) => line.id === 4), "post-second-restart tool call")
    expect(mcpToolJson(stdout, 4).sessions?.find((session) => session.name === PERSONA)).toMatchObject({
      member_id: firstMember?.member_id,
      transport_state: "connected",
      transport_pids: secondRejoined?.transport_pids,
    })
    await secondSuccessor.client.call("register", {
      name: "@agent/restart-sender",
      idToken: launchToken("restart-sender", "@agent/restart-sender"),
      launchId: "restart-sender",
      launchParentPid: process.pid,
      role: "member",
      domains: ["test"],
      project: tmpDir,
      projectName: "test",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
      pid: process.pid,
      delivery: "pull",
    })
    await secondSuccessor.client.call("tribe.send", {
      to: PERSONA,
      message: "22322 channel after two restarts",
      type: "request",
    })
    await waitFor(
      () =>
        stdout.some(
          (line) =>
            line.method === "notifications/claude/channel" &&
            JSON.stringify(line).includes("22322 channel after two restarts"),
        ),
      "post-restart push channel delivery",
    )
    const retained = parseToolJson(await secondSuccessor.client.call("tribe.fetch", { with: PERSONA, limit: 20 }))
    expect(retained).toMatchObject({
      events: expect.arrayContaining([
        expect.objectContaining({ content: "22322 channel before restart" }),
        expect.objectContaining({ content: "22322 channel after two restarts" }),
      ]),
    })
    // Activity/focus statistics are separately excluded under 34008. Do not
    // mistake preserved raw diagnostic bytes for parser or appender repair.
    expect(readFileSync(activityLog, "utf8").startsWith(damaged)).toBe(true)
    expect(readFileSync(stderrLog, "utf8").startsWith(damaged)).toBe(true)
    secondSuccessor.client.close()
  }, 45_000)

  it("keeps the stable MCP endpoint alive through repeated adapter crashes", async () => {
    const dbPath = join(tmpDir, "tribe-adapter-crash.db")
    const daemonLog = join(tmpDir, "daemon-adapter-crash.log")
    const adapterLog = join(tmpDir, "adapter-crash.log")
    spawnTestDaemon(dbPath, daemonLog)
    await waitFor(() => existsSync(socketPath), "adapter-crash daemon socket")
    const generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)
    // Six jittered crash backoffs can outlast the daemon's 60 s pending-connection grace.
    // Register the observer so its lease lasts through the journey it is measuring (31101).
    await generation.client.call("register", {
      name: "adapter-crash-observer",
      role: "watch",
      domains: ["test"],
      project: tmpDir,
      projectName: "test",
      protocolVersion: TRIBE_PROTOCOL_VERSION,
      pid: process.pid,
      delivery: "pull",
    })

    const plugin = spawnTestPlugin({
      dbPath,
      logPath: adapterLog,
      name: PERSONA,
      launchId: "adapter-crash-launch",
      providerParentPid: String(process.ppid),
      delivery: "push",
      requireJoin: true,
    })
    let pluginStderr = ""
    plugin.stderr.on("data", (chunk: Buffer | string) => {
      pluginStderr += chunk.toString()
    })
    const wrapperPid = plugin.pid!
    const stdout = collectJsonLines(plugin)
    writeJson(plugin, initializePayload(20))
    await waitFor(() => stdout.some((line) => line.id === 20), "adapter-crash plugin initialization")
    writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    let initialMember: Member | undefined
    await waitFor(async () => {
      const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
      initialMember = roster.sessions?.find(
        (session) => session.name === PERSONA && session.transport_state === "connected",
      )
      return initialMember?.transport_pids?.length === 1
    }, "adapter-crash initial membership")
    const initialTransportPid = initialMember!.transport_pids![0]!
    adapterPids.add(initialTransportPid)
    expect(initialMember).toMatchObject({ delivery: "pull" })

    process.kill(initialTransportPid, "SIGKILL")
    await waitFor(() => !pidExists(initialTransportPid), "crashed adapter exit")

    let restoredMember: Member | undefined
    await waitFor(
      async () => {
        const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
        const candidate = roster.sessions?.find(
          (session) => session.name === PERSONA && session.transport_state === "connected",
        )
        if (candidate?.transport_pids?.length === 1 && candidate.transport_pids[0] !== initialTransportPid) {
          restoredMember = candidate
        }
        return restoredMember !== undefined
      },
      "adapter-crash supervised recovery",
      reexecRecoveryBudgetMs(1),
    )

    expect(plugin.pid).toBe(wrapperPid)
    expect(plugin.exitCode).toBeNull()
    expect(restoredMember).toMatchObject({
      member_id: initialMember?.member_id,
      launch_id: personaLaunchId("adapter-crash-launch"),
      delivery: "pull",
      transport_state: "connected",
      owner_state: "live",
    })
    for (const pid of restoredMember?.transport_pids ?? []) adapterPids.add(pid)

    writeJson(plugin, callToolPayload(21, "join", { name: PERSONA }))
    await waitFor(() => stdout.some((line) => line.id === 21), "post-crash explicit join")
    expect(mcpToolJson(stdout, 21)).toMatchObject({ joined: true, name: PERSONA, delivery: "push" })

    let transportPid = restoredMember!.transport_pids![0]!
    for (let crash = 2; crash <= 6; crash += 1) {
      process.kill(transportPid, "SIGKILL")
      await waitFor(() => !pidExists(transportPid), `crashed adapter ${crash} exit`)

      const priorTransportPid = transportPid
      let recoveredMember: Member | undefined
      await waitFor(
        async () => {
          const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
          const candidate = roster.sessions?.find(
            (session) => session.name === PERSONA && session.transport_state === "connected",
          )
          if (candidate?.transport_pids?.length === 1 && candidate.transport_pids[0] !== priorTransportPid) {
            recoveredMember = candidate
            transportPid = candidate.transport_pids[0]!
            adapterPids.add(transportPid)
            return true
          }
          return false
        },
        `persistent adapter recovery ${crash}`,
        reexecRecoveryBudgetMs(crash),
      )
      if (crash === 2) {
        expect(recoveredMember).toMatchObject({
          member_id: initialMember?.member_id,
          delivery: "push",
          transport_pids: [transportPid],
        })
        writeJson(plugin, callToolPayload(22, "members", { all: true }))
        await waitFor(() => stdout.some((line) => line.id === 22), "post-join crash MCP tool call")
        expect(mcpToolJson(stdout, 22).sessions?.find((session) => session.name === PERSONA)).toMatchObject({
          member_id: initialMember?.member_id,
          delivery: "push",
          transport_pids: [transportPid],
        })
      }
    }

    expect(plugin.pid).toBe(wrapperPid)
    expect(plugin.exitCode).toBeNull()
    expect(pluginStderr).toContain("adapter exited unexpectedly; retrying")
    const recoveredRoster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
    expect(recoveredRoster.sessions?.find((session) => session.name === PERSONA)).toMatchObject({
      member_id: initialMember?.member_id,
      delivery: "push",
      transport_state: "connected",
      transport_pids: [transportPid],
    })
    writeJson(plugin, callToolPayload(23, "members", { all: true }))
    await waitFor(() => stdout.some((line) => line.id === 23), "post-budget MCP tool call")
    expect(mcpToolJson(stdout, 23).sessions?.find((session) => session.name === PERSONA)).toMatchObject({
      member_id: initialMember?.member_id,
      transport_state: "connected",
      transport_pids: [transportPid],
    })
    generation.client.close()
  }, 180_000)

  // G9 P0 row 7 slice 2. A dead adapter used to leave only a supervisor stderr
  // line in the host's MCP log, which nobody can find by the time a seat reads
  // disconnected. The supervisor appends one line per adapter exit under the
  // launch's own state directory, and tribe members names that file on the
  // seat's row, connected or not.
  it("records each adapter exit under the launch's state directory, and members names that file", async () => {
    const dbPath = join(tmpDir, "tribe-exit-record.db")
    const launchStateDir = join(tmpDir, "launch-state")
    mkdirSync(launchStateDir)
    const recordPath = join(launchStateDir, "tribe-adapter-exits.jsonl")
    const readRecord = (): JsonObject[] =>
      existsSync(recordPath)
        ? readFileSync(recordPath, "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as JsonObject)
        : []
    spawnTestDaemon(dbPath, join(tmpDir, "daemon-exit-record.log"))
    await waitFor(() => existsSync(socketPath), "exit-record daemon socket")
    const generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)

    const plugin = spawnTestPlugin({
      dbPath,
      logPath: join(tmpDir, "adapter-exit-record.log"),
      name: PERSONA,
      launchId: "exit-record-launch",
      providerParentPid: String(process.ppid),
      launchStateDir,
      delivery: "push",
      requireJoin: true,
    })
    const stdout = collectJsonLines(plugin)
    writeJson(plugin, initializePayload(30))
    await waitFor(() => stdout.some((line) => line.id === 30), "exit-record plugin initialization")
    writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    const connectedMember = async (label: string, replacedPid?: number): Promise<Member> => {
      let found: Member | undefined
      await waitFor(async () => {
        const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
        const candidate = roster.sessions?.find(
          (session) => session.name === PERSONA && session.transport_state === "connected",
        )
        if (candidate?.transport_pids?.length === 1 && candidate.transport_pids[0] !== replacedPid) found = candidate
        return found !== undefined
      }, label)
      for (const pid of found?.transport_pids ?? []) adapterPids.add(pid)
      return found!
    }

    const first = await connectedMember("exit-record initial membership")
    expect(first.adapter_exit_record).toBe(recordPath)
    expect(readRecord()).toEqual([])

    const crashedPid = first.transport_pids![0]!
    process.kill(crashedPid, "SIGKILL")
    await waitFor(() => readRecord().length === 1, "adapter crash recorded")
    const crash = readRecord()[0]
    expect(crash).toMatchObject({
      instance_id: formatInstanceId("exit-record-launch", 1),
      adapter_pid: crashedPid,
      code: null,
      signal: "SIGKILL",
      decision: "retry",
      attempt: 1,
    })
    expect(typeof crash?.retry_delay_ms).toBe("number")
    expect(Date.now() - Date.parse(String(crash?.at))).toBeLessThan(60_000)

    const restarted = await connectedMember("exit-record supervised recovery", crashedPid)
    expect(restarted.adapter_exit_record).toBe(recordPath)

    process.kill(plugin.pid!, "SIGTERM")
    await waitFor(() => readRecord().length === 2, "host stop recorded")
    expect(readRecord()[1]).toMatchObject({
      instance_id: formatInstanceId("exit-record-launch", 1),
      adapter_pid: restarted.transport_pids![0],
      decision: "host-stop",
    })

    let departed: Member | undefined
    await waitFor(async () => {
      const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
      departed = roster.sessions?.find(
        (session) => session.name === PERSONA && session.transport_state === "disconnected",
      )
      return departed !== undefined
    }, "exit-record departed membership")
    expect(departed?.adapter_exit_record).toBe(recordPath)
    generation.client.close()
  }, 30_000)

  // 25661. On 2026-09-24 @chief's and @dev/3's adapter children exited 0 while
  // their hosts lived, the wrapper read code 0 as a clean exit and quit, and
  // both seats lost their bridge for five hours. A signal aimed at the child
  // alone (never through the wrapper, which forwards the host's own) exited 0
  // exactly like the host closing its pipe. Only the closed pipe is final: a
  // replacement child would inherit fd 0 at EOF. A signalled child is not.
  it("retries an adapter child that a signal stopped while the host lives (25661)", async () => {
    const dbPath = join(tmpDir, "tribe-signalled-child.db")
    const launchStateDir = join(tmpDir, "signalled-child-state")
    mkdirSync(launchStateDir)
    const recordPath = join(launchStateDir, "tribe-adapter-exits.jsonl")
    const readRecord = (): JsonObject[] =>
      existsSync(recordPath)
        ? readFileSync(recordPath, "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as JsonObject)
        : []
    spawnTestDaemon(dbPath, join(tmpDir, "daemon-signalled-child.log"))
    await waitFor(() => existsSync(socketPath), "signalled-child daemon socket")
    const generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)

    const plugin = spawnTestPlugin({
      dbPath,
      logPath: join(tmpDir, "adapter-signalled-child.log"),
      name: PERSONA,
      launchId: "signalled-child-launch",
      providerParentPid: String(process.ppid),
      launchStateDir,
      delivery: "push",
      requireJoin: true,
    })
    const stdout = collectJsonLines(plugin)
    writeJson(plugin, initializePayload(50))
    await waitFor(() => stdout.some((line) => line.id === 50), "signalled-child plugin initialization")
    writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    const connectedMember = async (label: string, replacedPid?: number): Promise<Member> => {
      let found: Member | undefined
      await waitFor(async () => {
        const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
        const candidate = roster.sessions?.find(
          (session) => session.name === PERSONA && session.transport_state === "connected",
        )
        if (candidate?.transport_pids?.length === 1 && candidate.transport_pids[0] !== replacedPid) found = candidate
        return found !== undefined
      }, label)
      for (const pid of found?.transport_pids ?? []) adapterPids.add(pid)
      return found!
    }

    const first = await connectedMember("signalled-child initial membership")
    const signalledPid = first.transport_pids![0]!
    process.kill(signalledPid, "SIGTERM")
    await waitFor(() => readRecord().length === 1, "signalled child exit recorded")
    expect(readRecord()[0]).toMatchObject({
      instance_id: formatInstanceId("signalled-child-launch", 1),
      adapter_pid: signalledPid,
      code: 143,
      signal: null,
      decision: "retry",
    })

    const restored = await connectedMember("signalled-child supervised recovery", signalledPid)
    expect(restored.member_id).toBe(first.member_id)
    expect(plugin.exitCode).toBeNull()
    writeJson(plugin, callToolPayload(51, "members", { all: true }))
    await waitFor(() => stdout.some((line) => line.id === 51), "post-signal MCP tool call")
    expect(mcpToolJson(stdout, 51).sessions?.find((session) => session.name === PERSONA)).toMatchObject({
      transport_pids: restored.transport_pids,
    })

    // The host closing its end of the pipe stays final: the child leaves with
    // code 0 and the wrapper goes with it, as the host's own close expects.
    plugin.stdin.end()
    await waitFor(() => plugin.exitCode !== null, "wrapper exit after the host closed its pipe")
    expect(plugin.exitCode).toBe(0)
    expect(readRecord()[1]).toMatchObject({
      instance_id: formatInstanceId("signalled-child-launch", 1),
      adapter_pid: restored.transport_pids![0],
      code: 0,
      decision: "clean-exit",
    })
    generation.client.close()
  }, 30_000)

  // @failure 28743: a wire restart replaces the adapter child inside ONE provider
  //          session. The replacement is a new process, so it re-sent the startup
  //          banner and every idle Claude seat answered it as a user turn.
  // @level l2 @consumer the supervisor boundary and native MCP delivery
  it("28743: a replaced adapter child under one supervisor announces the banner once", async () => {
    const dbPath = join(tmpDir, "tribe-announce-seed.db")
    spawnTestDaemon(dbPath, join(tmpDir, "daemon-announce-seed.log"))
    await waitFor(() => existsSync(socketPath), "announce-seed daemon socket")
    const generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)

    const plugin = spawnTestPlugin({
      dbPath,
      logPath: join(tmpDir, "adapter-announce-seed.log"),
      name: PERSONA,
      launchId: "announce-seed-launch",
      providerParentPid: String(process.ppid),
      delivery: "push",
      requireJoin: false,
    })
    const stdout = collectJsonLines(plugin)
    writeJson(plugin, initializePayload(60))
    await waitFor(() => stdout.some((line) => line.id === 60), "announce-seed plugin initialization")
    writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

    const startupBanners = () =>
      stdout.filter(
        (line) =>
          line.method === "notifications/claude/channel" &&
          (line.params as { meta?: { from?: string } })?.meta?.from === "tribe-startup" &&
          !JSON.stringify(line).includes("unavailable — running solo"),
      )
    const connectedAdapter = async (label: string, replacedPid?: number): Promise<number> => {
      let found: number | undefined
      await waitFor(async () => {
        const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
        const candidate = roster.sessions?.find(
          (session) => session.name === PERSONA && session.transport_state === "connected",
        )
        const pid = candidate?.transport_pids?.[0]
        if (typeof pid === "number" && pid !== replacedPid) found = pid
        return found !== undefined
      }, label)
      adapterPids.add(found!)
      return found!
    }

    const firstAdapter = await connectedAdapter("announce-seed first adapter")
    await waitFor(() => startupBanners().length === 1, "first adapter startup banner")

    // The wire restart's shape: the child is gone, the supervisor lives, and a
    // real second adapter process takes over inside the same provider session.
    process.kill(firstAdapter, "SIGTERM")
    const secondAdapter = await connectedAdapter("announce-seed replacement adapter", firstAdapter)
    expect(secondAdapter).not.toBe(firstAdapter)
    writeJson(plugin, callToolPayload(61, "members", { all: true }))
    await waitFor(() => stdout.some((line) => line.id === 61), "replacement adapter MCP tool call")
    await new Promise((resolveTick) => setTimeout(resolveTick, 300))

    // One announcement for the provider session, not one per adapter process.
    expect(startupBanners()).toHaveLength(1)
    expect(plugin.exitCode).toBeNull()

    plugin.stdin.end()
    await waitFor(() => plugin.exitCode !== null, "wrapper exit after the host closed its pipe")
    generation.client.close()
  }, 40_000)

  it.each([
    ["a launch state directory that does not exist", "missing-launch-state"],
    ["no launch state directory", undefined],
  ])(
    "says so in the supervisor's own log when an adapter exit cannot be recorded: %s",
    async (_label, stateDirName) => {
      const dbPath = join(tmpDir, "tribe-exit-record-unwritable.db")
      const launchStateDir = stateDirName === undefined ? undefined : join(tmpDir, stateDirName)
      spawnTestDaemon(dbPath, join(tmpDir, "daemon-exit-record-unwritable.log"))
      await waitFor(() => existsSync(socketPath), "unwritable exit-record daemon socket")
      const generation = await connectToGeneration(socketPath)
      daemonPids.add(generation.pid)

      const plugin = spawnTestPlugin({
        dbPath,
        logPath: join(tmpDir, "adapter-exit-record-unwritable.log"),
        name: PERSONA,
        launchId: "unwritable-exit-record-launch",
        providerParentPid: String(process.ppid),
        launchStateDir,
        delivery: "push",
        requireJoin: true,
      })
      let pluginStderr = ""
      plugin.stderr.on("data", (chunk: Buffer | string) => {
        pluginStderr += chunk.toString()
      })
      const stdout = collectJsonLines(plugin)
      writeJson(plugin, initializePayload(40))
      await waitFor(() => stdout.some((line) => line.id === 40), "unwritable exit-record plugin initialization")
      writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })

      let member: Member | undefined
      await waitFor(async () => {
        const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
        member = roster.sessions?.find((session) => session.name === PERSONA && session.transport_state === "connected")
        return member?.transport_pids?.length === 1
      }, "unwritable exit-record membership")
      const crashedPid = member!.transport_pids![0]!
      adapterPids.add(crashedPid)
      const expected =
        launchStateDir === undefined
          ? "could not record adapter exit (AG_HOST_SESSION_STATE_DIR is unset"
          : `could not record adapter exit (${join(launchStateDir, "tribe-adapter-exits.jsonl")}`
      if (launchStateDir === undefined) expect(member).not.toHaveProperty("adapter_exit_record")
      else expect(member?.adapter_exit_record).toBe(join(launchStateDir, "tribe-adapter-exits.jsonl"))

      process.kill(crashedPid, "SIGKILL")
      await waitFor(() => pluginStderr.includes(expected), "unrecorded adapter exit in the supervisor log")
      expect(pluginStderr).toContain(`adapter pid ${crashedPid}, exit=null signal=SIGKILL, decision=retry`)
      expect(plugin.exitCode).toBeNull()
      generation.client.close()
    },
    30_000,
  )

  // 24767. A grok seat's connector kept another seat's name and launch id from a
  // shared provider config while inheriting its own seat's launch identity. The
  // daemon refused it as a bare name conflict, and its tribe.join sat until the
  // host's 120 s tool timeout. 25074 3d-3: the inherited identity is the seat's
  // token, which the daemon's verifier reads as naming the seat, so the register
  // is refused as identity-name-mismatch and every tool call answers at once.
  it("refuses a connector that carries another seat's identity at once, naming both (24767)", async () => {
    const dbPath = join(tmpDir, "tribe-foreign-identity.db")
    const seat = "@agent/foreign-seat"
    const foreign = "@agent/foreign-other"
    const seatToken = launchToken("foreign-seat-launch", seat)
    const verifierPath = join(tmpDir, "verifier.ts")
    writeClaimsVerifier(verifierPath, { gen: false })
    spawnTestDaemon(
      dbPath,
      join(tmpDir, "daemon-foreign-identity.log"),
      { TRIBE_EXPECTED_MEMBERS: JSON.stringify([{ name: seat, expected: true }]) },
      { identityVerifier: verifierPath },
    )
    await waitFor(() => existsSync(socketPath), "foreign-identity daemon socket")
    const generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)
    const roster = async (): Promise<ToolJson> =>
      parseToolJson(await generation.client.call("tribe.members", { all: true }))
    const initialize = async (plugin: ChildProcessWithoutNullStreams, id: number): Promise<JsonObject[]> => {
      const stdout = collectJsonLines(plugin)
      writeJson(plugin, initializePayload(id))
      await waitFor(() => stdout.some((line) => line.id === id), `plugin initialization ${id}`)
      writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      return stdout
    }

    const own = spawnTestPlugin({
      dbPath,
      logPath: join(tmpDir, "adapter-foreign-identity-own.log"),
      name: seat,
      launchId: "foreign-seat-launch",
      idToken: seatToken,
      providerParentPid: String(process.ppid),
      delivery: "pull",
      requireJoin: true,
    })
    await initialize(own, 70)
    await waitFor(
      async () =>
        (await roster()).sessions?.some((row) => row.name === seat && row.transport_state === "connected") === true,
      "own connector membership",
    )
    await terminateTestProcess(own.pid!)
    await waitFor(
      async () =>
        (await roster()).sessions?.some((row) => row.name === seat && row.transport_state === "disconnected") === true,
      "own connector departure",
    )

    const leakedLog = join(tmpDir, "adapter-foreign-identity-leaked.log")
    const leaked = spawnTestPlugin({
      dbPath,
      logPath: leakedLog,
      name: foreign,
      launchId: "foreign-other-launch",
      idToken: seatToken,
      providerParentPid: String(process.ppid),
      delivery: "pull",
      requireJoin: true,
    })
    const stdout = await initialize(leaked, 71)
    await waitFor(
      () => existsSync(leakedLog) && readFileSync(leakedLog, "utf8").includes(`its identity token names ${seat}`),
      "the leaked connector's register refusal",
    )

    const joinStartedAt = Date.now()
    writeJson(leaked, callToolPayload(72, "join", { name: seat }))
    await waitFor(() => stdout.some((line) => line.id === 72), "foreign-identity join answer", 5_000)
    expect(Date.now() - joinStartedAt).toBeLessThan(5_000)
    const answer = stdout.find((line) => line.id === 72)?.result as
      | { isError?: boolean; content?: Array<{ text?: string }> }
      | undefined
    expect(answer?.isError).toBe(true)
    const text = answer?.content?.[0]?.text ?? ""
    expect(text).toContain(`this transport claims ${foreign}, but its identity token names ${seat}`)
    const reported = await roster()
    expect(reported.sessions?.find((row) => row.name === seat)).toMatchObject({ transport_state: "disconnected" })
    expect(reported.sessions?.some((row) => row.name === foreign)).toBe(false)
    generation.client.close()
  }, 45_000)

  // 29686 (@cto's R5 fold-in): the adapter's unretryable arm carries `identity-contradicted` as well as the foreign
  // kinds — a contradicted token is a fault in THIS connector's own identity — and no row drove the adapter with that
  // kind. The 24767 row above drives the foreign kind through the same arm; this one drives the contradicted token:
  // the daemon refuses the register and every tool call answers with that refusal at once.
  it("refuses a connector whose own token the daemon contradicts at once (29686)", async () => {
    const dbPath = join(tmpDir, "tribe-contradicted-identity.db")
    const seat = "@agent/contradicted-seat"
    const contradiction = "the token is not from the habitat key it names"
    const verifierPath = join(tmpDir, "contradicts-verifier.ts")
    writeContradictsVerifier(verifierPath, contradiction)
    spawnTestDaemon(
      dbPath,
      join(tmpDir, "daemon-contradicted-identity.log"),
      { TRIBE_EXPECTED_MEMBERS: JSON.stringify([{ name: seat, expected: true }]) },
      { identityVerifier: verifierPath },
    )
    await waitFor(() => existsSync(socketPath), "contradicted-identity daemon socket")
    const generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)

    const adapterLog = join(tmpDir, "adapter-contradicted-identity.log")
    const plugin = spawnTestPlugin({
      dbPath,
      logPath: adapterLog,
      name: seat,
      launchId: "contradicted-seat-launch",
      idToken: launchToken("contradicted-seat-launch", seat),
      providerParentPid: String(process.ppid),
      delivery: "pull",
      requireJoin: true,
    })
    const stdout = collectJsonLines(plugin)
    writeJson(plugin, initializePayload(90))
    await waitFor(() => stdout.some((line) => line.id === 90), "plugin initialization 90")
    writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitFor(
      () => existsSync(adapterLog) && readFileSync(adapterLog, "utf8").includes("presented is contradicted"),
      "the contradicted connector's register refusal",
    )

    const joinStartedAt = Date.now()
    writeJson(plugin, callToolPayload(91, "join", { name: seat }))
    await waitFor(() => stdout.some((line) => line.id === 91), "contradicted-identity join answer", 5_000)
    expect(Date.now() - joinStartedAt).toBeLessThan(5_000)
    const answer = stdout.find((line) => line.id === 91)?.result as
      | { isError?: boolean; content?: Array<{ text?: string }> }
      | undefined
    expect(answer?.isError).toBe(true)
    // The daemon's own refusal, verbatim: the arm's whole point is that no retry is waited for.
    const text = answer?.content?.[0]?.text ?? ""
    expect(text).toContain("presented is contradicted")
    expect(text).toContain(contradiction)
    generation.client.close()
  }, 45_000)

  it.each([
    ["a malformed parent PID", "not-a-pid", "invalid-provider-parent-launch"],
    ["a dead parent PID", String(Number.MAX_SAFE_INTEGER), "dead-provider-parent-launch"],
    ["a parent PID without a launch id", String(process.ppid), ""],
  ])("fails loudly when a managed wrapper inherits %s", async (_label, providerParentPid, launchId) => {
    const dbPath = join(tmpDir, "tribe-invalid-provider-parent.db")
    const adapterLog = join(tmpDir, "adapter-invalid-provider-parent.log")

    const plugin = spawnTestPlugin({
      dbPath,
      logPath: adapterLog,
      name: PERSONA,
      launchId,
      providerParentPid,
      delivery: "pull",
      requireJoin: false,
    })
    let pluginStderr = ""
    plugin.stderr.on("data", (chunk: Buffer | string) => {
      pluginStderr += chunk.toString()
    })

    await waitFor(() => plugin.exitCode !== null, "invalid-provider-parent plugin exit", 2_000)
    expect(plugin.exitCode).toBe(2)
    expect(pluginStderr).toContain("valid provider-parent provenance")
  })

  // A host's env is fixed at launch, so rejecting an absent provider-parent PID
  // takes down every seat launched before the bootstrap injected it and offers
  // no in-band remedy. It warns and falls back instead; only a SUPPLIED-but-bad
  // tuple is a launcher bug the wrapper can attribute.
  it("warns but keeps serving when a managed launch supplies no provider-parent PID", async () => {
    const dbPath = join(tmpDir, "tribe-legacy-provider-parent.db")
    const adapterLog = join(tmpDir, "adapter-legacy-provider-parent.log")
    spawnTestDaemon(dbPath, join(tmpDir, "daemon-legacy-provider-parent.log"))
    await waitFor(() => existsSync(socketPath), "legacy-provider-parent daemon socket")

    const plugin = spawnTestPlugin({
      dbPath,
      logPath: adapterLog,
      name: PERSONA,
      launchId: "legacy-launch-without-provider-parent",
      providerParentPid: "",
      delivery: "pull",
      requireJoin: false,
    })
    let pluginStderr = ""
    plugin.stderr.on("data", (chunk: Buffer | string) => {
      pluginStderr += chunk.toString()
    })

    await waitFor(() => pluginStderr.includes("supplied no provider-parent PID"), "legacy-parent warning", 5_000)
    expect(plugin.exitCode).toBeNull()
    expect(pluginStderr).not.toContain("valid provider-parent provenance")
  })

  it("keeps a runtime-joined name when a launch-less Claude wrapper reconnects to the same root", async () => {
    const dbPath = join(tmpDir, "tribe-runtime-name.db")
    const daemonLog = join(tmpDir, "daemon-runtime-name.log")
    const adapterLog = join(tmpDir, "adapter-runtime-name.log")
    spawnTestDaemon(dbPath, daemonLog)
    await waitFor(() => existsSync(socketPath), "runtime-name initial daemon socket")
    const firstDaemon = await connectToGeneration(socketPath)
    daemonPids.add(firstDaemon.pid)

    // Standalone Claude plugin installs do not have Ag's durable launch tuple.
    // Their model-issued join is therefore the only canonical identity source,
    // and the adapter must keep that effective name across a same-root reconnect.
    const plugin = spawn(BUN_BIN, [PLUGIN_SERVER, "--socket", socketPath], {
      cwd: tmpDir,
      env: {
        ...process.env,
        CLAUDE_SESSION_ID: "22322-launchless-runtime-name",
        TRIBE_NAME: "",
        ...launchEnvironment(""),
        TRIBE_PLUGIN_ADAPTER_CHILD: "",
        TRIBE_PLUGIN_PROVIDER_PARENT_PID: "",
        TRIBE_PLUGIN_REEXEC_EXIT_CODE: "",
        TRIBE_PLUGIN_RESUME_JOINED: "",
        TRIBE_DELIVERY: "push",
        TRIBE_TAKEOVER: "1",
        TRIBE_NO_PLUGINS: "1",
        TRIBE_NO_AUTORELOAD: "1",
        DEBUG_LOG: adapterLog,
        LOG_FILE: adapterLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    plugins.add(plugin)
    let pluginStderr = ""
    plugin.stderr.on("data", (chunk: Buffer | string) => {
      pluginStderr += chunk.toString()
    })
    const stdout = collectJsonLines(plugin)
    writeJson(plugin, initializePayload(20))
    await waitFor(() => stdout.some((line) => line.id === 20), "runtime-name plugin initialize")
    writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitFor(async () => {
      const roster = parseToolJson(await firstDaemon.client.call("tribe.members", { all: true })).sessions ?? []
      return roster.some(
        (session) =>
          session.name?.startsWith("unknown-") === true &&
          session.transport_state === "connected" &&
          session.transport_pids?.length === 1,
      )
    }, "launch-less initial registration")

    writeJson(plugin, callToolPayload(21, "join", { name: "@cto" }))
    await waitFor(() => stdout.some((line) => line.id === 21), "runtime-name explicit join")
    expect(mcpToolJson(stdout, 21)).toMatchObject({ joined: true, name: "@cto", delivery: "push" })

    const initialRoster = parseToolJson(await firstDaemon.client.call("tribe.members", { all: true })).sessions ?? []
    const initial = initialRoster.find((session) => session.name === "@cto" && session.transport_state === "connected")
    expect(initial).toMatchObject({
      member_id: expect.any(String),
      transport_pids: [expect.any(Number)],
    })
    const initialTransportPid = initial!.transport_pids![0]!
    adapterPids.add(initialTransportPid)

    await firstDaemon.client.call("tribe.restart", { reason: "22322 runtime-name restart acceptance" })
    firstDaemon.client.close()
    const successor = await connectToGeneration(socketPath, (pid) => pid !== firstDaemon.pid)
    daemonPids.add(successor.pid)

    let rejoined: Member | undefined
    await waitFor(async () => {
      const roster = parseToolJson(await successor.client.call("tribe.members", { all: true })).sessions ?? []
      const candidate = roster.find(
        (session) =>
          session.member_id === initial?.member_id &&
          session.transport_state === "connected" &&
          session.transport_pids?.length === 1 &&
          session.transport_pids[0] === initialTransportPid,
      )
      if (candidate) rejoined = candidate
      return rejoined !== undefined
    }, "launch-less wrapper process re-registration").catch((error: unknown) => {
      throw new Error(
        `${String(error)}\nplugin stderr:\n${pluginStderr}\nadapter log:\n${existsSync(adapterLog) ? readFileSync(adapterLog, "utf8").slice(-5_000) : "(missing)"}`,
      )
    })

    expect(rejoined).toMatchObject({
      member_id: initial?.member_id,
      name: "@cto",
      transport_state: "connected",
      owner_state: "live",
    })
    for (const pid of rejoined?.transport_pids ?? []) adapterPids.add(pid)
    await waitForSameRootReload(dbPath, "@cto", 1)
    expect(pidExists(initialTransportPid)).toBe(true)
    expect(plugin.exitCode, pluginStderr).toBeNull()
    successor.client.close()
  }, 45_000)

  // A same-root restart retains the runtime name joined during the paced wait.
  // Different-root joined-bit re-exec coverage lives in stdio-adapter-version-skew.test.ts (27552 AC2).
  it("a launch-less seat that joins during the paced reload wait reconnects joined on the same root", async () => {
    const dbPath = join(tmpDir, "tribe-join-during-wait.db")
    const daemonLog = join(tmpDir, "daemon-join-during-wait.log")
    const adapterLog = join(tmpDir, "adapter-join-during-wait.log")
    // Two declared names rank ahead of the undeclared launch-less adapter, so its wait is at least two 4 s slots.
    spawnTestDaemon(dbPath, daemonLog, {
      TRIBE_EXPECTED_MEMBERS: JSON.stringify([
        { name: "@agent/declared-0", expected: false },
        { name: "@agent/declared-1", expected: false },
      ]),
    })
    await waitFor(() => existsSync(socketPath), "join-during-wait initial daemon socket")
    const firstDaemon = await connectToGeneration(socketPath)
    daemonPids.add(firstDaemon.pid)

    const plugin = spawn(BUN_BIN, [PLUGIN_SERVER, "--socket", socketPath], {
      cwd: tmpDir,
      env: {
        ...process.env,
        CLAUDE_SESSION_ID: "25663-join-during-wait",
        TRIBE_NAME: "",
        ...launchEnvironment(""),
        TRIBE_PLUGIN_ADAPTER_CHILD: "",
        TRIBE_PLUGIN_PROVIDER_PARENT_PID: "",
        TRIBE_PLUGIN_REEXEC_EXIT_CODE: "",
        TRIBE_PLUGIN_RESUME_JOINED: "",
        TRIBE_DELIVERY: "push",
        TRIBE_TAKEOVER: "1",
        TRIBE_NO_PLUGINS: "1",
        TRIBE_NO_AUTORELOAD: "1",
        DEBUG_LOG: adapterLog,
        LOG_FILE: adapterLog,
        LOG_LEVEL: "info",
      },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    plugins.add(plugin)
    let pluginStderr = ""
    plugin.stderr.on("data", (chunk: Buffer | string) => {
      pluginStderr += chunk.toString()
    })
    const stdout = collectJsonLines(plugin)
    writeJson(plugin, initializePayload(30))
    await waitFor(() => stdout.some((line) => line.id === 30), "join-during-wait plugin initialize")
    writeJson(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    let unjoined: Member | undefined
    await waitFor(async () => {
      const roster = parseToolJson(await firstDaemon.client.call("tribe.members", { all: true })).sessions ?? []
      unjoined = roster.find(
        (session) =>
          session.name?.startsWith("unknown-") === true &&
          session.transport_state === "connected" &&
          session.transport_pids?.length === 1,
      )
      return unjoined !== undefined
    }, "join-during-wait initial registration")
    const initialTransportPid = unjoined!.transport_pids![0]!
    adapterPids.add(initialTransportPid)

    await firstDaemon.client.call("tribe.restart", { reason: "25663 join during the paced wait" })
    firstDaemon.client.close()
    const successor = await connectToGeneration(socketPath, (pid) => pid !== firstDaemon.pid)
    daemonPids.add(successor.pid)

    // The adapter has ranked itself (slot 2) and is waiting; it joins before its slot comes.
    await waitFor(
      () => /rank 2 of 3 peers, slot 2; waiting \d+ ms/u.test(readFileSync(adapterLog, "utf8")),
      "join-during-wait rank read",
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}\nadapter log:\n${readFileSync(adapterLog, "utf8").slice(-3_000)}`)
    })
    expect(pidExists(initialTransportPid)).toBe(true)
    writeJson(plugin, callToolPayload(31, "join", { name: "@cto" }))
    await waitFor(() => stdout.some((line) => line.id === 31), "join-during-wait explicit join")
    expect(mcpToolJson(stdout, 31)).toMatchObject({ joined: true, name: "@cto" })
    expect(pidExists(initialTransportPid), "the join landed before the paced reload decision").toBe(true)

    let rejoined: Member | undefined
    await waitFor(
      async () => {
        const roster = parseToolJson(await successor.client.call("tribe.members", { all: true })).sessions ?? []
        rejoined = roster.find(
          (session) =>
            session.transport_state === "connected" &&
            session.transport_pids?.length === 1 &&
            session.transport_pids[0] === initialTransportPid,
        )
        return rejoined !== undefined
      },
      "join-during-wait same-root adapter registration",
      pacedRestartBudgetMs(3),
    ).catch((error: unknown) => {
      throw new Error(
        `${String(error)}\nplugin stderr:\n${pluginStderr}\nadapter log:\n${existsSync(adapterLog) ? readFileSync(adapterLog, "utf8").slice(-5_000) : "(missing)"}`,
      )
    })
    expect(rejoined, pluginStderr).toMatchObject({ name: "@cto", transport_state: "connected" })
    for (const pid of rejoined?.transport_pids ?? []) adapterPids.add(pid)
    await waitForSameRootReload(dbPath, unjoined!.name!, 1)
    expect(pidExists(initialTransportPid)).toBe(true)
    expect(plugin.exitCode, pluginStderr).toBeNull()
    successor.client.close()
  }, 60_000)

  it("keeps an unsupervised pull adapter alive after a daemon generation change", async () => {
    const dbPath = join(tmpDir, "tribe-direct.db")
    const daemonLog = join(tmpDir, "daemon-direct.log")
    const adapterLog = join(tmpDir, "adapter-direct.log")
    spawnTestDaemon(dbPath, daemonLog)
    await waitFor(() => existsSync(socketPath), "direct-adapter initial daemon socket")
    const firstDaemon = await connectToGeneration(socketPath)
    daemonPids.add(firstDaemon.pid)

    const adapter = spawn(BUN_BIN, [STDIO_ADAPTER, "--socket", socketPath, "--name", PERSONA], {
      cwd: tmpDir,
      env: {
        ...process.env,
        TRIBE_DB: dbPath,
        TRIBE_DELIVERY: "pull",
        TRIBE_PULL_TRANSPORT: "mcp",
        TRIBE_REQUIRE_JOIN: "0",
        TRIBE_TAKEOVER: "1",
        ...launchEnvironment("restart-direct-launch"),
        TRIBE_NO_PLUGINS: "1",
        TRIBE_NO_AUTORELOAD: "1",
        DEBUG_LOG: adapterLog,
        LOG_FILE: adapterLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    plugins.add(adapter)
    let adapterStderr = ""
    adapter.stderr.on("data", (chunk: Buffer | string) => {
      adapterStderr += chunk.toString()
    })
    const stdout = collectJsonLines(adapter)
    writeJson(adapter, initializePayload(10))
    await waitFor(() => stdout.some((line) => line.id === 10), "direct-adapter initialize")
    writeJson(adapter, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    let initialMember: Member | undefined
    await waitFor(async () => {
      const roster = parseToolJson(await firstDaemon.client.call("tribe.members", { all: true })).sessions ?? []
      initialMember = roster.find(
        (session) => session.name === PERSONA && session.transport_state === "connected" && session.transport_pids?.[0],
      )
      return initialMember !== undefined
    }, "direct-adapter initial membership")

    await firstDaemon.client.call("tribe.restart", { reason: "22322 direct adapter restart acceptance" })
    firstDaemon.client.close()
    const successor = await connectToGeneration(socketPath, (pid) => pid !== firstDaemon.pid)
    daemonPids.add(successor.pid)
    await waitFor(async () => {
      const roster = parseToolJson(await successor.client.call("tribe.members", { all: true })).sessions ?? []
      return roster.some((session) => session.name === PERSONA && session.transport_state === "connected")
    }, "direct-adapter rejoin")
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))

    expect(adapter.exitCode, adapterStderr).toBeNull()
    writeJson(adapter, callToolPayload(11, "members", { all: true }))
    await waitFor(() => stdout.some((line) => line.id === 11), "direct-adapter post-restart tool call")
    expect(mcpToolJson(stdout, 11).sessions?.find((session) => session.name === PERSONA)).toMatchObject({
      launch_id: personaLaunchId("restart-direct-launch"),
      transport_state: "connected",
      owner_state: "live",
    })
    successor.client.close()
  }, 35_000)

  it("keeps an unnamed adapter disconnect out of addressable health alarms", async () => {
    const dbPath = join(tmpDir, "tribe-unnamed-health.db")
    const daemonLog = join(tmpDir, "daemon-unnamed-health.log")
    const adapterLog = join(tmpDir, "adapter-unnamed-health.log")
    spawnTestDaemon(dbPath, daemonLog)
    await waitFor(() => existsSync(socketPath), "unnamed-health daemon socket")
    const daemon = await connectToGeneration(socketPath)
    daemonPids.add(daemon.pid)

    const before = parseToolJson(await daemon.client.call("tribe.health"))
    const adapter = spawn(BUN_BIN, [STDIO_ADAPTER, "--socket", socketPath], {
      cwd: tmpDir,
      env: {
        ...process.env,
        TRIBE_DB: dbPath,
        TRIBE_NAME: "",
        TRIBE_DELIVERY: "pull",
        TRIBE_PULL_TRANSPORT: "mcp",
        TRIBE_REQUIRE_JOIN: "0",
        ...launchEnvironment("unnamed-health-launch"),
        TRIBE_NO_PLUGINS: "1",
        TRIBE_NO_AUTORELOAD: "1",
        DEBUG_LOG: adapterLog,
        LOG_FILE: adapterLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    plugins.add(adapter)
    const stdout = collectJsonLines(adapter)
    writeJson(adapter, initializePayload(30))
    await waitFor(() => stdout.some((line) => line.id === 30), "unnamed adapter initialize")
    writeJson(adapter, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    await waitFor(async () => {
      const roster = parseToolJson(await daemon.client.call("tribe.members", { all: true })).sessions ?? []
      return roster.some(
        (session) => session.launch_id === "unnamed-health-launch" && session.transport_state === "connected",
      )
    }, "unnamed adapter registration")
    const connectedRoster = parseToolJson(await daemon.client.call("tribe.members", { all: true })).sessions ?? []
    expect(connectedRoster.find((session) => session.launch_id === "unnamed-health-launch")?.name).toMatch(/^unknown-/u)

    const adapterPid = adapter.pid
    if (adapterPid === undefined) throw new Error("unnamed adapter did not expose a process id")
    await terminateTestProcess(adapterPid)
    let after: ToolJson = {}
    await waitFor(async () => {
      after = parseToolJson(await daemon.client.call("tribe.health"))
      return after.anonymous_disconnected === (before.anonymous_disconnected ?? 0) + 1
    }, "unnamed adapter disconnected health projection")

    expect(after.transport_wedges).toEqual(before.transport_wedges)
    expect(after.membership_discrepancy).toEqual(before.membership_discrepancy)
    expect(after.anonymous_disconnected).toBe((before.anonymous_disconnected ?? 0) + 1)
    daemon.client.close()
  }, 35_000)

  it("after an N-seat restart, returns every live seat and reports any missing seat as a discrepancy", async () => {
    const dbPath = join(tmpDir, "tribe-multi.db")
    const daemonLog = join(tmpDir, "daemon-multi.log")
    spawnTestDaemon(dbPath, daemonLog)
    await waitFor(() => existsSync(socketPath), "multi-seat initial daemon socket")
    let generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)

    // restart-c is KILLED before the second restart (a signal: the daemon learns
    // nothing about the launch, so it must read missing-transport); restart-d's
    // HARNESS closes its stdin (the adapter announces the exit before closing,
    // so the launch reads finished — history, not degradation).
    const personas = ["@agent/restart-a", "@agent/restart-b", "@agent/restart-c", "@agent/restart-d"]
    const harnesses: Array<{
      child: ChildProcessWithoutNullStreams
      persona: string
      stdout: JsonObject[]
      stderr: () => string
      logPath: string
    }> = []
    const initialMembers = new Map<string, Member>()
    try {
      // Spawn each independent provider seat only after the preceding seat
      // owns its durable membership. The wrapper registers before MCP
      // initialization, so merely serializing notifications still races the
      // three durable name claims.
      for (const [index, persona] of personas.entries()) {
        const adapterLog = join(tmpDir, `adapter-${index}.log`)
        const child = spawnTestPlugin({
          dbPath,
          logPath: adapterLog,
          name: persona,
          launchId: `restart-multi-${index}`,
          claudeSessionId: `restart-multi-session-${index}`,
          providerShim: true,
          delivery: "pull",
          requireJoin: false,
        })
        let stderr = ""
        child.stderr.on("data", (chunk: Buffer | string) => {
          stderr += chunk.toString()
        })
        const stdout = collectJsonLines(child)
        harnesses.push({ child, persona, stdout, stderr: () => stderr, logPath: adapterLog })
        writeJson(child, initializePayload(index + 1))
        await waitFor(() => stdout.some((line) => line.id === index + 1), `plugin initialization for ${persona}`)
        writeJson(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
        await waitFor(async () => {
          const roster = parseToolJson(await generation.client.call("tribe.members", { all: true })).sessions ?? []
          const member = roster.find((session) => session.name === persona && session.transport_state === "connected")
          if (member) initialMembers.set(persona, member)
          return member !== undefined
        }, `initial membership for ${persona}`)
      }
    } catch (error) {
      const roster = parseToolJson(await generation.client.call("tribe.members", { all: true })).sessions ?? []
      const diagnostics = harnesses
        .map(({ persona, stderr, logPath }) => `${persona}: stderr=${stderr()} log=${readFileSync(logPath, "utf8")}`)
        .join("\n")
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nroster=${JSON.stringify(roster)}\n${diagnostics}`,
      )
    }

    let priorTransportPids = new Map(
      personas.map((persona) => [persona, initialMembers.get(persona)!.transport_pids![0]!]),
    )
    const withheldPersona = personas[2]!
    const finishedPersona = personas[3]!
    const goneBeforeRestart2 = new Set([withheldPersona, finishedPersona])
    for (let restart = 1; restart <= 2; restart += 1) {
      const expectedPersonas = restart === 1 ? personas : personas.filter((persona) => !goneBeforeRestart2.has(persona))
      if (restart === 2) {
        const withheld = harnesses.find(({ persona }) => persona === withheldPersona)!
        await terminateTestProcess(withheld.child.pid!)
        const finished = harnesses.find(({ persona }) => persona === finishedPersona)!
        finished.child.stdin.end()
        await waitFor(() => finished.child.exitCode !== null, `harness exit for ${finishedPersona}`, 10_000)
      }

      const priorDaemonPid = generation.pid
      await generation.client.call("tribe.restart", { reason: `22322 multi-seat restart ${restart}` })
      generation.client.close()
      generation = await connectToGeneration(socketPath, (pid) => pid !== priorDaemonPid)
      daemonPids.add(generation.pid)

      const rejoined = new Map<string, Member>()
      await waitFor(
        async () => {
          const roster = parseToolJson(await generation.client.call("tribe.members", { all: true })).sessions ?? []
          for (const persona of expectedPersonas) {
            const candidate = roster.find(
              (session) =>
                session.name === persona &&
                session.transport_state === "connected" &&
                session.transport_pids?.length === 1 &&
                session.transport_pids[0] === priorTransportPids.get(persona),
            )
            if (candidate) rejoined.set(persona, candidate)
          }
          return rejoined.size === expectedPersonas.length
        },
        `all multi-seat memberships after daemon restart ${restart}`,
        pacedRestartBudgetMs(expectedPersonas.length),
      )

      await Promise.all(
        expectedPersonas.map((persona) =>
          waitForSameRootReload(dbPath, persona, restart, pacedRestartBudgetMs(expectedPersonas.length)),
        ),
      )

      for (const persona of expectedPersonas) {
        const member = rejoined.get(persona)!
        expect(member.member_id).toBe(initialMembers.get(persona)?.member_id)
        expect(member.launch_id).toBe(initialMembers.get(persona)?.launch_id)
        for (const pid of member.transport_pids ?? []) adapterPids.add(pid)
      }
      priorTransportPids = new Map(
        expectedPersonas.map((persona) => [persona, rejoined.get(persona)!.transport_pids![0]!]),
      )
      expect(
        harnesses.filter(({ persona }) => !goneBeforeRestart2.has(persona)).map(({ child }) => child.exitCode),
      ).toEqual([null, null])

      if (restart === 2) {
        const roster = parseToolJson(await generation.client.call("tribe.members", { all: true }))
        expect(roster.membership_discrepancy).toMatchObject({
          status: "degraded",
          connected_durable_launches: 2,
          known_durable_launches: 3,
          missing_count: 1,
          missing: [
            {
              member_id: initialMembers.get(withheldPersona)?.member_id,
              name: withheldPersona,
              launch_id: personaLaunchId("restart-multi-2", withheldPersona),
              state: "missing-transport",
            },
          ],
          finished_count: 1,
          meaning: "missing transport does not establish agent absence",
        })
        expect((roster as { finished_launches?: unknown }).finished_launches).toEqual([
          expect.objectContaining({
            member_id: initialMembers.get(finishedPersona)?.member_id,
            name: finishedPersona,
            launch_id: personaLaunchId("restart-multi-3", finishedPersona),
            state: "finished",
          }),
        ])
      }
    }

    const finalRoster = parseToolJson(await generation.client.call("tribe.members", { all: true })).sessions ?? []
    expect(
      finalRoster
        .filter((session) => session.transport_state === "connected")
        .map((session) => session.name)
        .sort(),
    ).toEqual(personas.filter((persona) => !goneBeforeRestart2.has(persona)).sort())
    generation.client.close()
  }, 90_000)

  it("declared roster (all expected): an expected seat that settles without remounting is missing, not finished", async () => {
    const label = "declared-always"
    await runDeclaredRosterMultiSeatJourney({
      label,
      expectedMembersEnv: JSON.stringify(
        ["a", "b", "c", "d"].map((suffix) => ({ name: `@agent/${label}-${suffix}`, expected: true })),
      ),
      assertAfterRestart2: (rosterAfterRestart2, ids) => {
        const discrepancy = (
          rosterAfterRestart2 as {
            membership_discrepancy?: { missing?: unknown[] }
          }
        ).membership_discrepancy
        expect(rosterAfterRestart2.membership_discrepancy).toMatchObject({
          status: "degraded",
          connected_durable_launches: 2,
          known_durable_launches: 4,
          expected_count: 4,
          connected_expected_count: 2,
          missing_count: 2,
          meaning: "missing transport does not establish agent absence",
        })
        expect(discrepancy?.missing).toEqual(
          expect.arrayContaining([
            // 29686: the daemon publishes `last_refusal` on every durable-row entry, so a roster gap row carries it
            // (null here — neither seat's register was refused). A strict expectation has to name the field the row
            // now has; this row was red at the pin already, before anything in this file touched it.
            { ...ids.withheld, state: "missing-transport", last_refusal: null },
            expect.objectContaining({ ...ids.finished, state: "exited-not-remounted" }),
          ]),
        )
        // THE regression this bead closes: with no declaration, restart-d's
        // settled departure silently read as finished_launches instead.
        expect((rosterAfterRestart2 as { finished_launches?: unknown }).finished_launches).toBeUndefined()
      },
    })
  }, 90_000)

  it("declared roster (restart-d not expected): its settled departure reads finished_launches exactly as the pre-declaration behavior did", async () => {
    const label = "declared-never-d"
    await runDeclaredRosterMultiSeatJourney({
      label,
      expectedMembersEnv: JSON.stringify([
        { name: `@agent/${label}-a`, expected: true },
        { name: `@agent/${label}-b`, expected: true },
        { name: `@agent/${label}-c`, expected: true },
        { name: `@agent/${label}-d`, expected: false },
      ]),
      assertAfterRestart2: (rosterAfterRestart2, ids) => {
        const discrepancy = (
          rosterAfterRestart2 as {
            membership_discrepancy?: { missing?: unknown[] }
          }
        ).membership_discrepancy
        expect(rosterAfterRestart2.membership_discrepancy).toMatchObject({
          status: "degraded",
          connected_durable_launches: 2,
          known_durable_launches: 3,
          expected_count: 3,
          connected_expected_count: 2,
          missing_count: 1,
          finished_count: 1,
          meaning: "missing transport does not establish agent absence",
        })
        expect(discrepancy?.missing).toEqual([{ ...ids.withheld, state: "missing-transport", last_refusal: null }])
        expect((rosterAfterRestart2 as { finished_launches?: unknown[] }).finished_launches).toEqual([
          expect.objectContaining({ ...ids.finished, state: "finished" }),
        ])
      },
    })
  }, 90_000)

  // 24660: the roster was read once at boot, so a running daemon judged seats by
  // a declaration four days older than the pin file hab had since rewritten.
  it("declared roster: a running daemon judges membership by the pin file as it is now, not as it was at boot", async () => {
    const dbPath = join(tmpDir, "tribe-roster-reload.db")
    const daemonLog = join(tmpDir, "daemon-roster-reload.log")
    const pinFile = join(tmpDir, "tribe-expected-members.json")
    const pin = (rows: Array<{ name: string; expected: boolean }>, mtimeSec: number): number => {
      writeFileSync(pinFile, JSON.stringify(rows))
      utimesSync(pinFile, mtimeSec, mtimeSec)
      return Math.trunc(statSync(pinFile).mtimeMs)
    }
    const bootPin = pin([{ name: "@agent/roster-boot", expected: true }], 1_789_000_000)
    spawnTestDaemon(dbPath, daemonLog, { TRIBE_EXPECTED_MEMBERS_FILE: pinFile })
    await waitFor(() => existsSync(socketPath), "roster-reload daemon socket")
    const generation = await connectToGeneration(socketPath)
    daemonPids.add(generation.pid)
    const discrepancy = async () =>
      parseToolJson(await generation.client.call("tribe.members", {})).membership_discrepancy

    expect(await discrepancy()).toMatchObject({
      roster_loaded_at: bootPin,
      expected_count: 1,
      missing: [{ name: "@agent/roster-boot", state: "never-registered" }],
    })

    const rewrittenPin = pin(
      [
        { name: "@agent/roster-boot", expected: false },
        { name: "@agent/roster-rewritten", expected: true },
      ],
      1_789_000_600,
    )
    // The very next read follows the rewrite: no restart, no polling window.
    expect(await discrepancy()).toMatchObject({
      roster_loaded_at: rewrittenPin,
      expected_count: 1,
      missing: [{ name: "@agent/roster-rewritten", state: "never-registered" }],
    })
    generation.client.close()
  }, 90_000)
})
