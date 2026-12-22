import { describe, expect, test } from "vitest"
import { Command } from "@silvery/commander"
import { TRIBE_COMMAND_DESCRIPTORS } from "../src/command-descriptors.ts"
import { registerWireCommands } from "../src/cli.ts"

const kebab = (name: string) =>
  name
    .replace(/_/g, "-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
const longFlag = (flags: string) => /--([a-z0-9-]+)/.exec(flags)?.[1] ?? ""

const verbs = TRIBE_COMMAND_DESCRIPTORS.flatMap((descriptor) =>
  descriptor.cli.kind === "available" ? [{ mcp: descriptor.mcp, cli: descriptor.cli }] : [],
)

describe("#47392 one table: every tribe MCP argument has its CLI spelling, and the CLI registers that table", () => {
  test.each(verbs.map((verb) => [verb.mcp.name, verb] as const))("%s spells each MCP argument", (_name, verb) => {
    const properties = Object.keys(verb.mcp.inputSchema.properties ?? {})
    const spelled = new Set([
      ...(verb.cli.arguments ?? []).map((argument) => argument.name),
      ...(verb.cli.options ?? []).map((option) => longFlag(option.flags)),
    ])
    const unspelled = properties.filter(
      (property) =>
        !spelled.has(property) && !spelled.has(kebab(property)) && verb.cli.mcpOnly?.[property] === undefined,
    )
    expect(unspelled, "spell it on the CLI, or say in mcpOnly why it has none").toEqual([])
    const staleReasons = Object.keys(verb.cli.mcpOnly ?? {}).filter((property) => !properties.includes(property))
    expect(staleReasons, "an mcpOnly reason names an argument MCP no longer has").toEqual([])
  })

  test("each verb's command registers exactly the options its table row lists", async () => {
    const program = new Command("tribe")
    await registerWireCommands(program)
    for (const verb of verbs) {
      const command = verb.cli.name
        .split(" ")
        .reduce<Command | undefined>(
          (parent, word) => parent?.commands.find((child) => child.name() === word) as Command | undefined,
          program,
        )
      expect(command, verb.cli.name).toBeDefined()
      const registered = (command?.options ?? []).map((option) => option.long?.replace(/^--/, "") ?? "").sort()
      const table = (verb.cli.options ?? []).map((option) => longFlag(option.flags)).sort()
      expect(registered, verb.cli.name).toEqual(table)
    }
  })
})
