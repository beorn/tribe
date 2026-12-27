# tribe-wire

Tribe wire client library + unified `tribe-wire` CLI binary. Connects to the
Tribe daemon via Unix-socket IPC over JSON-RPC 2.0.

Package-runner entrypoint:

```bash
bunx tribe-wire mcp --socket /path/to/tribe.sock
npx -y tribe-wire mcp --socket /path/to/tribe.sock
```

If installed globally, the command is still `tribe-wire`:

```bash
tribe-wire mcp --socket /path/to/tribe.sock
tribe-wire status
```

> Install from npm; a git install resolves the TypeScript source and runs only under Bun.

## What's in the box

This package is the **wire/protocol surface** for the tribe daemon —
everything an external coding agent (Claude Code, Codex, Gemini, etc.) needs
to participate in a tribe without bundling the daemon itself.

### `tribe-wire` CLI

12 protocol verbs that read or send via the daemon's Unix socket. Each is a thin RPC wrapper:

| Family         | Verbs                                                                        | What it does                                                                                                               |
| -------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| read/inspect   | `status`, `sessions`, `pending`, `log`, `health`, `inbox-status`, `activity` | Query daemon state — who's connected, what's pending, what's been said, daemon health, the unified activity log            |
| send/messaging | `send`, `retro`                                                              | Send tribe messages (DM or broadcast), generate a retro                                                                    |
| MCP adapter    | `mcp` (argv-forwarded; not Commander-parsed)                                 | Bridges Claude Code's stdio MCP wire to the tribe daemon's Unix socket — the entry point referenced by `.mcp.json` configs |

```bash
tribe-wire --help                                 # full Commander help + addHelpText MCP-adapter hint
tribe-wire status                                 # active sessions with uptime + last-seen
tribe-wire members --all                          # JSON registration history, connector transport and mailbox READ progress
tribe-wire repair --reap-stale-transports --json # bounded stale connection-row repair with reason counts
tribe-wire send ci-reports 'Tests passed' --type=notify --anonymous
tribe-wire send ci-reports 'Build failed' --type=notify --delivery=pull --anonymous
tribe-wire retro --since 2h --format markdown
tribe-wire mcp --name '@bob' --role member    # argv-forwarded; what .mcp.json invokes
```

From a standalone shell, use `--anonymous` for an untracked notification
or verdict to one mailbox such as `ci-reports`. To message a managed seat
such as `@alice`, send from a managed session and omit `--anonymous`.
The daemon identifies the sender. A successful send means the daemon
accepted the message. The recipient may still be offline.

`send --delivery push|pull` classifies one message independently of the
recipient session's delivery mode. `push` is the default and permits live
channel fanout; `pull` persists the message for inbox reads without a channel
wakeup. Delivery classification is orthogonal to semantic ball tracking: only
the message type and `--request` decide whether a pending ball opens.
For tracked work, `--type status --ref <request-or-message-id>` records a
non-closing TAKING receipt and removes the ball from idle/wait attention while
leaving it open. Final disposition is `--type response --reply <id>`; the
reported tracker `closed` count proves settlement.

Ordinary direct statuses remain quiet in the actionable inbox projection.
`tribe-wire inbox-status --json` also reports `open_request_status_count` and
`latest_open_request_status_seq`: retained owner-to-requester status **messages**
threading open requests you sent or received. The count survives inbox drains,
cursor repair and archival; settlement removes that request's statuses from
the count. The latest sequence describes the current set, is not a cursor,
and can decrease after settlement. Neither field proves a model read the content.
Known empty is `0`/`null`; an unknown session or missing original request source
is `null`/`null`. The human CLI reports unavailable if an older daemon omits
these fields. Incidents, uncorrelated statuses and settled-request history are
excluded, so zero does not mean no quiet messages exist. Recover a request's
statuses with `tribe-wire log --ref-prefix <request-id> --json`.

Launch controllers can set `TRIBE_FILTER_MODE=focus|normal|ambient` on the MCP
stdio or loopback-HTTP adapter. The preference is persisted during registration,
before the session becomes eligible for push fanout. `focus` keeps every message fetchable but
only wakes for the canonical actionable types: `request`, `query`, `assign`,
and `verdict`. This is a generic session preference; role policy belongs to the
launch controller, not the Tribe daemon.

**A wait reports; it does not consume.** `inbox-wait` retires no row and never
advances the mailbox cursor, so a row a wait returned stays fetch-visible and
unread until the caller's own read acknowledges it — a default `fetch` (receipt
on) or `tribe-wire inbox --consume --json`. Plain `inbox` peeks, and it says so:
a peek neither acknowledges the mailbox nor counts as the seat's read, so the
fleet watcher can still see the demand (37516).
Before a new wait, read your mailbox with that command; history/IDs inspection
does not acknowledge it. See `tribe-wire fetch --help` for small history pages,
continuation metadata and complete file output. A woken chunk also hands back a
baseline covering every row it delivered, so a resumed wait does not re-wake on
rows already handed over (28911). The daemon test
`inbox-wait.test.ts › does not retire the row it reports` pins both halves:
the row stays unread and the cursor stays where it was.

### Doctor

`tribe-wire doctor` checks daemon identity, protocol versions, membership and
the coordination rail. `--json` emits one report document. Exit codes are
0 for OK, 3 for warnings only, 1 for a critical failure and 2 for UNKNOWN;
UNKNOWN takes precedence over every other check. An absent daemon produces an
UNKNOWN report naming the socket, retaining contributed checks in `--json`.
`--fix` prints remedies without restarting or repairing anything.

Hosts can contribute read-only facts through the existing CLI entry:

```ts
import { main } from "tribe-wire/cli"

const code = await main(process.argv, {
  doctorSections: async () => [
    {
      name: "my-host",
      checks: { config: { severity: "WARNING", diagnosis: "optional config is absent" } },
    },
  ],
})
process.exitCode = code
```

Wire invokes the provider only after accepting the doctor arguments, awaits it
and adds its named `sections` to JSON. Existing integrity fields stay at the
top level. Collection errors produce an UNKNOWN `extensions.collection` check
with the error details. Wire uses one renderer and verdict table for every
section; a host does not need its own doctor parser or formatter.

### Library exports

Outside tribe's own packages, import the narrowest subpath. The root barrel
selects the full 44-file runtime graph. Each name has one subpath:

| Need                                                                                  | Import                              | Runtime closure |
| ------------------------------------------------------------------------------------- | ----------------------------------- | --------------: |
| Launch identity and environment projection                                            | `tribe-wire/launch-environment`     |               1 |
| Connect to the daemon, reconnect, socket paths, launch registration, JSON-RPC framing | `tribe-wire/client`                 |              16 |
| Trust tiers for senders and topics                                                    | `tribe-wire/trust`                  |               1 |
| Shared protocol records, constants, incident keys, and pure MCP result parsing        | `tribe-wire/records`                |              10 |
| Send as the current launch's identity, with daemon outcome handling                   | `tribe-wire/service-send`           |              18 |
| Read the daemon's ambient environment names for a fixture                             | `tribe-wire/lib/daemon-environment` |               6 |

`service-send` alone reaches `src/service-send.ts`, `src/launch-seat.ts`, and
`src/cli/mcp-json-content.ts`; `client` reaches none of those three. Keep this
named service-only set current when adding a file to it. The reviewed baseline
is [`closure-baseline.jsonl`](closure-baseline.jsonl). Remeasure and check the
closure budgets with
`@in -- bun vitest run --project vendor vendor/tribe/packages/wire/tests/sub-barrels.test.ts`.
For a new external need, add the name to its defining module's subbarrel if
that adds no client edge and stays within its measured closure. Otherwise
export a `./lib/<module>` leaf. Add a top-level subbarrel only for a coherent
multi-file API; never re-export one subpath from another.

```ts
import { connectToDaemon, resolveSocketPath } from "tribe-wire/lib/socket"
import { TRIBE_PROTOCOL_VERSION } from "tribe-wire/lib/socket"
import { deriveTribePersonaLaunchIdentity } from "tribe-wire/lib/persona-launch-identity"
```

JSON-RPC client, reconnecting client, line parser, composition primitives (pipe / Scope / Tool registry), and the canonical provider-launch + persona derivation shared by wire and durable writer consumers. See `src/lib/socket.ts` and `src/lib/persona-launch-identity.ts`.

**Delivery acknowledgement.** Protocol 11 registration and join replies report
`transportDelivery` for the calling connection and `delivery` for its session.
The session stays push while a connected writable push transport exists; a pull
bootstrap or CLI sibling keeps its own pull mode and receives no channel fanout.
The daemon applies an adapter's exit record before making that transport eligible.

The stdio adapter exposes confirmed own delivery through `tools/list` metadata
and its existing startup banner. Before a valid ACK, after disconnect, or after
a refused join, it reports pull with an acknowledgement cause and keeps tools
available. Initialize tells the model to read its turn-start inbox until that
banner confirms delivery. Bootstrap certifies its own pull ACK even beside a
push sibling; protocol 10's no-ACK compatibility path still requires stored pull
and is removed when version 10 leaves the supported window.

`members` returns `tribe-members/2`: registration, connector transport, mailbox
authority and canonical mailbox READ progress are separate observations. Default
contains connected rows plus each otherwise absent name's latest nonfinished
durable registration; `--all` adds retained history. A row is not an agent-life
verdict, and this envelope publishes no Hab supervisor PID or agent `alive` flag.
`owner_state` describes the connector owner only; without a current connector
it is unknown. `last_seen_sec` remains activity age, not a READ receipt.

`mailbox_progress` carries the actual canonical READ timestamp, age and
mailbox-name scope, or explicit unobserved fields. A read is not attributed to
a particular launch merely because it appears on a historical sibling. A
successful `join` acknowledges registration; bootstrap's useful-turn evidence
is separate. A working CLI inbox reader needs no persistent socket, and
missing transport alone is not a reason to declare the agent dead or reconnect.
Confirm provider MCP failures through an actual failed call and use independent
runtime evidence when process life matters. The separate `health.members`
contract is unchanged; its legacy fields are not part of `members`.

A supervised plugin adapter's exits outlive the host's MCP log. The plugin
supervisor appends one JSON line per adapter exit (`at`, `adapter_pid`, `code`,
`signal`, `decision` of `retry` / `stop` / `host-stop` / `clean-exit` /
`nested-host-refused`, plus
`attempt` and `retry_delay_ms` for a restart, and `reason` for a terminal
refusal that records why it stopped without retrying) to
`tribe-adapter-exits.jsonl` in the launch's state directory,
`AG_HOST_SESSION_STATE_DIR`. `members --all` names that file as
`adapter_exit_record` on the seat's row, connected or not. A cold-start give-up

- the daemon published no landing root within the supervisor's startup window -
  records the same row with a null pid, code and signal, so it is never only a
  line in the host's own MCP log; its `reason` carries the refusal and, because
  the row is what the reader of a dark seat actually sees, the host-neutral
  remedy. It is also the row that explains a cursor seat that has gone dark:
  after a daemon restart a claude or codex seat re-registers its transport on its
  own, a cursor seat does not, so its endpoint stays disconnected until the seat
  is relaunched - the recovery measured on that seat, where a pane-level MCP
  toggle did not work (`hh-hab up <seat> --relaunch`). A line that cannot be
  written, including for a launch with no state directory, is reported on the
  supervisor's own stderr.

Each emitted row also carries `instance_id`: the canonical `session@generation`
from the same launch identity token, read through the existing file-first token
reader and captured once when the stable supervisor resolves its record target.
Child adapter replacement does not change that captured instance. These are
unverified diagnostic claims, not signature verification or authorization.
An absent, unreadable or malformed identity writes `instance_id: null` and names
the attribution gap once on the supervisor's stderr; it does not disable ending
writes or standalone operation. No ambient generation is substituted and no old
row is backfilled. A supervisor must start with the updated writer to emit this
field; replacing only its adapter child does not reload the writer module.

Service principals declare `principalClass: "service"` when registering through
`connectTribeLaunch`. They are attributed senders with their own bare names,
such as `telegram` and `state-project-watch`; they are never claimable seats,
refilled workers, or owners of standing duties. Their launch authority lasts
only while the service owner's connection remains open. A CLI connection
cannot extend that lifetime. After a disconnect, the service must register
again before sending; its name preserves attribution across runs, while each
new process mints fresh launch proof. Agent principals retain their existing
disconnected launch recovery. Registration must acknowledge the service class,
so an older daemon fails explicitly instead of granting agent recovery semantics.

When known addressable durable launch rows have no authenticated transport,
both `members` and `health` include `membership_discrepancy` with the connected
durable-launch, known durable-launch, and missing counts plus the affected
launch identities. `health` reports retained disconnected `unknown-*` launch
rows separately as the bounded `anonymous_disconnected` count; they do not
inflate the addressable wedge or membership projections. Connection-scoped
sessions do not inflate either comparison. The projection deliberately says
`missing-transport`: it does not infer that the agent itself is absent.

This is deliberately a projection fix. Refusing unnamed registration would
silently remove Tribe from legitimate manual launches, while reaping retained
launch rows would discard durable provenance and introduce a second lifetime
policy. Launchers that should not join Tribe must suppress the join upstream.

## Surface delineation — protocol vs dev tooling

If a verb belongs on the daemon protocol, it lives **here**. If a verb owns
daemon lifecycle, it belongs in `tribe-daemon`. If a verb is host-specific, it
belongs in that host plugin.

This split is intentional. Standalone npm consumers should not pull in the
daemon, recall wiring, or host-specific hook router just to talk to a daemon.
The protocol verbs above are sufficient for any external agent that wants to
participate in a tribe; daemon lifecycle, install, and hook integration move
to daemon/plugin surfaces.

The read/send/descriptor verb split follows an internal May 2026 CLI-unification decision; `command-descriptors.ts` keeps the CLI and MCP tool list in lockstep.

## License

MIT
