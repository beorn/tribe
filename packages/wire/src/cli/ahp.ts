/**
 * #44360: `tribe ahp join <code> --origin <url> --team <slug> [--json]` joins this Tribe to a Hightea team as its AHP
 * host, once. It mints the host secret (never printed), redeems the code, and stores the answer beside the secret in
 * Tribe's state folder; the daemon's ahp-host plugin starts the link at its next start.
 *
 * stdout carries only the result (the host, and the agent member the join created when it named one); a refusal goes to
 * stderr (or `{ok:false}` with --json) with its code, and the exit is nonzero: 2 for bad input, 1 for a refused join.
 * Origin and team are flags: Tribe has no Hightea config to read them from.
 */
import type { Command } from "@silvery/commander"
import { AhpHostFileError, AhpJoinError, ahpHostPaths, type AhpHostPaths, join } from "../lib/ahp-host-join.ts"
import { writeJsonStdout } from "./json-output.ts"

export interface AhpJoinIo {
  out(line: string): void
  err(line: string): void
  json(value: unknown): Promise<void>
}

export interface AhpJoinArgs {
  readonly code?: string
  readonly origin?: string
  readonly team?: string
  readonly json?: boolean
}

/** Returns the exit code. */
export async function runAhpJoin(
  args: AhpJoinArgs,
  io: AhpJoinIo,
  options: { readonly fetch?: typeof fetch; readonly paths?: AhpHostPaths } = {},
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
      paths,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    if (args.json) {
      await io.json({ ok: true, ...record, stateDir: paths.dir })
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
    io.out(`Saved in ${paths.dir}. Restart Wire to start the link.`)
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

export function registerAhpCommands(program: Command): void {
  const ahp = program.command("ahp").description("This Tribe as an AHP host for a Hightea team")
  ahp
    .command("join")
    .description("Join a Hightea team as its AHP host, once, with a host code from the team's Add a computer dialog")
    .argument("[code]", "the one-use host code (lives 10 minutes)")
    .option("--origin <url>", "the team's Hightea address, e.g. https://hightea.example")
    .option("--team <slug>", "the team's slug")
    .option("--json", "Emit machine-readable JSON", false)
    .action(async (code: string | undefined, opts: { origin?: string; team?: string; json?: boolean }) => {
      process.exitCode = await runAhpJoin(
        { code, origin: opts.origin, team: opts.team, json: Boolean(opts.json) },
        {
          out: (line) => process.stdout.write(`${line}\n`),
          err: (line) => process.stderr.write(`${line}\n`),
          json: (value) => writeJsonStdout(value),
        },
      )
    })
}
