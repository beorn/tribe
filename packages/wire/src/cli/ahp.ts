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
import { oneShotRegisterParams, readLaunchInboxTargetFromEnvironment, resolveLaunchSeat } from "../launch-seat.ts"
import { readUnverifiedTokenClaims } from "../lib/identity-token.ts"
import { withCliDaemonClient } from "./daemon-client.ts"
import { writeJsonStdout } from "./json-output.ts"
import { mcpJsonContent } from "./mcp-json-content.ts"

/** The daemon handler `tribe ahp turn-end` calls (handlers.ts TRIBE_COORD_METHODS.highteaTurnEnd). */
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

/** The connection as the token's seat, then the handler on it. Returns the handler's unwrapped answer. */
async function callTurnEndAsSeat(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const target = readLaunchInboxTargetFromEnvironment(process.env)
  if (!target.ok) throw new TurnEndRefusal("AHP_CALLER_NOT_JOINED", target.reason)
  return withCliDaemonClient(async (client) => {
    const call = (method: string, p: Record<string, unknown>) => client.call(method, p)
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
    ) as { name?: string } | null
    if (registered?.name !== seat.session) {
      throw new TurnEndRefusal(
        "AHP_CALLER_NOT_JOINED",
        `could not take identity ${seat.session} (assigned ${registered?.name ?? "an anonymous session"}); nothing was ended`,
      )
    }
    return mcpJsonContent(await call(TURN_END_METHOD, params)) as Record<string, unknown>
  }, "throw")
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
  ahp
    .command("turn-end")
    .description(
      "End this seat's Hightea turn: post the reply and finish the turn (for a seat without the hightea.turn.end tool). " +
        "The caller is this seat's own Tribe identity, never an argument.",
    )
    .argument("<deliveryId>", "the delivery id your Hightea wake named")
    .option("--text-file <path|->", "your reply, from a file or stdin (-); posted in the Hightea thread")
    .option("--failed", "you cannot answer: end the turn failed, with no reply", false)
    .option("--json", "Emit machine-readable JSON", false)
    .action(async (deliveryId: string, opts: { textFile?: string; failed?: boolean; json?: boolean }) => {
      process.exitCode = await runAhpTurnEnd(
        { deliveryId, textFile: opts.textFile, failed: Boolean(opts.failed), json: Boolean(opts.json) },
        {
          out: (line) => process.stdout.write(`${line}\n`),
          err: (line) => process.stderr.write(`${line}\n`),
          json: (value) => writeJsonStdout(value),
        },
      )
    })
}
