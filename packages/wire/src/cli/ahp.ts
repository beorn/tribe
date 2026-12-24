/**
 * #44360: `tribe ahp join <code> --origin <url> --team <slug> [--name <text>] [--json]` joins this Tribe to a Hightea team as its AHP
 * host, once. It mints the host secret (never printed), redeems the code, and stores the answer beside the secret in
 * Tribe's state folder; the daemon's ahp-host plugin starts the link at its next start.
 *
 * stdout carries only the result (the host, and the agent member the join created when it named one); a refusal goes to
 * stderr (or `{ok:false}` with --json) with its code, and the exit is nonzero: 2 for bad input, 1 for a refused join.
 * Origin and team are flags: Tribe has no Hightea config to read them from.
 *
 * #44572: a Tribe joins several teams, one folder each (`teams/<workspaceId>/`); the running daemon's host starts a new
 * team's link from its 5 s rescan. `tribe ahp leave --team <slug|ws>` moves one team's folder to `left/` and the
 * rescan stops that link alone. `tribe ahp migrate --dry-run` prints how the daemon will move a one-team folder.
 */
import type { Command } from "@silvery/commander"
import {
  AhpHostFileError,
  AhpJoinError,
  AhpLeaveError,
  ahpHostPaths,
  formatMigrationPlan,
  join,
  leaveTeam,
  planMigration,
} from "../lib/ahp-host-join.ts"
import { readFileSync } from "node:fs"
import {
  oneShotRegisterParams,
  readLaunchInboxTargetFromEnvironment,
  resolveLaunchSeat,
  unidentifiedSocketReason,
} from "../launch-seat.ts"
import { readUnverifiedTokenClaims } from "../lib/identity-token.ts"
import { callHostDoor, readAnswer, resolveHostDoor } from "../lib/agents-host-door.ts"
import { withCliDaemonClient } from "./daemon-client.ts"
import { writeJsonStdout } from "./json-output.ts"
import { mcpJsonContent } from "./mcp-json-content.ts"
import { registerProjection } from "./projection.ts"
import { visibleCliProjectionForMcp } from "../command-descriptors.ts"

const TURN_END_CLI = visibleCliProjectionForMcp("hightea.turn.end")
const CHAT_READ_CLI = visibleCliProjectionForMcp("hightea.chat.read")

/** The daemon handlers `tribe hightea ...` / `tribe ahp turn-end` call (handlers.ts TRIBE_COORD_METHODS). */
const TURN_END_METHOD = "tribe.hightea.turn.end"

export interface AhpJoinIo {
  out(line: string): void
  err(line: string): void
  json(value: unknown): Promise<void>
}

export interface AhpJoinArgs {
  readonly code?: string
  readonly origin?: string
  readonly team?: string
  /** #44621: the host's name in Hightea; absent, `<short machine name> · Tribe`. */
  readonly name?: string
  readonly json?: boolean
}

/** Returns the exit code. */
export async function runAhpJoin(
  args: AhpJoinArgs,
  io: AhpJoinIo,
  options: { readonly fetch?: typeof fetch; readonly paths?: { readonly dir: string } } = {},
): Promise<number> {
  const paths = options.paths ?? ahpHostPaths()
  try {
    const required = (name: string, value: string | undefined): string => {
      if (value === undefined || value.trim() === "") {
        throw new AhpJoinError(
          "AHP_JOIN_INPUT_MISSING",
          `${name} is required; usage: tribe ahp join <code> --origin <https://hightea> --team <slug>`,
        )
      }
      return value
    }
    const code = required("<code>", args.code)
    const origin = required("--origin", args.origin)
    const team = required("--team", args.team)
    const record = await join({
      origin,
      teamSlug: team,
      code,
      ...(args.name === undefined ? {} : { name: args.name }),
      paths,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    const { dir, ...stored } = record
    if (args.json) {
      await io.json({ ok: true, ...stored, stateDir: dir })
      return 0
    }
    io.out(
      `Joined ${record.origin} team ${team} as host ${record.hostId} (workspace ${record.workspaceId}, ${record.state}).`,
    )
    io.out(
      record.agentMemberId === undefined
        ? "agentMemberId: none (the team's answer named no agent member for this host)"
        : `agentMemberId: ${record.agentMemberId}`,
    )
    io.out(
      `Saved in ${dir}${record.home === true ? " (home team: its link asserts this computer's origin)" : ""}. A running Tribe daemon that serves a team already starts this one's link within 5 s; one that served none starts it at its next start.`,
    )
    return 0
  } catch (error) {
    const named = error instanceof AhpJoinError || error instanceof AhpHostFileError
    const code = named ? error.code : "AHP_JOIN_FAILED"
    const message = named ? error.message : `AHP_JOIN_FAILED: ${error instanceof Error ? error.message : String(error)}`
    if (args.json) await io.json({ ok: false, code, error: message })
    else io.err(`tribe ahp join: ${message}`)
    return code === "AHP_JOIN_INPUT_MISSING" ||
      code === "AHP_JOIN_INPUT_INVALID" ||
      code === "AHP_JOIN_ORIGIN_CLEARTEXT"
      ? 2
      : 1
  }
}

/**
 * #40107 / #44360 (@cto/hightea): `tribe ahp turn-end <deliveryId> --text-file <path|-> [--failed] [--json]` ends this
 * seat's Hightea turn through the daemon's existing `tribe.hightea.turn.end` handler, for a seat whose MCP adapter lacks
 * the hightea.turn.end tool. The caller is never an argument: the one connection registers as the seat its identity
 * token names (the daemon verifies the token and fans it into the live seat of that launch, as a tracked
 * `tribe send --reply` does), and the handler reads the caller from that connection. The token never enters the
 * handler's arguments or any output.
 *
 * stdout carries the daemon's answer ({ ended, posted, code? }); a refusal goes to stderr with its code (or
 * `{ok:false}` with --json), exit 1; bad input exits 2 before any daemon call.
 */
export interface AhpTurnEndArgs {
  readonly deliveryId?: string
  readonly textFile?: string
  readonly failed?: boolean
  readonly json?: boolean
}

const TURN_END_USAGE =
  "usage: tribe ahp turn-end <deliveryId> --text-file <path|-> [--failed] [--json]; exit 0 ended as asked, " +
  "1 refused or reply NOT posted, 2 bad input, 3 reply posted then the turn failed (do not post it again)"

class TurnEndRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** The connection as the token's seat, then the daemon handler on it. Returns the handler's unwrapped answer. */
async function callAsSeat(
  method: string,
  params: Record<string, unknown>,
  nothingDoneNote: string,
): Promise<Record<string, unknown>> {
  const target = readLaunchInboxTargetFromEnvironment(process.env)
  if (!target.ok) throw new TurnEndRefusal("AHP_CALLER_NOT_JOINED", target.reason)
  return withCliDaemonClient(async (client) => {
    const call = (rpcMethod: string, p: Record<string, unknown>) => client.call(rpcMethod, p)
    const seat = await resolveLaunchSeat(call, {
      launchId: target.launchId,
      idToken: target.idToken,
      persona: target.persona ?? null,
    })
    // A runtime rename changes the live session name while the token still names its spawn-time actor: register
    // under that actor so the daemon verifies it and reapplies the rename from the launch tuple (as send.ts does).
    const registered = mcpJsonContent(
      await call(
        "register",
        oneShotRegisterParams({
          name: readUnverifiedTokenClaims(target.idToken).actor,
          idToken: target.idToken,
          launchId: seat.launchId,
          launchParentPid: seat.launchParentPid,
        }),
      ),
    ) as { name?: string; identified?: unknown; identificationRefusal?: unknown } | null
    if (registered?.name !== seat.session) {
      throw new TurnEndRefusal(
        "AHP_CALLER_NOT_JOINED",
        `could not take identity ${seat.session} (assigned ${registered?.name ?? "an anonymous session"}); ${nothingDoneNote}`,
      )
    }
    const unidentified = unidentifiedSocketReason(registered)
    if (unidentified !== undefined) {
      throw new TurnEndRefusal(
        "AHP_CALLER_NOT_JOINED",
        `registered as an unidentified socket (${unidentified}); ${nothingDoneNote}`,
      )
    }
    return mcpJsonContent(await call(method, params)) as Record<string, unknown>
  }, "throw")
}

async function callTurnEndAsSeat(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return callAsSeat(TURN_END_METHOD, params, "nothing was ended")
}

/**
 * #40198 (@cto/hightea b96e0fe5 GO): read through this computer's own Hightea host door — the seat's own launch
 * token, loopback only, a loud refusal when the door is not there. No second Hightea host, no own turn, no daemon
 * round trip. `--team` must name the team this computer's host is joined to; a different team is refused by name
 * rather than silently read from the wrong workspace.
 */
async function readViaAgentsHostDoor(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const op = typeof params.op === "string" ? params.op : ""
  const resolved = resolveHostDoor()
  if (!resolved.ok) return { error: resolved.detail, code: resolved.code }
  const asked = params.team === undefined ? undefined : String(params.team)
  if (asked !== undefined && asked !== resolved.target.workspaceId) {
    return {
      error:
        `AHP_DOOR_TEAM_MISMATCH: this computer's Hightea host serves ${resolved.target.workspaceId}, not ${asked}; ` +
        "a seat reads the team its own host is joined to",
      code: "AHP_DOOR_TEAM_MISMATCH",
    }
  }
  const bounded: Record<string, unknown> = {
    ...(params.roomId === undefined ? {} : { roomId: params.roomId }),
    ...(params.limit === undefined ? {} : { limit: params.limit }),
    ...(params.before === undefined ? {} : { before: params.before }),
  }
  const tool = op === "rooms" ? "room_list" : op === "room" ? "room_read" : "thread_read"
  const toolArgs =
    op === "rooms"
      ? {}
      : op === "room"
        ? bounded
        : { ...bounded, ...(params.messageId === undefined ? {} : { messageId: params.messageId }) }
  const answer = await callHostDoor(tool, toolArgs)
  if (!answer.ok) return { error: answer.detail, code: answer.code }
  // #45850: a cut row names the call that reads it whole, so the read passes on the room, the thread's root and the
  // cursor it was paged with — the answer alone cannot say which room a message came from.
  const address = {
    ...(typeof params.roomId === "string" ? { roomId: params.roomId } : {}),
    ...(typeof params.messageId === "string" ? { messageId: params.messageId } : {}),
    ...(typeof params.before === "string" ? { before: params.before } : {}),
  }
  return readAnswer(op, answer.value, params.limit === 1, address)
}

/** Returns the exit code. */
export async function runAhpTurnEnd(
  args: AhpTurnEndArgs,
  io: AhpJoinIo,
  options: {
    readonly call?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>
    readonly readText?: (path: string) => Promise<string>
  } = {},
): Promise<number> {
  const refuse = async (code: string, message: string, exit: number): Promise<number> => {
    if (args.json) await io.json({ ok: false, code, error: message })
    else io.err(`tribe ahp turn-end: ${message}`)
    return exit
  }
  const deliveryId = args.deliveryId?.trim() ?? ""
  if (deliveryId === "") return refuse("AHP_TURN_END_INVALID", `<deliveryId> is required; ${TURN_END_USAGE}`, 2)
  if (args.failed && args.textFile !== undefined) {
    return refuse("AHP_TURN_END_INVALID", `--failed sends no reply; drop --text-file. ${TURN_END_USAGE}`, 2)
  }
  if (!args.failed && args.textFile === undefined) {
    return refuse(
      "AHP_TURN_END_INVALID",
      `--text-file <path|-> is required (your reply), or --failed if you cannot answer; ${TURN_END_USAGE}`,
      2,
    )
  }
  let text: string | undefined
  if (args.textFile !== undefined) {
    const read = options.readText ?? ((path: string) => Promise.resolve(readFileSync(path === "-" ? 0 : path, "utf8")))
    try {
      text = await read(args.textFile)
    } catch (error) {
      return refuse(
        "AHP_TURN_END_INVALID",
        `cannot read --text-file ${args.textFile}: ${error instanceof Error ? error.message : String(error)}`,
        2,
      )
    }
    if (text.trim() === "") return refuse("AHP_TURN_END_INVALID", `--text-file ${args.textFile} is empty`, 2)
  }
  const params = { deliveryId, outcome: args.failed ? "failed" : "done", ...(text === undefined ? {} : { text }) }
  let answer: Record<string, unknown>
  try {
    answer = await (options.call ?? callTurnEndAsSeat)(params)
  } catch (error) {
    const code = error instanceof TurnEndRefusal ? error.code : "AHP_TURN_END_FAILED"
    return refuse(code, `${code}: ${error instanceof Error ? error.message : String(error)}`, 1)
  }
  if (typeof answer.error === "string") {
    const code = typeof answer.code === "string" ? answer.code : "AHP_TURN_END_FAILED"
    return refuse(code, answer.error, 1)
  }
  // @cto dcca4452: the daemon answers a turn that did not go as asked with a structured {ended, posted, code} and no
  // error string, so the answer itself is read. A reply asked for and not posted fails (exit 1, nothing reached the
  // room, posting again is safe). A reply posted and then a turn error (link lost, token revoked mid-post) fails with
  // its own exit 3 and says the reply is in the room, so nobody posts it twice. --failed with no reply ends as "error"
  // by design and succeeds.
  const code = typeof answer.code === "string" ? answer.code : undefined
  const asked = text !== undefined
  const posted = answer.posted === true
  if (asked && !posted) {
    const why = code ?? "AHP_REPLY_NOT_POSTED"
    const message = `${why}: the reply was NOT posted (the turn ended ${String(answer.ended)}); nothing reached the room`
    if (args.json) await io.json({ ...answer, ok: false, code: why, error: message })
    else io.err(`tribe ahp turn-end: ${message}`)
    return 1
  }
  if (asked && answer.ended !== "complete") {
    const why = code ?? "AHP_TURN_END_FAILED"
    const message = `${why}: the reply IS posted in the room, then the turn ended ${String(answer.ended)}; do not post it again`
    if (args.json) await io.json({ ...answer, ok: false, code: why, error: message })
    else io.err(`tribe ahp turn-end: ${message}`)
    return TURN_END_POSTED_THEN_FAILED
  }
  if (args.json) await io.json(answer)
  else io.out(`ended: ${String(answer.ended)}, posted: ${String(answer.posted)}${code ? `, code: ${code}` : ""}`)
  return 0
}
/** `tribe ahp turn-end` exit status when the reply reached the room but the turn then ended in an error. */
export const TURN_END_POSTED_THEN_FAILED = 3

/**
 * #44921 (@cto ec92988d / d4342d59): `tribe hightea read` reads Hightea rooms, room messages, or a thread for this
 * seat without a mention, using the daemon's `tribe.hightea.chat.read` handler. Caller identity comes strictly from
 * the launch identity token (never an argument); no Hightea token ever leaves daemon memory.
 */
export interface HighteaReadArgs {
  readonly rooms?: boolean
  readonly room?: string
  readonly thread?: string
  readonly team?: string
  readonly limit?: string
  readonly before?: string
  readonly json?: boolean
}

const HIGHTEA_READ_USAGE =
  "usage: tribe hightea read (--rooms | --room <roomId> [--thread <messageId>]) [--team <slug|ws>] [--limit <1..50>] [--before <cursor>] [--json]"

/** Returns the exit code (0 ok, 1 refused/failed, 2 bad input). */
export async function runHighteaRead(
  args: HighteaReadArgs,
  io: AhpJoinIo,
  options: {
    readonly call?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>
  } = {},
): Promise<number> {
  const refuse = async (code: string, message: string, exit: number): Promise<number> => {
    if (args.json) await io.json({ ok: false, code, error: message })
    else io.err(`tribe hightea read: ${message}`)
    return exit
  }
  const rooms = args.rooms === true
  const roomId = args.room?.trim()
  const messageId = args.thread?.trim()
  if (args.room !== undefined && roomId === "") {
    return refuse("AHP_CHAT_READ_INVALID", `--room must be a non-empty room id; ${HIGHTEA_READ_USAGE}`, 2)
  }
  if (args.thread !== undefined && messageId === "") {
    return refuse("AHP_CHAT_READ_INVALID", `--thread must be a non-empty message id; ${HIGHTEA_READ_USAGE}`, 2)
  }
  if (rooms && (roomId !== undefined || messageId !== undefined)) {
    return refuse(
      "AHP_CHAT_READ_INVALID",
      `--rooms cannot be combined with --room or --thread; ${HIGHTEA_READ_USAGE}`,
      2,
    )
  }
  if (!rooms && roomId === undefined) {
    return refuse(
      "AHP_CHAT_READ_INVALID",
      messageId !== undefined
        ? `--thread requires --room <roomId>; ${HIGHTEA_READ_USAGE}`
        : `pick one of --rooms, --room <roomId>, or --room <roomId> --thread <messageId>; ${HIGHTEA_READ_USAGE}`,
      2,
    )
  }
  const team = args.team?.trim()
  if (args.team !== undefined && team === "") {
    return refuse("AHP_CHAT_READ_INVALID", `--team must be a non-empty slug or workspace id; ${HIGHTEA_READ_USAGE}`, 2)
  }
  const before = args.before?.trim()
  if (args.before !== undefined && before === "") {
    return refuse("AHP_CHAT_READ_INVALID", `--before must be a non-empty cursor; ${HIGHTEA_READ_USAGE}`, 2)
  }
  let limit: number | undefined
  if (args.limit !== undefined) {
    const parsed = Number(args.limit)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
      return refuse(
        "AHP_CHAT_READ_INVALID",
        `--limit must be an integer between 1 and 50, not ${JSON.stringify(args.limit)}`,
        2,
      )
    }
    limit = parsed
  }
  const op = rooms ? "rooms" : messageId !== undefined ? "thread" : "room"
  const params: Record<string, unknown> = {
    op,
    ...(roomId === undefined ? {} : { roomId }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(team === undefined ? {} : { team }),
    ...(limit === undefined ? {} : { limit }),
    ...(before === undefined ? {} : { before }),
  }
  let answer: Record<string, unknown>
  try {
    answer = await (options.call ?? readViaAgentsHostDoor)(params)
  } catch (error) {
    const code = error instanceof TurnEndRefusal ? error.code : "AHP_CHAT_READ_FAILED"
    return refuse(code, `${code}: ${error instanceof Error ? error.message : String(error)}`, 1)
  }
  if (typeof answer.error === "string") {
    const code = typeof answer.code === "string" ? answer.code : "AHP_CHAT_READ_FAILED"
    return refuse(code, answer.error, 1)
  }
  if (args.json) {
    await io.json(answer)
    return 0
  }
  if (typeof answer.summary === "string") io.out(answer.summary)
  if (answer.op === "rooms" && Array.isArray(answer.rooms)) {
    for (const row of answer.rooms as Array<Record<string, unknown>>) {
      const slug = typeof row.slug === "string" ? `#${row.slug}` : String(row.name ?? row.id ?? "")
      const last = typeof row.lastMessageAt === "string" ? ` (last: ${row.lastMessageAt})` : ""
      io.out(`  ${String(row.id)}  ${String(row.kind ?? "room")}  ${slug}${last}`)
    }
  } else if (answer.op === "room" && Array.isArray(answer.messages)) {
    for (const msg of answer.messages as Array<Record<string, unknown>>) {
      io.out(`[${String(msg.at ?? "")}] ${String(msg.author ?? "")} (${String(msg.id ?? "")}):`)
      io.out(String(msg.text ?? ""))
    }
    if (answer.more === true && typeof answer.older === "string") {
      io.out(`older cursor: ${answer.older}`)
    }
  } else if (answer.op === "thread") {
    const root = answer.root as Record<string, unknown> | undefined
    if (root) {
      io.out(`ROOT [${String(root.at ?? "")}] ${String(root.author ?? "")} (${String(root.id ?? "")}):`)
      io.out(String(root.text ?? ""))
    }
    if (Array.isArray(answer.replies)) {
      for (const reply of answer.replies as Array<Record<string, unknown>>) {
        io.out(`REPLY [${String(reply.at ?? "")}] ${String(reply.author ?? "")} (${String(reply.id ?? "")}):`)
        io.out(String(reply.text ?? ""))
      }
    }
    if (answer.more === true && typeof answer.older === "string") {
      io.out(`older cursor: ${answer.older}`)
    }
  }
  return 0
}

/** #44572: `tribe ahp leave --team <slug|ws> [--json]`. Returns the exit code. */
export async function runAhpLeave(
  args: { readonly team?: string; readonly json?: boolean },
  io: AhpJoinIo,
  options: { readonly paths?: { readonly dir: string }; readonly now?: Date } = {},
): Promise<number> {
  const root = (options.paths ?? ahpHostPaths()).dir
  const team = args.team?.trim() ?? ""
  try {
    if (team === "") {
      throw new AhpLeaveError(
        "AHP_LEAVE_UNKNOWN",
        "--team <slug|workspaceId> is required; usage: tribe ahp leave --team <slug|ws>",
      )
    }
    const left = leaveTeam(root, team, options.now)
    if (args.json) await io.json({ ok: true, ...left })
    else {
      io.out(`Left team ${left.slug ?? left.workspaceId} (${left.workspaceId}): its folder is kept in ${left.to}.`)
      io.out("A running Tribe daemon stops this team's link within 5 s; every other team's link stays up.")
    }
    return 0
  } catch (error) {
    const named = error instanceof AhpLeaveError || error instanceof AhpHostFileError
    const code = named ? error.code : "AHP_LEAVE_FAILED"
    const message = named
      ? error.message
      : `AHP_LEAVE_FAILED: ${error instanceof Error ? error.message : String(error)}`
    if (args.json) await io.json({ ok: false, code, error: message })
    else io.err(`tribe ahp leave: ${message}`)
    return team === "" ? 2 : 1
  }
}

/** #44572: `tribe ahp migrate --dry-run [--json]`: what the daemon's next start moves; changes nothing. */
export async function runAhpMigrate(
  args: { readonly dryRun?: boolean; readonly json?: boolean },
  io: AhpJoinIo,
  options: { readonly paths?: { readonly dir: string } } = {},
): Promise<number> {
  const root = (options.paths ?? ahpHostPaths()).dir
  if (!args.dryRun) {
    const message =
      "AHP_MIGRATE_DAEMON_ONLY: the Tribe daemon migrates at its next start, holding the host lock; pass --dry-run to see the moves"
    if (args.json) await io.json({ ok: false, code: "AHP_MIGRATE_DAEMON_ONLY", error: message })
    else io.err(`tribe ahp migrate: ${message}`)
    return 2
  }
  try {
    const plan = planMigration(root)
    if (args.json) await io.json({ ok: true, root, ...plan })
    else for (const line of formatMigrationPlan(root, plan)) io.out(line)
    return 0
  } catch (error) {
    const named = error instanceof AhpHostFileError
    const code = named ? error.code : "AHP_MIGRATE_FAILED"
    const message = named
      ? error.message
      : `AHP_MIGRATE_FAILED: ${error instanceof Error ? error.message : String(error)}`
    if (args.json) await io.json({ ok: false, code, error: message })
    else io.err(`tribe ahp migrate: ${message}`)
    return 1
  }
}

const stdio: AhpJoinIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  json: (value) => writeJsonStdout(value),
}

async function turnEnd(
  deliveryId: string,
  opts: { textFile?: string; failed?: boolean; outcome?: string; json?: boolean },
): Promise<void> {
  if (opts.outcome !== undefined && opts.outcome !== "done" && opts.outcome !== "failed") {
    console.error(`turn-end: --outcome must be done or failed, not '${opts.outcome}'`)
    process.exitCode = 2
    return
  }
  if (opts.failed === true && opts.outcome === "done") {
    console.error("turn-end: --failed and --outcome done disagree; give one")
    process.exitCode = 2
    return
  }
  process.exitCode = await runAhpTurnEnd(
    {
      deliveryId,
      textFile: opts.textFile,
      failed: Boolean(opts.failed) || opts.outcome === "failed",
      json: Boolean(opts.json),
    },
    stdio,
  )
}

export function registerAhpCommands(program: Command): void {
  const ahp = program.command("ahp").description("This Tribe as an AHP host for one or more Hightea teams")
  ahp
    .command("join")
    .description("Join one more Hightea team as its AHP host, with a host code from the team's Add a computer dialog")
    .argument("[code]", "the one-use host code (lives 10 minutes)")
    .option("--origin <url>", "the team's Hightea address, e.g. https://hightea.example")
    .option("--team <slug>", "the team's slug")
    .option("--name <text>", "this host's name in Hightea (default: `<short machine name> · Tribe`; 1-64 characters)")
    .option("--json", "Emit machine-readable JSON", false)
    .action(
      async (code: string | undefined, opts: { origin?: string; team?: string; name?: string; json?: boolean }) => {
        process.exitCode = await runAhpJoin(
          {
            code,
            origin: opts.origin,
            team: opts.team,
            ...(opts.name === undefined ? {} : { name: opts.name }),
            json: Boolean(opts.json),
          },
          {
            out: (line) => process.stdout.write(`${line}\n`),
            err: (line) => process.stderr.write(`${line}\n`),
            json: (value) => writeJsonStdout(value),
          },
        )
      },
    )
  ahp
    .command("leave")
    .description("Leave one Hightea team: its folder moves to left/ and the running host stops that team's link only")
    .option("--team <slug|ws>", "the team's slug (as joined) or workspace id")
    .option("--json", "Emit machine-readable JSON", false)
    .action(async (opts: { team?: string; json?: boolean }) => {
      process.exitCode = await runAhpLeave({ team: opts.team, json: Boolean(opts.json) }, stdio)
    })
  ahp
    .command("migrate")
    .description("Show how the daemon moves a one-team ahp-host folder into teams/<workspaceId>/ (changes nothing)")
    .option("--dry-run", "print the moves; required (the daemon itself migrates at its next start)", false)
    .option("--json", "Emit machine-readable JSON", false)
    .action(async (opts: { dryRun?: boolean; json?: boolean }) => {
      process.exitCode = await runAhpMigrate({ dryRun: Boolean(opts.dryRun), json: Boolean(opts.json) }, stdio)
    })
  registerProjection(
    ahp
      .command("turn-end")
      .description(
        "End this seat's Hightea turn: post the reply and finish the turn (for a seat without the hightea.turn.end tool). " +
          "The caller is this seat's own Tribe identity, never an argument.",
      ),
    TURN_END_CLI,
  ).action(turnEnd)
}

/** #44921 (@cto ec92988d condition 1): seat-facing Hightea commands (`tribe hightea read`, `tribe hightea turn-end`). */
export function registerHighteaCommands(program: Command): void {
  const hightea = program.command("hightea").description("Read Hightea chats and end Hightea turns as this seat")
  registerProjection(
    hightea
      .command("read")
      .description(
        "Read Hightea rooms, room messages, or a thread for this seat without waiting for a mention. " +
          "Caller identity is this seat's Tribe identity, never an argument.",
      ),
    CHAT_READ_CLI,
  ).action(
    async (opts: {
      rooms?: boolean
      room?: string
      roomId?: string
      thread?: string
      messageId?: string
      team?: string
      limit?: string
      before?: string
      json?: boolean
    }) => {
      if (
        (opts.room !== undefined && opts.roomId !== undefined) ||
        (opts.thread !== undefined && opts.messageId !== undefined)
      ) {
        console.error("hightea read: --room/--room-id and --thread/--message-id are one option each; give one")
        process.exitCode = 2
        return
      }
      process.exitCode = await runHighteaRead(
        {
          rooms: Boolean(opts.rooms),
          ...((opts.room ?? opts.roomId) === undefined ? {} : { room: opts.room ?? opts.roomId }),
          ...((opts.thread ?? opts.messageId) === undefined ? {} : { thread: opts.thread ?? opts.messageId }),
          ...(opts.team === undefined ? {} : { team: opts.team }),
          ...(opts.limit === undefined ? {} : { limit: opts.limit }),
          ...(opts.before === undefined ? {} : { before: opts.before }),
          json: Boolean(opts.json),
        },
        stdio,
      )
    },
  )
  registerProjection(
    hightea
      .command("turn-end")
      .description(
        "End this seat's Hightea turn: post the reply and finish the turn. " +
          "The caller is this seat's own Tribe identity, never an argument.",
      ),
    TURN_END_CLI,
  ).action(turnEnd)
}
