/**
 * The tribe daemon's boot, run by daemon.ts's main (hh #26691): it reads process.argv at module scope and dispatches
 * the hook/install/uninstall verbs or boots the daemon. Importing this module runs it; import daemon.ts instead.
 *
 * The boot sequence reads top-down through the pipe(...) call below — that IS
 * the architecture. Each `withX` factory adds one capability to the daemon
 * value; cleanup registers on the root scope. See hub/composition.md for the
 * full strategy.
 */

import { parseArgs } from "node:util"
import { createLogger } from "loggily"
import { pipe, withTool, withTools, createScope, formatRuntimeId } from "tribe-wire"
import type { TribeAutostart } from "./lib/autostart-config.ts"
import { githubPlugin } from "./lib/github-plugin.ts"
import { healthMonitorPlugin } from "./lib/health-monitor-plugin.ts"
import { accountlyPlugin } from "./lib/accountly-plugin.ts"
import { hookLatencyPlugin } from "./lib/hook-latency-plugin.ts"
import { ahpHostPlugins } from "./lib/ahp-host/index.ts"
import { seatLane } from "./lib/ahp-host/seat-lane.ts"
import { ahpHostStateDir, hasHostState } from "tribe-wire/lib/ahp-host-join"
import { HAB_SERVICE_NAME_ENV } from "tribe-wire/lib/hab-session-env"
import { requireVoiceEnvFileForBoot } from "./lib/compose/with-config.ts"
import type { TribePluginHandle } from "./lib/plugin-api.ts"

import {
  createBaseTribe,
  recallTools,
  messagingTools,
  probeAndCleanSocket,
  withBroadcast,
  withClientRegistry,
  withConfig,
  withDaemonContext,
  withDatabase,
  withDispatcher,
  withHotReload,
  reloadReplacementForEnvironment,
  withIdleQuit,
  withRecall,
  withMCPServer,
  withProjectRoot,
  withRuntime,
  withSignals,
  withSocketServer,
} from "./lib/compose/index.ts"
import { TOOLS_LIST } from "tribe-wire/lib/tools-list"
import { reloadDeadlineMs as deriveReloadDeadlineMs } from "tribe-wire/lib/reload-pacing"
import { pruneOldActivityLogs } from "./lib/activity-log.ts"
import { countDurableSessionRows } from "./lib/session.ts"
import { gatherCodePin, STARTUP_SHA } from "./lib/code-pin.ts"
import { pageVaultDbRefusal } from "./lib/vault-db-page.ts"
import { boundedIdentityVerifier, loadIdentityVerifier, type LoadedIdentityVerifier } from "./lib/identity-verifier.ts"
import { parseDeliveryFallbackPolicy } from "./lib/delivery-resolution.ts"
import { createDeclaredRosterReader } from "./lib/membership-declared-roster.ts"
import { drainOutput } from "loggily"
import { sanitizeDaemonProcessEnvironment } from "../../wire/src/daemon-environment.ts"

// ---------------------------------------------------------------------------
// `daemon.ts hook <event>` — Claude Code hook entry point. This is the
// command `tribe install` plants in ~/.claude/settings.json (see
// lib/install.ts TRIBE_HOOK_MARKER). It must dispatch and EXIT before the
// daemon pipe below boots: a hook invocation never starts a broker
// in-process — dispatchHook owns standalone supervisor autostart itself.
// ---------------------------------------------------------------------------

if (process.argv[2] === "hook") {
  const HOOK_EVENTS = ["session-start", "prompt", "session-end", "pre-compact"] as const
  const event = process.argv[3] as (typeof HOOK_EVENTS)[number] | undefined
  if (!event || !HOOK_EVENTS.includes(event)) {
    process.stderr.write(`tribe-daemon hook: unknown event "${event ?? ""}" (expected ${HOOK_EVENTS.join("|")})\n`)
    await drainOutput()
    process.exit(2)
  }
  const { dispatchHook, parseHookArgs } = await import("./lib/hook-dispatch.ts")
  const hookArgs = parseHookArgs(process.argv.slice(4))
  if ("error" in hookArgs) {
    // Exit 1, not 2: Claude Code reads a UserPromptSubmit exit 2 as "block this prompt", and a bad hook line must
    // be loud without stopping every prompt a seat types. The stderr line names the fault.
    process.stderr.write(`tribe-daemon hook ${event}: ${hookArgs.error}\n`)
    await drainOutput()
    process.exit(1)
  }
  await dispatchHook(event, hookArgs)
  await drainOutput()
  process.exit(0)
}

// ---------------------------------------------------------------------------
// `daemon.ts install|uninstall` — Claude Code setup automation. Wires
// the hooks `daemon.ts hook <event>` command into `~/.claude/settings.json`,
// the `tribe` MCP server into the project's `.mcp.json`, and the autostart
// mode file — see lib/install.ts for the plan/apply/doctor split (pure plan,
// then a separate write step so `--dry-run` is trivial). Same shape as the
// `hook` block above: dispatch and exit before the daemon pipe boots.
//
// Doctor diagnostics compose through the Wire CLI; daemon.ts rejects its retired spelling.
if (process.argv[2] === "install" || process.argv[2] === "uninstall") {
  const sub = process.argv[2]
  const { values: installArgs } = parseArgs({
    args: process.argv.slice(3),
    options: {
      help: { type: "boolean", short: "h" },
      "dry-run": { type: "boolean", default: false },
      autostart: { type: "string" },
    },
    strict: false,
  })

  if (installArgs.help) {
    const installing = sub === "install"
    console.log(
      `Usage: tribe ${sub} [--dry-run]${installing ? " [--autostart <mode>]" : ""} [--help|-h]\n\n` +
        (installing
          ? "Install Claude hooks, MCP registration and autostart configuration.\n"
          : "Remove Tribe's Claude hooks and MCP registration.\n") +
        "  --dry-run           Show the plan without writing configuration.\n" +
        (installing ? "  --autostart <mode>  Set the daemon autostart mode.\n" : "") +
        "  -h, --help          Show this help.",
    )
    await drainOutput()
    process.exit(0)
  }

  const {
    defaultInstallEnv,
    planInstall,
    applyInstall,
    formatInstallPlan,
    planUninstall,
    applyUninstall,
    formatUninstallPlan,
  } = await import("./lib/install.ts")
  const { VALID_AUTOSTART_MODES } = await import("./lib/autostart-config.ts")

  const env = defaultInstallEnv()
  const dryRun = Boolean(installArgs["dry-run"])

  if (sub === "install") {
    const autostartRaw = installArgs.autostart as string | undefined
    if (autostartRaw !== undefined && !VALID_AUTOSTART_MODES.includes(autostartRaw as TribeAutostart)) {
      process.stderr.write(
        `tribe-daemon install: --autostart must be one of ${VALID_AUTOSTART_MODES.join("|")}, got "${autostartRaw}"\n`,
      )
      await drainOutput()
      process.exit(2)
    }
    const plan = planInstall(env, { autostart: autostartRaw as TribeAutostart | undefined })
    console.log(formatInstallPlan(plan, dryRun))
    if (!dryRun) applyInstall(plan)
    await drainOutput()
    process.exit(0)
  }

  if (sub === "uninstall") {
    const plan = planUninstall(env)
    console.log(formatUninstallPlan(plan, dryRun))
    if (!dryRun) applyUninstall(plan)
    await drainOutput()
    process.exit(0)
  }
}

sanitizeDaemonProcessEnvironment(process.env)

const log = createLogger("tribe:daemon")
const deliveryFallbackPolicy = parseDeliveryFallbackPolicy(process.env.TRIBE_DELIVERY_FALLBACKS)
const getExpectedMembers = createDeclaredRosterReader(process.env)
// 27825: the paced reload's window grows with the declared roster, so boot names the deadline that roster derives. The
// health monitor derives the same deadline through getExpectedMemberCount and the config check names the ceiling.
const bootRosterSize = getExpectedMembers()?.byName.size ?? 0
log.info?.(
  `reload pacing: the declared roster names ${bootRosterSize} seats; reload deadline ${deriveReloadDeadlineMs(bootRosterSize)} ms`,
)

// ---------------------------------------------------------------------------
// Sync portion of the pipe. Config comes first because the alive-probe below
// needs the socket path; the listener then binds as the FIRST stage of the
// remaining pipe (#44841), so the socket path exists for the whole boot and
// clients connect + queue in the kernel backlog while the DB opens. Every
// later stage only adds capabilities behind that already-bound door.
// ---------------------------------------------------------------------------

const rootScope = createScope("tribe-daemon")

const configShape = withConfig()(createBaseTribe({ scope: rootScope, daemonVersion: "0.10.0" }))

// ---------------------------------------------------------------------------
// Async setup outside the pipe (per hub/composition.md § "Async — outside the
// pipe"). Probe an existing socket: if a live daemon owns it, exit; if it's
// stale, the function unlinks it so withSocketServer's bind() succeeds.
// ---------------------------------------------------------------------------

if (configShape.config.inheritFd === null) {
  const alreadyAlive = await probeAndCleanSocket(configShape.config.socketPath)
  if (alreadyAlive) {
    log.info?.(`Another daemon is already listening on ${configShape.config.socketPath}, exiting`)
    process.exit(0)
  }
}

// The composing layer's identity verifier (25074 3b), loaded before the listener binds so a launch line naming a
// module that breaks the contract refuses startup naming the path, never serves a fleet it cannot verify.
//
// #44841: it must also finish BEFORE the bind, because it is the last await before the dispatcher attaches its
// 'connection' handler. A listener bound across an await accepts connections no handler can see: node emits
// 'connection' with no listener, the socket is orphaned, and the caller only sees its own timeout. On failure
// nothing is bound yet, so the failure path disposes the scope and exits with no socket to unlink.
let identityVerifier: LoadedIdentityVerifier | null = null
if (configShape.config.identityVerifierPath) {
  try {
    identityVerifier = boundedIdentityVerifier(await loadIdentityVerifier(configShape.config.identityVerifierPath), {
      // 28947 (@cto must): every probe that outlived a caller's wait reports its eventual duration
      // when it lands, so the wait bound is next set from the cold tail actually observed.
      onOutlivedProbe: ({ probeId, elapsedMs, result, reason, actor, launchId, diagnostic }) => {
        log.info?.(`identity probe that outlived the wait landed after ${elapsedMs}ms with verdict ${result}`, {
          probe_id: probeId,
          reason,
          actor: actor ?? null,
          launch_id: launchId ?? null,
          diagnostic,
        })
      },
    })
  } catch (error) {
    log.error?.(`Refusing to start: ${error instanceof Error ? error.message : String(error)}`)
    await rootScope[Symbol.asyncDispose]()
    process.exit(1)
  }
}

// #44360 (@cto 8634dc29): a hab-managed or AHP-joined daemon must receive its consumer-scoped voice env file path via
// `--voice-env-file` (no default `/hh/.env`); a missing declaration refuses startup by name before anything binds.
let voiceEnvFilePath: string | null = null
try {
  voiceEnvFilePath = requireVoiceEnvFileForBoot({
    voiceEnvFilePath: configShape.config.voiceEnvFilePath,
    habManaged: Boolean(process.env[HAB_SERVICE_NAME_ENV]?.trim()),
    ahpHostJoined: !process.env.TRIBE_NO_PLUGINS && hasHostState(ahpHostStateDir()),
  })
} catch (error) {
  log.error?.(error instanceof Error ? error.message : String(error))
  await rootScope[Symbol.asyncDispose]()
  process.exit(1)
}

// #44841: a non-election bind failure is reported through the broadcast half,
// which this synchronous pipe produces further down. The error is delivered on
// a later loop turn — after the pipe has returned — so the slot is filled by
// then; a failure that somehow beat it still reaches the log.
let socketHealthSink: { log(message: string, stream: string): void } | undefined

// No await may sit between these two lines and the dispatcher's attach below:
// the listener binds synchronously here, and the accept event that follows must
// find a 'connection' handler already in place.
const partialShape = pipe(
  configShape,
  withSocketServer({
    onBindFailure: (error) => {
      const detail = `tribe:socket: bind failed (code=${error.code ?? error.name})`
      socketHealthSink?.log(detail, "health:daemon:error")
    },
  }),
  withProjectRoot(),
  withDatabase(),
  withDaemonContext(),
  withRecall(),
  withTools(),
  withTool(messagingTools()),
  withClientRegistry(),
  withBroadcast(),
)
socketHealthSink = partialShape.broadcast

// One-shot retention sweep: remove activity-*.jsonl files older than 30 days.
// Best-effort; failures never block daemon startup. See @km/tribe/activity-log
// (acceptance criterion "Daily rotation at midnight, no event loss across
// rollover" implies bounded retention).
try {
  const removed = pruneOldActivityLogs(30)
  if (removed > 0) log.info?.(`activity-log retention: pruned ${removed} stale file(s)`)
} catch (err) {
  log.warn?.(`activity-log prune failed (non-fatal): ${String(err)}`)
}

// ---------------------------------------------------------------------------
// Bridges between later-in-the-pipe factories and earlier-in-the-pipe ones.
// withRuntime publishes plugin metadata + the shutdown callable; downstream
// factories (dispatcher, hot-reload, signals, idle-quit) call into them
// through these refs so the pipe stays linear.
//
// The refs are an artifact of "the only way to express forward references in
// a synchronous pipe is a mutable slot." Once withRuntime + withDispatcher
// share a serializable bus (TEA-style effect sink), the refs collapse.
// ---------------------------------------------------------------------------

const refs = {
  activePluginNames: [] as string[],
  pluginStatus: [] as TribePluginHandle[],
  stopPlugins: () => {},
  shutdown: () => {},
}

// ---------------------------------------------------------------------------
// Resume the pipe — idle-quit → dispatcher → hot-reload → signals → runtime.
// The listener itself was bound in the pipe above, before the DB opened. Each
// factory's prerequisites are enforced by the type system; reading top-down IS
// the boot order.
// ---------------------------------------------------------------------------

const withSocketShape = partialShape
const socketBinding = withSocketShape.socket.binding
// The listener is bound and accepting into its backlog from the first pipe stage; the
// dispatcher attaches at withDispatcher below and serves what queued. A losing candidate
// is notified asynchronously — after this synchronous composition, when the full shape
// exists — and exits after disposing it; it never reaches for the winner's socket path.
void socketBinding
  .then(async (binding) => {
    if (binding !== "occupied") return
    log.info?.(`Another daemon won the bind election for ${withSocketShape.socket.socketPath}, exiting`)
    await rootScope[Symbol.asyncDispose]()
    process.exit(0)
  })
  .catch(async (error: unknown) => {
    log.error?.(`Daemon socket bind failed: ${error instanceof Error ? error.message : String(error)}`)
    await rootScope[Symbol.asyncDispose]()
    process.exit(1)
  })
const withIdleQuitShape = withIdleQuit<typeof withSocketShape>({
  triggerShutdown: () => refs.shutdown(),
  // The census's DB half: registered sessions of any delivery mode count as
  // clients for the idle-quit decision (2026-08-12 — a fully-populated pull
  // fleet read as "no clients" and the rail self-quit).
  countDurableSessions: () => countDurableSessionRows(withSocketShape.db, deliveryFallbackPolicy?.retiredNames),
})(withSocketShape)
const withDispatcherShape = withDispatcher<typeof withIdleQuitShape>({
  onActiveClient: () => withIdleQuitShape.idleQuit.markActive(),
  onIdle: () => withIdleQuitShape.idleQuit.markIdle(),
  getActivePluginNames: () => refs.activePluginNames,
  getPluginStatus: () => refs.pluginStatus,
  getIdleQuitAfterSec: () => withSocketShape.config.idleQuitAfterSec,
  // tribe.stop: clean shutdown (drain, close socket, exit 0), no successor.
  triggerShutdown: () => refs.shutdown(),
  resolveDelivery: deliveryFallbackPolicy?.resolveDelivery,
  retiredNames: deliveryFallbackPolicy?.retiredNames,
  getExpectedMembers,
  identityVerifier,
})(withIdleQuitShape)
// MCP-spec surface — reads the tool registry, registers initialize / tools/list
// / tools/call on the dispatcher. tools/call routes through the dispatcher's
// JSON-RPC handler when possible (preserves per-connection context wired up
// by withDispatcher), then falls back to the tool's registry handler.
const withMCPShape = withMCPServer<typeof withDispatcherShape>({
  metadata: TOOLS_LIST.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    // MCP outputSchema — paired with handler `structuredContent` emission.
    // Tools published before @km/infra/15623 lacked outputSchema; the
    // post-15623 TOOLS_LIST entries declare it for every tool.
    outputSchema: t.outputSchema,
  })),
  dispatch: async (toolName, args, ctx) => {
    // Route every other registered tool through the dispatcher's handleRequest.
    // The dispatcher's tribe.* / recall cases own connection context; for
    // unknown methods it returns -32601 which we surface as an MCP error.
    if (!withDispatcherShape.tools.has(toolName)) return undefined
    const responseLine = await withDispatcherShape.dispatcher.handleRequest(
      { jsonrpc: "2.0", id: `mcp-${ctx.connId}-${Date.now()}`, method: toolName, params: args },
      ctx.connId,
    )
    const parsed = JSON.parse(responseLine.trimEnd()) as
      | { result: unknown; error?: undefined }
      | { error: { code: number; message: string }; result?: undefined }
    if ("error" in parsed && parsed.error) {
      const err = new Error(parsed.error.message) as Error & { code: number }
      err.code = parsed.error.code
      throw err
    }
    return parsed.result
  },
})(withDispatcherShape)
const withHotReloadShape = withHotReload<typeof withMCPShape>({
  stopPlugins: () => refs.stopPlugins(),
  triggerShutdown: () => refs.shutdown(),
  replaceProcess: reloadReplacementForEnvironment(process.env, () => refs.shutdown()),
})(withMCPShape)
// Confirm withMCPShape carries the MCP server handle (for tests / status).
log.debug?.(
  `MCP server ready: ${withMCPShape.mcpServer.toolNames.length} tools, protocol ${withMCPShape.mcpServer.protocolVersion}`,
)

const withSignalsShape = withSignals<typeof withHotReloadShape>({
  onShutdown: () => refs.shutdown(),
  onReload: () => withHotReloadShape.hotReload.reload(),
})(withHotReloadShape)
// #44360 lane 2: each team's seat file names which Tribe seat each of that team's Hightea agent members wakes. #44572:
// one seat lane per team, on that team's own folder (teams/<workspaceId>/), built when the team starts.
const seatLog = { info: (line: string) => log.info?.(line), error: (line: string) => log.error?.(line) }
const tribe = withRuntime<typeof withSignalsShape>({
  plugins: process.env.TRIBE_NO_PLUGINS
    ? []
    : [
        githubPlugin,
        healthMonitorPlugin,
        accountlyPlugin,
        hookLatencyPlugin,
        ...ahpHostPlugins({
          lane: (team) => seatLane({ dir: team.dir, log: seatLog, localAgentId: team.localAgentId }),
          socket: partialShape.config.socketPath,
          ...(voiceEnvFilePath === null ? {} : { voice: { envFile: voiceEnvFilePath } }),
        }),
      ],
  expectedMemberCount: () => getExpectedMembers()?.byName.size,
  publishActivePluginNames: (n) => {
    refs.activePluginNames = n
  },
  publishPluginStatus: (handles) => {
    refs.pluginStatus = handles
  },
  publishStopPlugins: (fn) => {
    refs.stopPlugins = fn
  },
  publishShutdown: (fn) => {
    refs.shutdown = fn
  },
})(withSignalsShape)

// Recall tools are conditional on recall being enabled — register them after the
// pipe so the registry stays append-only when --no-recall is set. The dispatcher
// reads the registry lazily, so late registration is safe.
if (tribe.recall) {
  for (const t of recallTools(tribe.recall)) tribe.tools.set(t.name, t)
}

// Loud startup identity: name the version+sha THIS process loaded so a stale
// long-lived daemon is visible at a glance, not only on the code-pin stale path
// below (@km/infra/20359). STARTUP_SHA is frozen at module import = process start.
log.info?.(`tribe daemon ${formatRuntimeId(tribe.daemonVersion, STARTUP_SHA ? STARTUP_SHA.slice(0, 12) : null)}`)
log.info?.(`Starting tribe daemon`)
log.info?.(`Socket: ${tribe.config.socketPath}`)
log.info?.(`DB: ${tribe.config.dbPath}`)
log.info?.(`PID: ${process.pid}`)
if (tribe.recall) {
  log.info?.(`Recall DB: ${tribe.config.recallDbPath}`)
  const refusal = tribe.config.vaultDbRefusal
  if (refusal) log.error?.(`Recall vault: REFUSED ${refusal.reason}`)
  else log.info?.(`Recall vault: ${tribe.config.vaultDbPath ?? "not bound (pass --vault-db)"}`)
  pageVaultDbRefusal(tribe.daemonCtx, refusal ?? null)
}
log.info?.(
  `Identity verifier: ${
    identityVerifier === null
      ? "not configured (sessions are served on their claimed names)"
      : `${identityVerifier.path} (${identityVerifier.suppliesGen ? "supplies gen" : "no gen: a launch-id-less register refuses"})`
  }`,
)
log.info?.(`Daemon ready (pid=${process.pid}, clients=${tribe.registry.clients.size})`)

// Stale-code startup guard (@km/tribe/20033). At startup running == on-disk
// (just captured), so this fires on the "autostarting from a dirty submodule"
// case (on-disk != superproject pin). The running != on-disk case (checkout
// advanced under a long-lived daemon) is surfaced over the process lifetime via
// tribe.health()'s `code_pin`. Loud, non-fatal: a dirty pin must not autostart
// silently, but we don't brick a deliberate standalone/dev run.
{
  const codePin = gatherCodePin()
  if (codePin.stale) {
    log.warn?.(
      `STALE DAEMON CODE (@km/tribe/20033): ${codePin.reason} ` +
        `[running=${codePin.running ?? "?"} on_disk=${codePin.on_disk ?? "?"} pin=${codePin.superproject_pin ?? "?"}]`,
    )
  } else {
    log.debug?.(`code pin ok (running=${codePin.running ?? "unknown"})`)
  }
}

// ---------------------------------------------------------------------------
// Run loop — resolves when the daemon's scope aborts (shutdown / SIGTERM /
// SIGINT / hot-reload / idle-quit / fatal). Aligns with silvery's run(view, …)
// and the era2 lifecycle.
// ---------------------------------------------------------------------------

await tribe.run()
