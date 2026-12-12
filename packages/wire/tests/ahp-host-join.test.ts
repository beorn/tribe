/**
 * @failure #44360: the AHP host secret is written wider than 0600, printed, or the join fails without a named code.
 * @level l2
 * @consumer `tribe ahp join` (wire cli/ahp.ts) and the ahp-host secret and join record.
 * @testonly none
 *
 * #44360 lane 1: the AHP host's secret, the join, and `tribe ahp join`. The secret is 0600, refused by name when wider,
 * and never appears in an error, a record, stdout or stderr.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join as joinPath } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import wirePackage from "../package.json" with { type: "json" }
import { runAhpJoin } from "../src/cli/ahp.ts"
import {
  AHP_JOIN_CODES,
  AhpHostFileError,
  AhpJoinError,
  ahpHostPaths,
  ahpHostStateDir,
  tribeHostName,
  ensureHostSecret,
  join,
  readHostSecret,
  readJoinRecord,
} from "../src/lib/ahp-host-join.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function freshPaths() {
  const root = mkdtempSync(joinPath(tmpdir(), "ahp-host-"))
  dirs.push(root)
  return ahpHostPaths(joinPath(root, "tribe", "ahp-host"))
}

const mode = (path: string) => statSync(path).mode & 0o777

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    if (error instanceof AhpHostFileError || error instanceof AhpJoinError) return error.code
    throw error
  }
  return undefined
}

describe("ahp-host secret", () => {
  it("lives at a fixed path in Tribe's data folder", () => {
    expect(ahpHostStateDir({ XDG_DATA_HOME: "/x/data", HOME: "/home/a" })).toBe("/x/data/tribe/ahp-host")
    expect(ahpHostStateDir({ HOME: "/home/a" })).toBe("/home/a/.local/share/tribe/ahp-host")
  })

  it("is minted once, 0600 in a 0700 folder, and read back unchanged", () => {
    const paths = freshPaths()
    const secret = ensureHostSecret(paths)
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(mode(paths.secret)).toBe(0o600)
    expect(mode(paths.dir)).toBe(0o700)
    expect(ensureHostSecret(paths)).toBe(secret)
    expect(readHostSecret(paths)).toBe(secret)
  })

  it("refuses a secret file wider than 0600 by name, without the secret in the message", () => {
    const paths = freshPaths()
    const secret = ensureHostSecret(paths)
    chmodSync(paths.secret, 0o644)
    let caught: unknown
    try {
      readHostSecret(paths)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AhpHostFileError)
    expect((caught as AhpHostFileError).code).toBe("AHP_HOST_SECRET_EXPOSED")
    expect((caught as Error).message).toContain(paths.secret)
    expect((caught as Error).message).toContain("0644")
    expect((caught as Error).message).not.toContain(secret)
    // ensureHostSecret never overwrites a wide file: it refuses the same way.
    expect(codeOf(() => ensureHostSecret(paths))).toBe("AHP_HOST_SECRET_EXPOSED")
  })

  it("names a missing or foreign secret", () => {
    const paths = freshPaths()
    expect(codeOf(() => readHostSecret(paths))).toBe("AHP_HOST_SECRET_MISSING")
    ensureHostSecret(paths)
    writeFileSync(paths.secret, "not a minted secret")
    expect(codeOf(() => readHostSecret(paths))).toBe("AHP_HOST_SECRET_INVALID")
    expect(codeOf(() => readJoinRecord(paths))).toBe("AHP_HOST_JOIN_MISSING")
  })
})

type Answer = { status: number; body?: unknown }

function fakeFetch(answer: Answer | (() => never)) {
  const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = []
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      init: init ?? {},
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    })
    if (typeof answer === "function") answer()
    const a = answer as Answer
    return new Response(a.body === undefined ? "" : JSON.stringify(a.body), {
      status: a.status,
      headers: { "content-type": "application/json" },
    })
  }) as unknown as typeof fetch
  return { fetcher, calls }
}

const RECEIPT = { workspaceId: "ws_abc123", hostId: "host_req_1", state: "registered" }

describe("ahp-host join", () => {
  it("posts the minted secret as Bearer credentialSecret with Tribe's version, and stores {workspaceId, hostId} 0600", async () => {
    const paths = freshPaths()
    const { fetcher, calls } = fakeFetch({ status: 200, body: RECEIPT })
    const record = await join({
      origin: "https://hightea.example/some/path",
      teamSlug: "hab one",
      code: "ABCD-1234",
      paths,
      fetch: fetcher,
    })
    const secret = readHostSecret(paths)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://hightea.example/api/ws/hab%20one/join/ABCD-1234")
    expect(calls[0]!.init.method).toBe("POST")
    expect(calls[0]!.body).toEqual({
      credentialSecret: `Bearer ${secret}`,
      pluginVersion: wirePackage.version,
      ahpdVersion: wirePackage.version,
      // #44621: the host's name, so Hightea names the computer (HostJoinRedemptionSchema `name`).
      name: `${hostname().split(".")[0]} · Tribe`,
    })
    expect(record).toEqual({ origin: "https://hightea.example", ...RECEIPT })
    expect(readJoinRecord(paths)).toEqual(record)
    expect(mode(paths.join)).toBe(0o600)
    expect(readFileSync(paths.join, "utf8")).not.toContain(secret)
  })

  it.each([
    [{ status: 410, body: { error: { code: "JOIN_LINK_INVALID", message: "server prose" } } }, "AHP_JOIN_CODE_EXPIRED"],
    [
      { status: 410, body: { error: { code: "HOST_REGISTRATION_CANCELLED", message: "server prose" } } },
      "AHP_JOIN_CANCELLED",
    ],
    [
      { status: 404, body: { error: { code: "JOIN_LINK_NOT_FOUND", message: "server prose" } } },
      "AHP_JOIN_CODE_UNKNOWN",
    ],
    [
      { status: 404, body: { error: { code: "WORKSPACE_NOT_FOUND", message: "server prose" } } },
      "AHP_JOIN_TEAM_UNKNOWN",
    ],
    [{ status: 409, body: { error: { code: "AGENT_HOST_CONFLICT", message: "server prose" } } }, "AHP_JOIN_CONFLICT"],
    [{ status: 403, body: { error: { code: "FORBIDDEN", message: "server prose" } } }, "AHP_JOIN_NOT_AUTHORIZED"],
    [
      { status: 503, body: { error: { code: "HOST_REGISTRATION_UNSETTLED", message: "server prose" } } },
      "AHP_JOIN_UNSETTLED",
    ],
    [{ status: 502 }, "AHP_JOIN_REMOTE_UNAVAILABLE"],
    [{ status: 400, body: { error: { code: "INVALID_REQUEST", message: "server prose" } } }, "AHP_JOIN_REFUSED"],
    [{ status: 200, body: { workspaceId: "nope" } }, "AHP_JOIN_RECEIPT_INVALID"],
  ] as const)(
    "names a refused join (%o) as %s, never echoing server prose, and stores nothing",
    async (answer, code) => {
      const paths = freshPaths()
      const { fetcher } = fakeFetch(answer)
      const error = await join({
        origin: "https://hightea.example",
        teamSlug: "t",
        code: "c",
        paths,
        fetch: fetcher,
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(AhpJoinError)
      expect((error as AhpJoinError).code).toBe(code)
      expect(AHP_JOIN_CODES).toContain(code)
      expect((error as Error).message).not.toContain("server prose")
      expect((error as Error).message).not.toContain(readHostSecret(paths))
      expect(codeOf(() => readJoinRecord(paths))).toBe("AHP_HOST_JOIN_MISSING")
    },
  )

  it("names a network failure without the exception", async () => {
    const paths = freshPaths()
    const { fetcher } = fakeFetch(() => {
      throw new Error("ECONNREFUSED with body secret")
    })
    const error = (await join({
      origin: "https://hightea.example",
      teamSlug: "t",
      code: "c",
      paths,
      fetch: fetcher,
    }).catch((caught: unknown) => caught)) as AhpJoinError
    expect(error.code).toBe("AHP_JOIN_NETWORK_FAILED")
    expect(error.message).not.toContain("ECONNREFUSED")
  })

  it("refuses missing inputs, a non-https origin, and a second join, by name", async () => {
    const paths = freshPaths()
    const { fetcher, calls } = fakeFetch({ status: 200, body: RECEIPT })
    const codeFor = (opts: Parameters<typeof join>[0]) =>
      join(opts).then(
        () => undefined,
        (error: unknown) => (error as AhpJoinError).code,
      )
    expect(await codeFor({ origin: "", teamSlug: "t", code: "c", paths, fetch: fetcher })).toBe(
      "AHP_JOIN_INPUT_MISSING",
    )
    expect(await codeFor({ origin: "https://h.example", teamSlug: " ", code: "c", paths, fetch: fetcher })).toBe(
      "AHP_JOIN_INPUT_MISSING",
    )
    // @cto pmr-1211-D: the join posts the host secret, so http to anything but this machine is refused by its own name.
    const cleartext = (await join({
      origin: "http://h.example",
      teamSlug: "t",
      code: "c",
      paths,
      fetch: fetcher,
    }).catch((caught: unknown) => caught)) as AhpJoinError
    expect(cleartext.code).toBe("AHP_JOIN_ORIGIN_CLEARTEXT")
    expect(cleartext.message).toContain("the host secret would cross the network in cleartext")
    expect(calls).toHaveLength(0)
    // This machine's own addresses are allowed over http (a local Hightea, and tests).
    for (const local of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) {
      const loopback = fakeFetch({ status: 200, body: RECEIPT })
      await join({ origin: local, teamSlug: "t", code: "c", paths: freshPaths(), fetch: loopback.fetcher })
      expect(loopback.calls).toHaveLength(1)
    }
    await join({ origin: "https://h.example", teamSlug: "t", code: "c", paths, fetch: fetcher })
    expect(await codeFor({ origin: "https://h.example", teamSlug: "t", code: "c2", paths, fetch: fetcher })).toBe(
      "AHP_JOIN_ALREADY_JOINED",
    )
    expect(calls).toHaveLength(1)
  })
})

describe("ahp-host join keeps the agent member", () => {
  it("stores agentMemberId when the receipt names one, never the secret", async () => {
    const paths = freshPaths()
    const { fetcher } = fakeFetch({ status: 200, body: { ...RECEIPT, agentMemberId: "mem_agent_7" } })
    const record = await join({ origin: "https://h.example", teamSlug: "t", code: "c", paths, fetch: fetcher })
    expect(record.agentMemberId).toBe("mem_agent_7")
    expect(readJoinRecord(paths)).toEqual({ origin: "https://h.example", ...RECEIPT, agentMemberId: "mem_agent_7" })
    expect(mode(paths.join)).toBe(0o600)
  })

  it("refuses a receipt whose agentMemberId is not an id", async () => {
    const paths = freshPaths()
    const { fetcher } = fakeFetch({ status: 200, body: { ...RECEIPT, agentMemberId: "no spaces allowed" } })
    const error = (await join({ origin: "https://h.example", teamSlug: "t", code: "c", paths, fetch: fetcher }).catch(
      (caught: unknown) => caught,
    )) as AhpJoinError
    expect(error.code).toBe("AHP_JOIN_RECEIPT_INVALID")
  })
})

describe("tribe ahp join", () => {
  function io() {
    const out: string[] = []
    const err: string[] = []
    const json: unknown[] = []
    return {
      out,
      err,
      json,
      io: {
        out: (line: string) => void out.push(line),
        err: (line: string) => void err.push(line),
        json: async (value: unknown) => void json.push(value),
      },
    }
  }

  it("prints the host and its agent member, never the secret, and exits 0", async () => {
    const paths = freshPaths()
    const { fetcher } = fakeFetch({ status: 200, body: { ...RECEIPT, agentMemberId: "mem_agent_7" } })
    const run = io()
    expect(
      await runAhpJoin({ code: "C0DE", origin: "https://h.example", team: "hab1" }, run.io, { fetch: fetcher, paths }),
    ).toBe(0)
    expect(run.out[0]).toBe("Joined https://h.example team hab1 as host host_req_1 (workspace ws_abc123, registered).")
    expect(run.out[1]).toBe("agentMemberId: mem_agent_7")
    const secret = readHostSecret(paths)
    expect([...run.out, ...run.err].join("\n")).not.toContain(secret)
    expect(run.err).toEqual([])
  })

  it("says so when the answer named no agent member", async () => {
    const paths = freshPaths()
    const { fetcher } = fakeFetch({ status: 200, body: RECEIPT })
    const run = io()
    expect(
      await runAhpJoin({ code: "C0DE", origin: "https://h.example", team: "hab1" }, run.io, { fetch: fetcher, paths }),
    ).toBe(0)
    expect(run.out[1]).toMatch(/^agentMemberId: none/u)
  })

  it("--json gives one record, without the secret", async () => {
    const paths = freshPaths()
    const { fetcher } = fakeFetch({ status: 200, body: { ...RECEIPT, agentMemberId: "mem_agent_7" } })
    const run = io()
    expect(
      await runAhpJoin({ code: "C0DE", origin: "https://h.example", team: "hab1", json: true }, run.io, {
        fetch: fetcher,
        paths,
      }),
    ).toBe(0)
    expect(run.out).toEqual([])
    expect(run.json).toEqual([
      { ok: true, origin: "https://h.example", ...RECEIPT, agentMemberId: "mem_agent_7", stateDir: paths.dir },
    ])
    expect(JSON.stringify(run.json)).not.toContain(readHostSecret(paths))
  })

  it.each([
    [{ origin: "https://h.example", team: "hab1" }, "<code> is required"],
    [{ code: "C", team: "hab1" }, "--origin is required"],
    [{ code: "C", origin: "https://h.example" }, "--team is required"],
  ])("refuses missing input %o by name, exit 2, without dialing", async (args, said) => {
    const paths = freshPaths()
    const { fetcher, calls } = fakeFetch({ status: 200, body: RECEIPT })
    const run = io()
    expect(await runAhpJoin(args, run.io, { fetch: fetcher, paths })).toBe(2)
    expect(run.err[0]).toContain(`tribe ahp join: AHP_JOIN_INPUT_MISSING: ${said}`)
    expect(run.out).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it("a refused join exits 1 with its code on stderr, or as {ok:false} with --json", async () => {
    const paths = freshPaths()
    const { fetcher } = fakeFetch({ status: 410, body: { error: { code: "JOIN_LINK_INVALID" } } })
    const run = io()
    expect(
      await runAhpJoin({ code: "OLD", origin: "https://h.example", team: "hab1" }, run.io, { fetch: fetcher, paths }),
    ).toBe(1)
    expect(run.out).toEqual([])
    expect(run.err[0]).toMatch(/^tribe ahp join: AHP_JOIN_CODE_EXPIRED: HTTP 410 JOIN_LINK_INVALID/u)
    const asJson = io()
    expect(
      await runAhpJoin({ code: "OLD", origin: "https://h.example", team: "hab1", json: true }, asJson.io, {
        fetch: fetcher,
        paths,
      }),
    ).toBe(1)
    expect(asJson.json).toEqual([expect.objectContaining({ ok: false, code: "AHP_JOIN_CODE_EXPIRED" })])
  })

  // #44621: the join names this host (Hightea HostJoinRedemptionSchema `name`, HostNameSchema: trimmed, 1-64, no
  // control characters): `<short machine name> · Tribe` by default, `--name` instead, a bad name refused before posting.
  it("--name overrides the default host name in the redemption body, trimmed", async () => {
    const paths = freshPaths()
    const { fetcher, calls } = fakeFetch({ status: 200, body: RECEIPT })
    const run = io()
    expect(
      await runAhpJoin({ code: "C0DE", origin: "https://h.example", team: "hab1", name: "  Bjørn's hab1  " }, run.io, {
        fetch: fetcher,
        paths,
      }),
    ).toBe(0)
    expect(calls[0]!.body.name).toBe("Bjørn's hab1")
  })

  it.each([
    ["   ", "the host name is empty"],
    ["x".repeat(65), "the host name is 65 characters; Hightea takes at most 64"],
    ["hab\u00071", "the host name carries a control character"],
  ])("refuses --name %j by name, exit 2, before any request or secret", async (name, said) => {
    const paths = freshPaths()
    const { fetcher, calls } = fakeFetch({ status: 200, body: RECEIPT })
    const run = io()
    expect(
      await runAhpJoin({ code: "C0DE", origin: "https://h.example", team: "hab1", name }, run.io, {
        fetch: fetcher,
        paths,
      }),
    ).toBe(2)
    expect(run.err[0]).toBe(
      `tribe ahp join: AHP_JOIN_INPUT_INVALID: --name: ${said} (trimmed, 1 to 64 characters, no control characters)`,
    )
    expect(calls).toHaveLength(0)
    expect(() => readHostSecret(paths)).toThrow()
  })

  it("the default join name is the one initialize sends (tribeHostName): the short machine name and · Tribe", () => {
    expect(tribeHostName()?.name).toBe(`${hostname().split(".")[0]} · Tribe`)
    expect(tribeHostName("hab1.example.lan")?.name).toBe("hab1 · Tribe")
    expect(tribeHostName("m".repeat(100))?.name).toHaveLength(64)
  })

  it("is registered as a verb of the tribe CLI", async () => {
    const { Command } = await import("@silvery/commander")
    const { registerAhpCommands } = await import("../src/cli/ahp.ts")
    const program = new Command("tribe")
    registerAhpCommands(program)
    const ahp = program.commands.find((command) => command.name() === "ahp")
    expect(ahp?.commands.map((command) => command.name())).toEqual(["join", "turn-end"])
  })
})
