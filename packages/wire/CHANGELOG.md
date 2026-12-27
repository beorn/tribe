# tribe-wire

## Unreleased

### Removed

- The `health.publish` MCP tool. Older Silver Code clients lose the recovery broadcast. Recovery notices still appear in the local pane.

## 0.3.1

### Changed

- Standalone supervisors and their services now use the same Bun options at startup and on reload.
  If you use Tribe hooks, run `tribe install` once after updating. Include
  `--autostart library` or `--autostart never` if you use one of those modes.
- **`tribe.health` and `cli_health` compute answer times, open balls and store growth only with `fresh: true`
  (44810).** The default reply leaves out `cadence.response_latency`, `open_balls`, `database` and
  `role_actionable_response`, and names them in `cadence.not_computed`. `cadence.cadence_computed_at` and
  `cadence_age_ms` are gone: nothing in `cadence` is served from memory any more. `inbox_lag` is unchanged.
- **The hosted webhook wake is removed (45661, commit `a450ba77`).** Hab's route is the only way to wake a
  hosted agent; a leftover `TRIBE_HOSTED_WEBHOOK_URL`/`TRIBE_HOSTED_WEBHOOK_SECRET_FILE` is refused at launch by name.
- **`inbox-wait` and `wait` wait the whole `--timeout`, also past 30 minutes (30526).** The CLI capped
  the whole wait at the 30-minute bound meant for one daemon call, and reported the cut value as
  `effective_timeout_ms` with no warning. It now re-arms 30-second daemon calls until the requested
  time has passed, and `effective_timeout_ms` is the time actually waited. The daemon's per-call bound
  (`MAX_INBOX_WAIT_TIMEOUT_MS`) and the MCP host ceiling are unchanged. `waitForInboxWithReconnect`
  refuses a non-finite or negative timeout with a `RangeError` instead of waiting a default.
  `resolveWaitOptions`, an export with no callers, is removed.
- **A deadline with actionable attention that arrived during the wait settles `woken`, not `timeout` (30414).**
  `inbox.wait` reports `status: "woken"` with `woken_by` naming the newest retained `actionable_unread` row whose
  sequence is past the wait baseline (a direct response wakes nothing live unless correlated, yet it is
  attention). A fresh logical wait's baseline now also covers the attention present at its start, so attention
  that predates the wait keeps `timeout` with the rows listed and never manufactures a wake. Recurrence of 22378;
  callers that already act on `unread_count > 0` are unaffected.
- An omitted role on register or join no longer inherits an inactive session's
  role. Reconnecting callers retain identity, name and state; a watcher claims
  `watch` explicitly on both register and join. Explicit roles and live sibling
  transports keep their existing behavior.

- Health RPC `growth_7d.estimated_bytes` is now `null` with an
  `estimated_bytes_not_collected` reason unless `TRIBE_HEALTH_DB_GROWTH_WARN_BYTES`
  is valid. Row counts remain measured; invalid settings also produce a warning.
  `health --json` uses lightweight control-path liveness; interactive health and
  the health RPC retain detailed diagnostics.

- **Requires Bun (0.3.0).** `engines` declares Bun only; the Node promise is
  dropped. The library imports `bun:sqlite` and so never imported under Node,
  which a fresh Node consumer probe shows (hh #26691). The `tribe-wire` bin keeps
  its Bun shebang.

- **`tribe-wire/cli` no longer runs on import (0.3.0).** The module exports
  `main(argv)`, which resolves to the exit code and never exits the process; the
  file runs it only as the process entry (the `tribe-wire` bin). A host that ran the
  CLI by importing `tribe-wire/cli` now calls
  `process.exitCode = await (await import("tribe-wire/cli")).main(process.argv)`.

### Added

- `readUnverifiedTokenClaims(token, { generation: true })` reads a required
  non-negative safe-integer generation from the same token payload as the session.
  One-argument callers keep their existing return shape and behavior.

- **Narrow library imports.** External consumers can use
  `tribe-wire/launch-environment`, `/client`, `/trust`, `/records`,
  `/service-send`, and `/lib/daemon-environment` according to the README map.
  The root export remains available inside tribe.

- **A register carries its token and its launch id; the daemon keys it.**
  `register` returns the launch identity it keyed (`launchId`,
  `launchParentPid`), an additive field. connectTribeLaunch always sends and
  projects the launch id it was given, beside its token, and certifies its
  members row against the returned id: the derived one, or that seat's
  `<sid>@<gen>`; any other refuses by name, and a daemon that returns none keeps
  the derived-id certification, so an old daemon keeps joining. A verified token
  keys the session `<sid>@<gen>` even beside a launch id, and a launch id whose
  provider part is not the token's sid refuses as `identity-mismatch`; a
  verifier fault stays a refusal whatever launch id the register carries. The
  stdio adapter registers by the token with its launch parent pid when no launch
  id was projected, and the Claude plugin wrapper accepts `HAB_ID_TOKEN` as a
  managed launch's identity. A token register from the same launcher pid
  promotes that seat's bearer fallback bootstrap in place
  (`session.identity-promoted`).
- **A verified register keys its launch by the token.** The identity-verifier
  contract gains an optional `gen` on a verified verdict; a module that fills it
  exports `IDENTITY_VERIFIER_SUPPLIES_GEN = true`, and `tribe health`'s
  `identity.supplies_gen` says so. A verified `register` that sends no
  `launchId` is keyed `<sid>@<gen>` with its `launchParentPid`, so fan-in, the
  takeover fence and the launch-declared filter work unchanged; a sender that
  still sends `launchId` keeps it. Without `gen` such a register refuses as
  `identity-verdict-without-gen`. Between two verified instances of one
  session a higher generation takes over, and a lower one is refused as
  `identity-generation-stale`.
- **Verified outranks bearer on a live seat.** A bearer registration that would
  take over a verified holder first re-verifies the token that holder
  registered with: a live holder refuses it as `identity-precedence`, a dead or
  superseded one is displaced and told, and one whose liveness is undecided
  refuses it as `identity-verifier-fault` (`holder-liveness-undecided`), to be
  retried. The launch registration's final failure carries the last refusal as
  its `cause`.
- **One-shot calls authenticate by identity token.** `cli_self_inbox_v1` and
  the managed pending read and close take `idToken` beside the bearer
  `authority`: a verified token resolves the session its registration recorded
  under the token's sid, a contradicted token or a verifier fault refuses, and
  an unreadable one falls back to the bearer. A verified session's
  `mailbox_read_capability` reads `self-mailbox-authority-token`, and launch
  re-certification accepts it. The CLI sends `HAB_ID_TOKEN` when the launch has
  one.
- **Verified identity on register.** The daemon takes an absolute module path
  in `--identity-verifier`: the composing layer's module exports
  `IDENTITY_VERIFIER_INTERFACE = 1` and `verifyIdentity(token)`, and a module
  that breaks that contract refuses startup naming the path. `register` takes
  `idToken`; a verified token keys the session by its sid, while a token that is
  contradicted, names another actor, or makes the verifier throw refuses the
  registration. `tribe members` rows and `tribe health` carry an `authority`
  facet (`verified` / `bearer` / `claimed`), never an exit code. A claimed
  registration never displaces a live managed session; a verified one displaces
  a holder that only claimed its name. The stdio adapter sends the launch's
  `HAB_ID_TOKEN` when it registers under the launch's own name, and
  `connectTribeLaunch` takes an optional `idToken`.
- **Reconnect-stable inbox-wait baselines.** Protocol v10 gives the installed
  CLI a private durable cursor across its 30-second transport chunks while
  keeping that cursor out of public MCP and CLI results. A fresh logical wait
  is level-triggered by current unacknowledged default actionables or opted-in
  validated replies; reconnect chunks are edge-triggered from the original
  baseline, including rows inserted and acknowledged while the socket is down.
- **Typed MCP host-ceiling refusal and CLI/daemon version preflight.** Protocol
  v9 adds `status` to completed waits, returns `host_cut` before an MCP request
  reaches the measured 10,000ms native-host ceiling, uses a host-safe 5,000ms
  MCP default, and routes steady-state waits to the CLI without model-driven
  chunk/re-arm polling. The one-shot CLI now probes
  `cli_protocol` and names the running, on-disk, and superproject pins before it
  can parse a stale daemon reply.
- **Honor one full bounded inbox-wait window across every transport.** Protocol
  v8 caps logical waits at 30 minutes, reports `effective_timeout_ms`, preserves
  that deadline through CLI reconnects plus stdio/HTTP MCP forwarding, and lets
  callers opt into validated `response` / `status` replies to their own tracked
  requests without changing the default actionable-only wake policy.
- **Daemon-authoritative transport verdicts.** `tribe.members({ all: true })`
  now separates `transport_state` (`connected` / `disconnected`) from
  `owner_state` (`live` / `dead` / `unknown`) and includes a diagnostic
  `transport_reason`. The legacy `alive` field remains a derived compatibility
  alias; `last_seen_sec` remains activity age, not liveness.
- **Stuck-reconnect watchdog.** A supervised Claude adapter that remains in
  reconnecting state for 60 seconds while the daemon answers a fresh RPC asks
  its stable wrapper to reload current disk code.
- **Bounded stale-transport repair.** `tribe repair
  --reap-stale-transports` and the matching MCP mode remove only disconnected
  connection-scoped registrations after reconnect grace, with structured
  examined/reaped reason counts. Automatic cleanup uses the same classifier.

### Fixed

- Keep retained disconnected `unknown-*` launch rows observable under the
  bounded `anonymous_disconnected` health count without manufacturing
  addressable transport wedges or membership discrepancies.
- Keep every standalone daemon generation under one stable lifecycle owner.
  Client/hook autostart detaches the supervisor rather than the daemon, strips
  ambient seat identity before launch, and preserves that same owner across
  manual reloads. A directly launched daemon adopts the supervisor before
  replacement instead of self-detaching its successor.
- Keep inbox-wait terminal outcomes daemon-authoritative. Current
  unacknowledged qualifying work wakes a fresh wait; the private baseline is
  the authority only after a logical wait has begun and reconnects.
- Survive rapid daemon-generation bursts in the stable plugin supervisor with
  bounded exponential replacement backoff and a stability reset. `members`
  and `health` now expose missing durable-launch transports in-band without
  letting connection-scoped sessions inflate the durable-launch comparison.
- Pin the real daemon close/unlink/fresh-bind journey: the host stdio channel
  remains open, the adapter child is replaced, the persisted logical member
  rejoins, and post-restart tool calls succeed without human keystrokes.
- Keep direct MCP adapters alive after they successfully re-register with a
  new daemon generation. An unsupervised Codex-style `tribe-wire mcp` process
  no longer exits merely to request a host replacement that does not exist.
- Preserve explicit-join delivery across reconnects and supervised adapter
  replacements: joined channel clients return as push, while never-joined
  clients remain pull-gated.
- Route daemon generation changes, reconnect exhaustion/watchdog trips, source
  changes, and reload notifications through the one stable plugin supervisor;
  allow rapid legitimate restart bursts with five bounded, exponentially
  backed-off replacements instead of dying on the second generation, while
  retaining the one-retry fail-loud path for other replacement reasons.
- Close connected candidates when registration rejects, and terminate an
  adapter when its host stdin closes, preventing stranded sockets/processes.
- Stop treating existence of a recycled numeric PID as proof that a
  disconnected registration's original owner is live. Unbound owners now
  report `unknown`; health keeps durable launch rows with missing transport
  loud while legacy connection-scoped litter is reaped safely.

- **Register launch-declared notification filters atomically.** MCP adapters
  accept `TRIBE_FILTER_MODE=focus|normal|ambient` and declare it in protocol v7
  registration, so a focus-mode session cannot receive an ambient wake before
  its durable preference is applied. Suppressed rows remain fetchable.

## 0.1.4 — 2026-05-27

### Fixed

- **Disable Claude-only channel notifications in MCP pull mode.** Generic
  ACP/MCP clients such as Hermes reject `notifications/claude/channel`, so
  `TRIBE_DELIVERY=pull` now suppresses both the experimental `claude/channel`
  capability advertisement and the channel notification stream.

## 0.1.3 — 2026-05-27

### Changed

- **Use `tribe-wire` as the executable name.** Package runners can now use
  the direct form `bunx tribe-wire mcp ...` / `npx -y tribe-wire mcp ...`
  because the npm package name and binary name match. This replaces the
  previous `tribe` binary alias from 0.1.2.

## 0.1.2 — 2026-05-27

### Fixed

- **Correct npm-published `tribe` binary metadata after the broken 0.1.1
  publish.** 0.1.1 was published with `npm publish`, which ignored
  `publishConfig` and left the registry metadata pointing at `src/cli.ts`.
  0.1.2 republishes with `pnpm publish` so package runners install the
  built `dist/cli.mjs` binary and dist subpath exports.
- **Fail fast on the wrong publisher.** `prepublishOnly` now rejects non-pnpm
  publish attempts with an explicit explanation and verification commands.

## 0.1.1 — 2026-05-27

### Fixed

- **Suppress stdio-adapter console logs by default** so `tribe-wire mcp` emits only
  JSON-RPC messages on stdout. This keeps MCP clients from losing the server
  during startup when the adapter logs connection or hot-reload status.

### Added

- **README documenting the npm-consumer protocol surface** + the surface delineation
  vs `vendor/tribe/tools/tribe-cli.ts` (the bearly-monorepo dev surface). Phase A.2
  rounded out at 12 verbs — daemon-lifecycle / install / hooks intentionally stay
  in the source-tree dev tooling per chief verdict 2026-05-26 (`Q3 approved`).
  See `@km/bearly/19231-tribe-cli-unify-phase-a2-verbs` for the rationale.

### Fixed

- **`src/cli.ts` top-level `await` needed an explicit `export {}` marker** to make
  TypeScript treat the file as a module. Cleared the `TS1375: 'await' expressions
  are only allowed at the top level of a file when that file is a module` red.
- **`tests/cli.test.ts` updated for Commander dispatcher semantics** — earlier
  assertions were written for Phase A.MVP's hand-rolled help/usage surface; round 1
  swapped the dispatcher to `@silvery/commander`. Test now strips ANSI before
  matching word-boundary regex, accepts Commander's exit-1-on-missing-command, and
  reads the no-args help text from stderr (not stdout).

## 0.4.1 — 2026-05-25

### Fixed

- **`src/cli.ts` mode bit (chmod 755) — fixes recurring km CI format-check failures.**
  `bun install` chmod's bin sources to 755 on every install (correct npm
  behavior). When the source was committed at 644 in 0.4.0, every install
  produced a one-line mode-only diff that dirtied the bearly submodule in
  km's working tree → km format-check assert-clean-tree gate tripped on
  every PR. Now committed at 755 so install is a no-op. See
  `@km/bearly/tribe-client-cli-source-mode-bit`.
- Sibling fix in `@bearly/llm` (`plugins/llm/src/cli.ts` had the same
  shape) — both bin sources now ship at 755.

## 0.4.0 — 2026-05-25

### Known issue (fixed in 0.4.1)

- `src/cli.ts` was committed at mode 644. `bun install` chmod-fixed it
  on every install, producing a mode-only diff that dirtied the bearly
  submodule in km's working tree. Affects all installs against the 0.4.0
  tag. Workaround for anyone pinning 0.4.0: `chmod +x
  node_modules/tribe-wire/dist/cli.mjs` post-install. Upgrade
  to 0.4.1 to fix.

### Added

- **`tribe-wire` CLI binary (Phase A.MVP of `@km/bearly/tribe-cli-unify-phase-a-substrate`).**
  The package now ships a `tribe-wire` bin entry (`./src/cli.ts` in local dev,
  `./dist/cli.mjs` post-publish). Subcommand dispatcher with `tribe-wire mcp`
  as the only subcommand in this release — runs the stdio MCP adapter
  with the same flag surface (`--name`, `--role`, `--socket`, `--account`,
  `--provider`, `--domains`) as the underlying `stdio-adapter.ts`. The
  `mcp` subcommand exists to be invocable as `tribe-wire mcp` from the bin
  entry rather than `bun packages/wire/src/stdio-adapter.ts`.
- **`tribe-wire/cli` subpath export.** Importing the cli module
  directly is supported for embedding scenarios; the bin entry is the
  primary surface.

### Not yet (deferred to Phase A.2)

- Verb subcommands (`status`, `sessions`, `send`, `log`, `retro`,
  `install`, `uninstall`, `doctor`, `lifecycle`, `hook`, …) — these
  remain in `vendor/tribe/tools/tribe-cli.ts` for now. The verb
  migration adds ~6 transitive deps from `tools/lib/tribe/`
  (`retro.ts`, `install.ts`, `hook-dispatch.ts`, `activity-watch.ts`,
  `autostart-config.ts`, `hooks/index.ts`); some are daemon-internal
  (retro reads DB directly). The scope-split was chief-approved per the
  "rename first, split later" refactor lesson — `tribe-wire mcp` ships first
  to unblock downstream consumers (`@bearly/tribe` plugin, daemon
  hardening, notification renderer), verb migration follows.

## 0.3.0 — 2026-05-25

### Added

- **`tribe-wire/stdio` subpath export.** The stdio MCP adapter
  (formerly `tools/stdio-adapter.ts`) now lives at
  `packages/wire/src/stdio-adapter.ts`. Importing the subpath runs
  the adapter's module-level bootstrap — used by `@bearly/tribe`'s
  `server.ts` so the plugin no longer ships a committed bundle.
- **`tribe-wire/lib/socket`** — tribe-flavored facade over the
  core IPC primitives. Exports `TRIBE_PROTOCOL_VERSION`, `probeDaemonPid`,
  and a `createReconnectingClient` wrapper with a default `daemonScript`
  resolver (env-var-overridable via `TRIBE_DAEMON_SCRIPT`).
- **`tribe-wire/lib/config`** — tribe arg parser + session-id /
  project-name / DB-path resolvers (moved from `tools/lib/tribe/config.ts`).
- **`tribe-wire/lib/tools-list`** — canonical MCP tools list
  (moved from `tools/lib/tribe/tools-list.ts`); the daemon now imports it
  from here as the single source of truth.
- **`tribe-wire/lib/cwd-guardrail`** — cwd policy probe and
  evaluator (moved from `tools/lib/tribe/cwd-guardrail.ts`).
- **`tribe-wire/lib/hot-reload`** — file-watch + re-exec helper
  (moved from `tools/lib/tribe/hot-reload.ts`).
- **`tribe-wire/lib/transcript`** — pure readers for
  `resolveTranscriptPath` and `readTranscriptSlug`, extracted from
  `tools/lib/tribe/session.ts` (the rest of session.ts stays in `tools/`
  because it is TribeContext-coupled).
- **`tribe-wire/lib/defang`** — vendored copy of
  `defangModelInput` from `@bearly/injection-envelope`, so the published
  tribe-client has zero plugin-cross dependencies.

### Changed

- **Package flipped public** (`"private": false`) — first publish.
- Added `@modelcontextprotocol/sdk` as a runtime dependency.

### Migration

External consumers of `tools/lib/tribe/{socket,config,tools-list,cwd-guardrail,hot-reload}.ts`
should import from `tribe-wire/lib/<x>` instead. In bearly's own
tree, that migration is already complete — `tools/tribe-daemon.ts`,
`tools/tribe-cli.ts`, `tools/bg-recall.ts`, the daemon's `tools/lib/tribe/compose/*`,
and the integration tests now all source the shared lib from
`tribe-wire/lib/<x>`. No re-export shims in the legacy paths —
they were deleted, not aliased (per `docs/lessons/refactoring.md` Case
Study 7).

## 0.2.0 — 2026-04-27

### Breaking

- **Renamed from `@bearly/daemon-spine` → `tribe-wire`.** Directory
  also renamed from `packages/daemon-spine/` → `packages/wire/`.
  Closes the "(rename pending)" annotation tracked in `hub/architecture.md`
  under the km-tribe.refactor post-close package-rename wave.

  Migration: replace `@bearly/daemon-spine` with `tribe-wire` in
  every import. Public surface (factory exports, types, log namespaces inside
  the package) is unchanged — only the import path moves.

  Internal log namespaces follow the rename:
  - `daemon-spine:client` → `tribe-client:client`
  - `daemon-spine:parser` → `tribe-client:parser`

  Rationale: the package is conceptually a "tribe client" library — it owns
  the JSON-RPC wire, the line-delimited parser, the daemon client, the
  reconnection policy, and the composition primitives (pipe, Scope, tool
  registry). The `daemon-spine` name predated the tribe vocabulary
  stabilization and confused readers ("spine of what?").

## 0.1.0 — 2026-04-26

Initial release as `@bearly/daemon-spine`. Shared Unix-socket IPC primitives
extracted from `tools/lib/tribe/socket.ts` (and the verbatim copy at
`plugins/claude/lore/lib/socket.ts`):

- JSON-RPC 2.0 wire protocol (types + helpers)
- Line-delimited JSON parser
- `connectToDaemon`, `connectOrStart`, `createReconnectingClient`
- `withDaemonCall` (deadline-bounded call, hook-friendly)
- Socket path discovery (`resolveSocketPath`, `resolvePeerSocketPath`)
- Composition primitives: `pipe`, `Scope` / `createScope`, tool registry
  (`Tool`, `ToolRegistry`, `withTools`, `withTool`)
