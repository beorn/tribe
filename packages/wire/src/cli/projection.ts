import type { CLIType, Command } from "@silvery/commander"
import type { TribeCliProjection } from "../command-descriptors.ts"

type AvailableProjection = Extract<TribeCliProjection, { kind: "available" }>
type ParserSpec =
  | ((value: string, previous: never) => unknown)
  | CLIType<unknown>
  | { readonly parse: (value: string, previous: never) => unknown; readonly initial: unknown }

/** The one registration surface the helper calls: Commander's own option(), which also takes silvery's typed parsers. */
type Registrar = {
  argument(name: string, description: string): unknown
  option(flags: string, description: string, ...rest: unknown[]): unknown
  readonly options: ReadonlyArray<{ hideHelp(): unknown }>
}

/** What a registered verb still needs, typed loosely because its arguments come from the table, so each action types
 * its own. */
export interface ProjectedCommand {
  // oxlint-disable-next-line typescript/no-explicit-any -- see above: the action declares its own argument types
  action(fn: (...args: any[]) => void | Promise<void>): unknown
  addHelpText(position: "before" | "after", text: string): ProjectedCommand
}

/**
 * Register a verb's arguments and options from its one table in command-descriptors.ts (#47392 W4), so a flag is
 * written once and the help, the parser and the MCP spelling test all read that row. `parsers` adds a value parser to
 * a named option (with its initial value for a collecting parser); a name the table lacks throws.
 */
export function registerProjection(
  command: Command,
  projection: AvailableProjection,
  parsers: Readonly<Record<string, ParserSpec>> = {},
): ProjectedCommand {
  const target = command as unknown as Registrar
  for (const argument of projection.arguments ?? []) {
    const name = argument.variadic === true ? `${argument.name}...` : argument.name
    target.argument(argument.optional === true ? `[${name}]` : `<${name}>`, argument.description)
  }
  const options = projection.options ?? []
  for (const name of Object.keys(parsers)) {
    if (!options.some((entry) => entry.name === name)) {
      throw new Error(`CLI command ${projection.name} has no option descriptor ${name}`)
    }
  }
  for (const entry of options) {
    const spec = parsers[entry.name]
    const fallback = entry.default === undefined ? [] : [entry.default]
    const rest =
      spec === undefined
        ? fallback
        : typeof spec === "object" && "initial" in spec
          ? [spec.parse, spec.initial]
          : [spec, ...fallback]
    target.option(entry.flags, entry.description, ...rest)
    if (entry.hidden === true) target.options[target.options.length - 1]?.hideHelp()
  }
  return command as unknown as ProjectedCommand
}
