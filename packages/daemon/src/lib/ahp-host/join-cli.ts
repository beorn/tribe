#!/usr/bin/env bun
/**
 * #44360: join this Tribe to a Hightea team as its AHP host, once.
 *
 *   bun packages/daemon/src/lib/ahp-host/join-cli.ts --origin https://<hightea> --team <slug> --code <host code> [--json]
 *
 * Mints the host secret (never printed), redeems the code, and stores the answer beside the secret in Tribe's state
 * folder. stdout carries only the result; every refusal goes to stderr with its code, and the exit is nonzero.
 * Restart Wire afterwards: the daemon's ahp-host plugin starts the link once both files exist.
 */
import { AhpJoinError, join } from "./join.ts"
import { AhpHostFileError, ahpHostPaths } from "./secret.ts"

export interface CliIo {
  out(line: string): void
  err(line: string): void
}

const USAGE = "usage: join-cli.ts --origin <https://hightea> --team <slug> --code <host code> [--json]"

/** Parse the flags; an unknown or valueless flag is refused by name. */
export function parseJoinArgs(argv: readonly string[]): {
  origin?: string
  team?: string
  code?: string
  json: boolean
} {
  const parsed: { origin?: string; team?: string; code?: string; json: boolean } = { json: false }
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!
    if (flag === "--json") {
      parsed.json = true
      continue
    }
    const key = flag === "--origin" ? "origin" : flag === "--team" ? "team" : flag === "--code" ? "code" : undefined
    if (key === undefined)
      throw new AhpJoinError("AHP_JOIN_INPUT_INVALID", `unknown argument ${JSON.stringify(flag)}; ${USAGE}`)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith("--"))
      throw new AhpJoinError("AHP_JOIN_INPUT_MISSING", `${flag} needs a value; ${USAGE}`)
    parsed[key] = value
    index++
  }
  for (const key of ["origin", "team", "code"] as const) {
    if (parsed[key] === undefined) throw new AhpJoinError("AHP_JOIN_INPUT_MISSING", `--${key} is required; ${USAGE}`)
  }
  return parsed
}

/** Returns the exit code. */
export async function runJoinCli(
  argv: readonly string[],
  io: CliIo,
  options: { readonly fetch?: typeof fetch; readonly paths?: ReturnType<typeof ahpHostPaths> } = {},
): Promise<number> {
  try {
    const args = parseJoinArgs(argv)
    const paths = options.paths ?? ahpHostPaths()
    const record = await join({
      origin: args.origin!,
      teamSlug: args.team!,
      code: args.code!,
      paths,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    if (args.json) io.out(JSON.stringify({ ...record, stateDir: paths.dir }))
    else {
      io.out(
        `Joined ${record.origin} team ${args.team!} as host ${record.hostId} (workspace ${record.workspaceId}, ${record.state}).`,
      )
      io.out(`Saved in ${paths.dir}. Restart Wire to start the link.`)
    }
    return 0
  } catch (error) {
    if (error instanceof AhpJoinError || error instanceof AhpHostFileError) {
      io.err(error.message)
      return error instanceof AhpJoinError &&
        (error.code === "AHP_JOIN_INPUT_MISSING" || error.code === "AHP_JOIN_INPUT_INVALID")
        ? 2
        : 1
    }
    io.err(`AHP_JOIN_FAILED: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (import.meta.main) {
  const code = await runJoinCli(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  })
  process.exit(code)
}
