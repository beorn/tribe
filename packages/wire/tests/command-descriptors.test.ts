import { describe, expect, test } from "vitest"
import { Command } from "@silvery/commander"
import {
  commandDescriptorByMcpName,
  TRIBE_COMMAND_DESCRIPTORS,
  type TribeCommandDescriptor,
  type TribeCliProjection,
} from "../src/command-descriptors.ts"
import { registerReadCommands } from "../src/cli/read.ts"
import { registerSendCommands } from "../src/cli/send.ts"
import { TOOLS_LIST } from "../src/lib/tools-list.ts"

function visibleCliProjection(descriptor: TribeCommandDescriptor): Extract<TribeCliProjection, { kind: "available" }> {
  expect(descriptor.cli?.kind).toBe("available")
  return descriptor.cli as Extract<TribeCliProjection, { kind: "available" }>
}

function buildProgram(): Command {
  const program = new Command("tribe-test")
  registerReadCommands(program)
  registerSendCommands(program)
  return program
}

function findCmd(program: Command, name: string): Command | undefined {
  return program.commands.find((cmd) => cmd.name() === name) as Command | undefined
}

function longOptionFlag(flags: string): string | undefined {
  return flags.match(/--[a-z-]+/)?.[0]
}

describe("Tribe command descriptors", () => {
  test("cover every exposed MCP tool, with CLI projection explicit", () => {
    const descriptorMcpNames = new Set(TRIBE_COMMAND_DESCRIPTORS.map((descriptor) => descriptor.mcp.name))

    for (const tool of TOOLS_LIST) {
      expect(descriptorMcpNames.has(tool.name), `missing descriptor for MCP tool ${tool.name}`).toBe(true)
      expect(
        commandDescriptorByMcpName(tool.name)?.cli?.kind,
        `missing CLI projection metadata for ${tool.name}`,
      ).toMatch(/available|hidden/)
    }
  })

  test("project the approved CLI surface from its related MCP descriptors", () => {
    const pairs = [
      ["send", "send"],
      ["join", "join"],
      ["pending", "pending"],
      ["repair", "repair"],
      ["inbox.wait", "inbox-wait"],
    ] as const

    for (const [mcpName, cliName] of pairs) {
      const descriptor = commandDescriptorByMcpName(mcpName)
      expect(descriptor, `missing descriptor for ${mcpName}`).toBeDefined()
      const cli = visibleCliProjection(descriptor!)
      expect(cli.name).toBe(cliName)
      expect(cli.mapsToMcp).toBe(mcpName)
      if (mcpName === "inbox.wait" || mcpName === "join") expect(cli.description).not.toBe(descriptor!.description)
      else expect(cli.description).toBe(descriptor!.description)
      expect(cli.lifetime).toBe("one-shot")
    }
  })

  test("preserves required args, defaults, enums, and transforms for parity commands", () => {
    const sendDescriptor = commandDescriptorByMcpName("send")!
    const send = visibleCliProjection(sendDescriptor)
    expect(sendDescriptor.mcp.outputSchema.properties?.tracker).toMatchObject({
      type: "object",
      required: ["request_id", "closed"],
    })
    expect(send.arguments?.map((arg) => [arg.name, arg.variadic ?? false])).toEqual([
      ["to", false],
      ["message", true],
    ])
    expect(send.options?.find((option) => option.name === "type")?.enum).toEqual([
      "assign",
      "status",
      "query",
      "response",
      "notify",
      "request",
      "verdict",
    ])
    expect(send.options?.find((option) => option.name === "type")?.default).toBe("notify")
    expect(send.options?.find((option) => option.name === "fanout")?.enum).toEqual(["first", "all"])
    // #30913: a multi-recipient request names its fanout; the descriptor publishes no default.
    expect(send.options?.find((option) => option.name === "fanout")?.default).toBeUndefined()
    expect(send.options?.find((option) => option.name === "expires-in-ms")?.mapsTo).toBe("expires_in_ms")
    expect(sendDescriptor.mcp.inputSchema.properties?.expires_in_ms).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 2_592_000_000,
    })
    const join = visibleCliProjection(commandDescriptorByMcpName("join")!)
    expect(join.arguments?.map((arg) => arg.name)).toEqual(["name"])
    expect(join.options?.find((option) => option.name === "delivery")?.enum).toEqual(["push", "pull"])
    expect(join.options?.find((option) => option.name === "delivery")?.default).toBe("pull")

    const pending = visibleCliProjection(commandDescriptorByMcpName("pending")!)
    expect(pending.options?.find((option) => option.name === "stale")?.mapsTo).toBe("stale_ms")
    expect(pending.options?.find((option) => option.name === "stale")?.transform).toBe("duration-ms")
    expect(pending.options?.find((option) => option.name === "expired")?.flags).toBe("--expired")
    expect(pending.options?.find((option) => option.name === "close")?.requires).toEqual(["owner"])

    const repair = visibleCliProjection(commandDescriptorByMcpName("repair")!)
    expect(repair.options?.find((option) => option.name === "inbox-cursor")?.mapsTo).toBe("inbox_cursor")
    expect(repair.options?.find((option) => option.name === "inbox-cursor")?.enum).toEqual(["tail", "reconcile"])
    expect(repair.options?.find((option) => option.name === "inbox-cursor")?.default).toBeUndefined()
    expect(repair.options?.find((option) => option.name === "reap-stale-transports")?.mapsTo).toBe(
      "reap_stale_transports",
    )
    expect(commandDescriptorByMcpName("repair")?.mcp.inputSchema.oneOf).toEqual([
      { required: ["inbox_cursor"] },
      { required: ["reap_stale_transports"] },
    ])

    const inboxWait = visibleCliProjection(commandDescriptorByMcpName("inbox.wait")!)
    expect(inboxWait.options?.find((option) => option.name === "timeout")?.mapsTo).toBe("timeout_ms")
    expect(inboxWait.options?.find((option) => option.name === "timeout")?.transform).toBe("duration-ms")
    expect(inboxWait.options?.find((option) => option.name === "timeout")?.default).toBe("30s")
    expect(inboxWait.options?.find((option) => option.name === "wake-on-correlated-reply")?.mapsTo).toBe(
      "wake_on_correlated_reply",
    )
    expect(commandDescriptorByMcpName("inbox.wait")?.mcp.inputSchema.properties?.wake_on_correlated_reply).toEqual({
      type: "boolean",
      description: expect.any(String),
    })
    expect(commandDescriptorByMcpName("inbox.wait")?.mcp.inputSchema.properties?.timeout_ms).toMatchObject({
      type: "number",
      default: 5_000,
    })
    expect(commandDescriptorByMcpName("inbox.wait")?.mcp.outputSchema.properties?.effective_timeout_ms).toEqual({
      type: "number",
      description: expect.any(String),
    })
    expect(commandDescriptorByMcpName("inbox.wait")?.mcp.outputSchema.properties?.status).toEqual({
      type: "string",
      enum: ["woken", "timeout", "aborted", "host_cut"],
      description: expect.any(String),
    })
    expect(commandDescriptorByMcpName("inbox.wait")?.mcp.outputSchema.oneOf).toContainEqual({
      properties: { status: { type: "string", enum: ["woken", "timeout", "aborted"] } },
      required: [
        "status",
        "session",
        "unread_count",
        "oldest_unread_age_min",
        "oldest_unread_ts",
        "waited_ms",
        "effective_timeout_ms",
        "timed_out",
        "aborted",
        "attention",
      ],
    })
    expect(commandDescriptorByMcpName("inbox.wait")?.mcp.outputSchema.oneOf).toContainEqual({
      properties: { status: { type: "string", enum: ["host_cut"] } },
      required: ["status", "requested_ms", "ceiling_ms", "ceiling_source", "advice"],
    })
    expect(commandDescriptorByMcpName("inbox.wait")?.mcp.description).toContain("host_cut")
    expect(inboxWait.description).not.toContain("host_cut")
    expect(inboxWait.description).not.toContain("MCP")
    expect(commandDescriptorByMcpName("inbox.wait")?.mcp.outputSchema.properties?.attention).toMatchObject({
      type: "object",
    })
  })

  test("matches descriptor-backed CLI projections to the actual Commander program", () => {
    const program = buildProgram()
    const visibleDescriptors = TRIBE_COMMAND_DESCRIPTORS.filter((descriptor) => descriptor.cli.kind === "available")

    for (const descriptor of visibleDescriptors) {
      const cli = visibleCliProjection(descriptor)
      const cmd = findCmd(program, cli.name)
      expect(cmd, `missing Commander command ${cli.name}`).toBeDefined()
      expect(cmd!.description()).toBe(cli.description)

      const actualOptions = new Set(
        (cmd!.options ?? []).map((option: { long?: string }) => option.long).filter(Boolean),
      )
      for (const option of cli.options ?? []) {
        const flag = longOptionFlag(option.flags)
        expect(flag, `missing long flag in descriptor option ${cli.name}.${option.name}`).toBeDefined()
        expect(actualOptions.has(flag!), `Commander command ${cli.name} missing option ${flag}`).toBe(true)
      }

      const actualArgs = (cmd as unknown as { _args?: Array<{ name(): string; variadic?: boolean }> })._args ?? []
      expect(actualArgs.map((arg) => [arg.name(), arg.variadic ?? false])).toEqual(
        (cli.arguments ?? []).map((arg) => [arg.name, arg.variadic ?? false]),
      )
    }
  })

  test("projects MCP fetch to a distinct one-shot CLI verb, not the log view", () => {
    const fetch = commandDescriptorByMcpName("fetch")
    expect(fetch).toBeDefined()
    expect(fetch!.mcp.outputSchema.properties?.attention).toMatchObject({
      type: "object",
      required: ["actionable_unread", "pending_balls", "pending_balls_summary"],
      properties: {
        actionable_unread: { type: "array" },
        pending_balls: { type: "array" },
        pending_balls_summary: {
          type: "object",
          required: ["total", "oldest_age_ms", "truncated"],
          properties: {
            total: { type: "number" },
            owed_count: { type: "integer", minimum: 0 },
            acknowledged_incident_count: { type: "integer", minimum: 0 },
            oldest_age_ms: { type: "number" },
            truncated: { type: "boolean" },
            withheld: {
              type: "object",
              required: ["total", "by_kind"],
              properties: {
                total: { type: "number" },
                by_kind: {
                  type: "object",
                  required: ["request", "incident"],
                },
              },
            },
          },
        },
      },
    })
    // The verb is snapshot-only (27519, @cto 1c688dbc): the live read stays
    // `tribe inbox`, this is the snapshot lookup, and `log` is the daemon log.
    const cli = visibleCliProjection(fetch!)
    expect(cli.name).toBe("fetch")
    expect(cli.mapsToMcp).toBe("fetch")
    expect(cli.lifetime).toBe("one-shot")
    expect(cli.description).toMatch(/snapshot/i)
    expect(cli.description).toMatch(/tribe inbox/i)
    expect(cli.description).toMatch(/log/i)
    expect(cli.options?.map((option) => option.name)).toEqual([
      "ids",
      "topics",
      "since",
      "before",
      "with",
      "from",
      "to",
      "limit",
      "json",
    ])
    // Snapshot-only: no cursor-moving or acknowledgement knob is projected.
    expect(cli.options?.some((option) => option.name === "advance")).toBe(false)
    expect(cli.options?.some((option) => option.name === "receipt")).toBe(false)
  })

  test("members carries a JSON flag and directs pane activity readers to Hab (27519, 30368)", () => {
    const members = visibleCliProjection(commandDescriptorByMcpName("members")!)
    expect(members.options?.find((option) => option.name === "json")?.flags).toContain("--json")
    const help = findCmd(buildProgram(), "members")!.helpInformation().replace(/\s+/g, " ")
    expect(help).toContain("Hab")
    expect(help).toContain("hab ps --agents")
  })

  test("pins semantic actionable ownership without inventing a delivery-ack surface", () => {
    const send = commandDescriptorByMcpName("send")!
    expect(send.mcp.inputSchema.properties?.request).toMatchObject({
      oneOf: [
        { type: "string", minLength: 1, not: { const: "true" } },
        { type: "boolean", const: true },
      ],
    })
    expect(send.mcp.inputSchema.properties?.delivery).toMatchObject({
      type: "string",
      enum: ["push", "pull"],
    })
    expect(JSON.stringify(send.mcp.inputSchema.properties?.request)).toMatch(/automatically open/i)
    expect(visibleCliProjection(send).options?.find((option) => option.name === "delivery")?.enum).toEqual([
      "push",
      "pull",
    ])

    const pending = commandDescriptorByMcpName("pending")!
    expect(pending.mcp.inputSchema.properties?.all).toMatchObject({ type: "boolean" })
    // 34169: expired is bounded by owed, and the unbounded form is refused by name before its fold.
    expect(pending.mcp.inputSchema.properties?.expired).toMatchObject({
      type: "boolean",
      description: expect.stringMatching(/requires owed.*deadline-passed/i),
    })
    const expiredDescription = (
      pending.mcp.inputSchema.properties?.expired as { readonly description?: string } | undefined
    )?.description
    expect(expiredDescription).toMatch(/unbounded form \(expired without owed\) is refused by name/i)
    expect(expiredDescription).not.toMatch(/default view omits|lapsed request is invisible/i)
    expect(pending.mcp.inputSchema.properties?.owed).toMatchObject({
      type: "boolean",
      description: expect.stringMatching(/with expired.*live pending request/i),
    })
    expect(pending.mcp.inputSchema.properties?.prune).toMatchObject({
      type: "boolean",
      description: expect.stringMatching(/stale_ms/i),
    })
    expect(pending.mcp.outputSchema.properties).toMatchObject({
      all: { type: "boolean" },
      owners: { type: "array" },
      owner_count: { type: "number" },
      oldest_age_ms: { type: "number" },
      warning: { type: "string", description: expect.stringMatching(/closed 0|matching.*ball/i) },
    })
    expect(visibleCliProjection(pending).options?.map((option) => option.name)).toEqual(
      expect.arrayContaining(["all", "expired", "json"]),
    )

    const health = commandDescriptorByMcpName("health")!
    expect(health.mcp.outputSchema.properties).toMatchObject({
      pending_balls: { type: "object" },
      issues: { type: "array" },
    })
    expect(health.mcp.outputSchema.properties?.members).toMatchObject({
      description: expect.stringMatching(/is_silent/),
    })
    // 25074 3d-3 dropped bearer_served, and with it the whole identity block the daemon still emits (review-adhoc5
    // b48cdc13): precondition 4 was read from identity.authority.
    expect(health.mcp.outputSchema.properties?.identity).toMatchObject({
      type: "object",
      description: expect.stringMatching(/verifier.*authority/s),
    })
    expect(JSON.stringify(health.mcp.outputSchema.properties?.identity)).not.toMatch(/bearer/)
    const fetch = commandDescriptorByMcpName("fetch")!
    expect(fetch.mcp.outputSchema.properties).not.toHaveProperty("delivery_ack")
    expect(fetch.mcp.outputSchema.properties).not.toHaveProperty("ack_id")
    expect(JSON.stringify(fetch.mcp.inputSchema.properties?.advance)).toContain("receipt:false")
    expect(JSON.stringify(fetch.mcp.inputSchema.properties?.receipt)).toContain("advance:false")
  })
})
