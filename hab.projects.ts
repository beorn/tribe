import { DEFAULT_INBOX_WAIT_READINESS_MS } from "./packages/wire/src/lib/inbox-wait-options.ts"

/**
 * Wire's MCP stdio adapter as a structural declaration (32327 R1, @cto option (b) 2026-11-17): the value an agent kind
 * lowers into the MCP server a seat mounts. Ag owns the input type (`TribeMcpDeclaration`, @ag/harness/acp-proxy), the
 * selection by `kind` and the lowering, and its test proves this value assignable to that type; Wire imports nothing
 * from Ag. The `wire` service below stays the one service definition.
 *
 * `entry` is relative to this package, so a consumer resolves it against the package source it recorded, never the
 * agent's cwd. Only the three socket selectors are copied from `options.env`, so the adapter dials the socket the daemon
 * serves (`stateRoots` below); the seat's identity, account, filter and forwarded authority stay with the launch. Pure:
 * it reads no ambient environment and starts nothing.
 */
export function wireMcp(options: { readonly env?: Readonly<Record<string, string | undefined>> } = {}) {
  const env: { TRIBE_SOCKET?: string; XDG_RUNTIME_DIR?: string; HOME?: string } = {}
  for (const selector of ["TRIBE_SOCKET", "XDG_RUNTIME_DIR", "HOME"] as const) {
    const value = options.env?.[selector]
    if (value !== undefined) env[selector] = value
  }
  return {
    kind: "tribe-stdio" as const,
    name: "tribe",
    entry: "./plugins/claude/server.ts",
    ...(Object.keys(env).length === 0 ? {} : { env }),
  }
}

export default {
  wire: {
    owner: "@chief",
    // #43729 / #42019: wire is a headless daemon whose edge-alert emitters write canonical #31086 Q1 JSONL lines to
    // stdout; pty: false runs it under Hab's pipe supervisor so stdout/stderr land in <sessionDir>/stdio.log where the
    // controller alert tick evaluates them (under pty: "hab" they landed in habcp.log while stdio.log stayed empty).
    pty: false as const,
    // --idle-quit-after never: this daemon never stops itself. Set 2026-08-11
    // (as `--quit-timeout -1`; flag renamed 2026-08-12, old name still parses).
    //
    // The 1800s default took the whole fleet's coordination rail down. Every client disconnects
    // at once during a seat-relaunch sweep — routine here, and indistinguishable from idleness
    // from inside the daemon. hab then counts each clean exit as a service FAILURE, so a few
    // idle windows exhausted wire's restart budget and suppressed the service outright: an
    // on-demand convenience became an outage no restart could clear.
    //
    // A long timeout was the first fix and it was reasoning from a hazard that does not exist.
    // The worry was an ORPHANED daemon outliving an ungraceful teardown, holding the socket and
    // rejecting every replacement (a starting daemon defers to the incumbent and exits). But hab
    // attaches a REAPER to each service — `cat >/dev/null` blocking on stdin, then
    // `kill -TERM -$pgid` — a dead-man's switch that fires when the supervisor dies, gracefully
    // or not. Orphans are already handled, so idle-quit buys nothing here and only risks the
    // outage above.
    //
    // ON THE COMMAND LINE, not env: co-located with what it configures, and visible in `ps`, so
    // a running daemon's actual value is readable from outside it. The equivalent env var sat
    // unwired for hours and nothing could see that. Belt-and-braces: the daemon also defaults
    // to `never` on its own whenever HAB_SERVICE_NAME is present and no explicit knob is set.
    command: "bun vendor/tribe/packages/daemon/src/daemon.ts --idle-quit-after never",
    // 29271 (@cto b118aa8e): wire owns its structured log at the daemon's date-stamped activity stream. The
    // directory is the one the daemon's own writer derives (`activityLogDir`, wire/src/activity-log-contract.ts:
    // `<HOME>/.local/share/tribe`), written here as the same `$HOME` reference rather than that module's code: a
    // Hab config module is PURE and may not import executable code or read the ambient process. The `*` keeps a plan
    // evaluated today from freezing on today's file, and `hab log wire` resolves the newest match by mtime. The
    // daemon's own `TRIBE_ACTIVITY_LOG=<path>|off` override is a test/dev escape and is not reflected here.
    log: "$HOME/.local/share/tribe/activity-*.jsonl",
    env: {
      TRIBE_DUPLICATE_INCIDENT_OWNER: "@chief",
      TRIBE_DUPLICATE_YIELD_MODE: "observe",
      // #41051 (@cto 304459f5, option B): an unverified session (the operator's Mac or phone) never joins Wire; its
      // refused send names where it can reach a seat instead, and the sender relays that word for word.
      TRIBE_UNVERIFIED_SEND_ROUTE: "To reach {to}, write in its Hightea room or on Telegram to @chief/chat.",
      // 32959 seat rename Step A: @cpo/update -> @chief/update, @cpo/terminal -> @cpo/term. Bounce rows, never refuse:
      // both names stay live through the overlap, and a bounce fires only while the old name has no connected,
      // PID-live transport (delivery-resolution.ts resolveDelivery), so a live @cpo/update keeps its own mail.
      TRIBE_DELIVERY_FALLBACKS:
        '[{"name":"@fleet","to":"@chief","action":"refuse"},{"name":"@ci","to":"@chief"},{"name":"@yrd","to":"@chief","action":"refuse"},{"name":"@fable/0","to":"@chief","action":"refuse"},{"name":"@fable/1","to":"@chief","action":"refuse"},{"name":"@cpo/update","to":"@chief/update"},{"name":"@cpo/terminal","to":"@cpo/term"}]',
    },
    // oxfmt-ignore
    stateRoots: ["${TRIBE_DB:-${XDG_DATA_HOME:-$HOME/.local/share}/tribe/tribe.db}", "${TRIBE_SOCKET:-${XDG_RUNTIME_DIR:-$HOME/.local/share/tribe}/tribe.sock}"],
    // 27871 AC2: DECLARE wire's own probe budget so hab's bound outlasts it. The CLI gives its client a 10 s connect
    // deadline and a 10 s per-call deadline (client.ts, `callTimeoutMs`), so a loaded or half-open socket can take
    // ~20 s before `tribe health --json` prints its OWN hab-service-health/2 document and exits. At hab's 15 s
    // default the probe was killed first, so the reader saw hab's kill (or, on the exit path before 27871 AC1,
    // nothing at all) instead of wire's own answer. 25 s covers the CLI's worst case with headroom; a bound at or
    // above `intervalMs` is refused, and wire declares no interval.
    health: {
      command: "tribe health --json",
      timeoutMs: 25_000,
      readyWithinMs: DEFAULT_INBOX_WAIT_READINESS_MS,
    },
    // 29498 (@cto 15092986): compare the loaded closure before restarting on a promotion. The 28691
    // every-promotion rule covered spawned Hab and verifier dependencies that now follow call-time promotion
    // pointers (28921). The controller restarts on a changed or unmeasured closure and on a moved unit definition.
    // Bearly and Loggily are declared because Wire loads them in process; the /6 digest measures their reached
    // paths and loaded install bytes. Accountly's spawned Ag is a separate call-time-pointer follow-up (29513).
    landingMigration: {
      mechanism: "restart-at-promotion" as const,
      additionalComponents: ["vendor/bearly", "vendor/loggily"] as const,
    },
    sourceDigest: "bun-closure" as const,
  },
}
