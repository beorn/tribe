/**
 * @failure #44572: a second team's pair writes a team folder without its secret and join record, lets a foreign
 *          computerId or our own workspace pair, or leaves the deviceSecret behind after the team registers.
 * @level l2
 * @consumer S3's Pairings (ahp-host/pairing.ts), plugged into S1's startTeam
 * @testonly none
 * @reach fs-walk <fixture-only: restore() lists a temporary teams/ folder under the test tmp base>
 *
 * #44572 S3: the pairing module against fake Hightea routes, mirroring the Hightea host tests for computer-pairings.ts.
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"
import { PairingRefusal, Pairings, credentialDigest, type PairingDeps, type PairingTeam } from "./pairing.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
})

const { privateKey, publicKey } = generateKeyPairSync("ed25519")
const keyId = createHash("sha256")
  .update(publicKey.export({ format: "der", type: "spki" }))
  .digest("base64url")
const ACCOUNT = "acct_01M9MBBA"
const APPROVAL = `csa_${"A".repeat(32)}`
const WORKSPACE = "ws_01M9PAIR"
const SLUG = "bearlymade"
const ORIGIN = "https://hightea.example"

interface Call {
  readonly path: string
  readonly body: Record<string, unknown>
}

function freshTeamsDir(): string {
  const root = mkdtempSync(join(tmpdir(), "pairings-"))
  dirs.push(root)
  return join(root, "ahp-host", "teams")
}

interface RouteAnswer {
  readonly status: number
  readonly json?: unknown
}

/** A fake Hightea: the three routes, with a queue for what register answers next. */
function fakeHightea(options: { readonly reverts?: readonly RouteAnswer[]; readonly share?: RouteAnswer } = {}) {
  const calls: Call[] = []
  const registerAnswers = [...(options.reverts ?? [])]
  const send = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const path = new URL(url).pathname
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    calls.push({ path, body })
    if (path === "/api/computer-approvals") {
      return Response.json({
        requestId: "car_AAAAAAAAAAAAAAAAAAAAAAAA",
        deviceSecret: "D".repeat(43),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
    }
    if (path === "/api/computer-approvals/share") {
      const answer = options.share ?? { status: 200 }
      return answer.json === undefined
        ? new Response(null, { status: answer.status })
        : Response.json(answer.json, { status: answer.status })
    }
    if (path === "/api/computer-approvals/register") {
      const queued = registerAnswers.shift()
      if (queued !== undefined) {
        return queued.json === undefined
          ? new Response(null, { status: queued.status })
          : Response.json(queued.json, { status: queued.status })
      }
      return Response.json({
        workspaceId: WORKSPACE,
        workspaceSlug: SLUG,
        hostId: "host_paired_1",
        state: "registered",
      })
    }
    return new Response("no such route", { status: 404 })
  }
  return { fetch: send as unknown as typeof fetch, calls }
}

function deps(teamsDir: string, send: typeof fetch, overrides: Partial<PairingDeps> = {}) {
  const registered: PairingTeam[] = []
  const lines: string[] = []
  const base: PairingDeps = {
    origin: ORIGIN,
    receivingWorkspaceId: "ws_01M9HOME",
    joinedWorkspaceIds: () => new Set(["ws_01M9HOME"]),
    installation: { keyId, sign: (bytes) => new Uint8Array(sign(null, bytes, privateKey)) },
    teamsDir,
    hostName: "Dev box",
    pluginVersion: "0.0.0-test",
    ahpdVersion: "0.0.0-test",
    fetch: send,
    sleep: async () => {},
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    onRegistered: (team) => registered.push(team),
    ...overrides,
  }
  return { deps: base, registered, lines }
}

const input = {
  approvalRef: APPROVAL,
  accountId: ACCOUNT,
  computerId: keyId,
  workspaceId: WORKSPACE,
  workspaceSlug: SLUG,
}
const mode = (path: string) => statSync(path).mode & 0o777
const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition did not hold")
}

describe("pairing a second team", () => {
  it("writes the secret, then the join record, then deletes the pending file, then starts the team once", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea()
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    await expect(pairings.accept(input)).resolves.toBe("accepted")
    await waitFor(() => made.registered.length === 1)
    const teamDir = join(teamsDir, WORKSPACE)
    expect(mode(join(teamDir, "host-secret"))).toBe(0o600)
    expect(mode(teamDir)).toBe(0o700)
    expect(existsSync(join(teamDir, "pairing.json"))).toBe(false)
    const record = JSON.parse(readFileSync(join(teamDir, "host-join.json"), "utf8"))
    expect(record).toEqual({
      origin: ORIGIN,
      workspaceId: WORKSPACE,
      hostId: "host_paired_1",
      state: "registered",
      slug: SLUG,
      home: false,
    })
    const secret = readFileSync(join(teamDir, "host-secret"), "utf8")
    const register = fake.calls.find((call) => call.path === "/api/computer-approvals/register")
    const registration = register?.body.registration as Record<string, unknown>
    expect(registration.credentialSecret).toBe(`Bearer ${secret}`)
    // A host always has a name: the register carries the same name the device request showed.
    expect(registration.name).toBe("Dev box")
    const device = fake.calls.find((call) => call.path === "/api/computer-approvals")
    expect(device?.body.machineLabel).toBe("Dev box")
    const share = fake.calls.find((call) => call.path === "/api/computer-approvals/share")
    expect(share?.body.credentialDigest).toBe(credentialDigest(secret))
    expect(String(share?.body.deviceSecret)).toBe("D".repeat(43))
    expect(made.registered).toEqual([{ workspaceId: WORKSPACE, hostId: "host_paired_1", slug: SLUG, origin: ORIGIN }])
    expect(readdirSync(teamDir).sort()).toEqual(["host-join.json", "host-secret"])
    pairings.close()
  })

  it("refuses a foreign computerId and writes nothing", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea()
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    const error = await pairings
      .accept({ ...input, computerId: `${"B".repeat(42)}g` })
      .catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(PairingRefusal)
    expect((error as PairingRefusal).code).toBe("COMPUTER_PAIRING_SCOPE_MISMATCH")
    expect(existsSync(teamsDir)).toBe(false)
    expect(fake.calls).toEqual([])
    pairings.close()
  })

  it("refuses our own workspace, and a team already joined", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea()
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    await expect(pairings.accept({ ...input, workspaceId: "ws_01M9HOME" })).rejects.toMatchObject({
      code: "COMPUTER_PAIRING_OWN_WORKSPACE",
    })
    const joined = deps(teamsDir, fake.fetch, { joinedWorkspaceIds: () => new Set(["ws_01M9HOME", WORKSPACE]) })
    const second = new Pairings(joined.deps)
    await expect(second.accept(input)).rejects.toMatchObject({ code: "COMPUTER_PAIRING_OWN_WORKSPACE" })
    expect(fake.calls).toEqual([])
    pairings.close()
    second.close()
  })

  it("keeps pairing.json and writes no join record when the share is refused, and says only the code", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea({ share: { status: 500 } })
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    await pairings.accept(input)
    await waitFor(() => made.lines.some((line) => line.includes("COMPUTER_PAIRING_SHARE_REFUSED")))
    expect(existsSync(join(teamsDir, WORKSPACE, "host-join.json"))).toBe(false)
    expect(existsSync(join(teamsDir, WORKSPACE, "pairing.json"))).toBe(true)
    const log = made.lines.join("\n")
    expect(log).not.toContain("D".repeat(43))
    expect(log).not.toMatch(/[A-Za-z0-9_-]{43}/u)
    pairings.close()
  })

  it("expires the pair, drops the pending file, and starts nothing", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea({
      reverts: [
        { status: 200, json: { workspaceId: WORKSPACE, workspaceSlug: SLUG, hostId: "host_p1", state: "pending" } },
      ],
    })
    const made = deps(teamsDir, fake.fetch)
    let clock = Date.now()
    const pairings = new Pairings({
      ...made.deps,
      now: () => clock,
      sleep: async () => {
        clock += 120_000
      },
    })
    await pairings.accept(input)
    await waitFor(() => made.lines.some((line) => line.includes("COMPUTER_PAIRING_EXPIRED")))
    expect(made.registered).toEqual([])
    expect(existsSync(join(teamsDir, WORKSPACE, "pairing.json"))).toBe(false)
    expect(existsSync(join(teamsDir, WORKSPACE, "host-join.json"))).toBe(false)
    pairings.close()
  })

  it("treats a repeat accept while pending as accepted and asks for one device request", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea({
      reverts: [
        { status: 503, json: { error: { code: "HOST_REGISTRATION_UNSETTLED" } } },
        { status: 503, json: { error: { code: "HOST_REGISTRATION_UNSETTLED" } } },
      ],
    })
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    await expect(pairings.accept(input)).resolves.toBe("accepted")
    await expect(pairings.accept(input)).resolves.toBe("accepted")
    await waitFor(() => made.registered.length === 1)
    expect(fake.calls.filter((call) => call.path === "/api/computer-approvals").length).toBe(1)
    pairings.close()
  })

  it("keeps one share across simultaneous accepts and a restart", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea({ share: { status: 503 } })
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    expect(await Promise.all([pairings.accept(input), pairings.accept(input)])).toEqual(["accepted", "accepted"])
    await waitFor(() => made.lines.some((line) => line.includes("COMPUTER_PAIRING_SHARE_REFUSED")))
    pairings.close()

    const resumed = fakeHightea()
    const restarted = deps(teamsDir, resumed.fetch)
    const again = new Pairings(restarted.deps)
    again.restore()
    await waitFor(() => restarted.registered.length === 1)
    again.close()
    expect(fake.calls.map((call) => call.path)).toEqual(["/api/computer-approvals", "/api/computer-approvals/share"])
    expect(resumed.calls[0]).toEqual(fake.calls[1])
  })

  it("rejects a scope change during device creation and lets another team start", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea({ share: { status: 503 } })
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    const first = pairings.accept(input)
    const changed = pairings.accept({ ...input, workspaceSlug: "changed" })
    const other = pairings.accept({ ...input, workspaceId: "ws_01M9NEXT", approvalRef: `csa_${"B".repeat(32)}` })
    await expect(changed).rejects.toMatchObject({ code: "COMPUTER_PAIRING_SCOPE_MISMATCH" })
    expect(await Promise.all([first, other])).toEqual(["accepted", "accepted"])
    expect(fake.calls.filter((call) => call.path === "/api/computer-approvals")).toHaveLength(2)
    expect(fake.calls.filter((call) => call.path.endsWith("/share"))).toHaveLength(2)
    pairings.close()
  })

  it("resumes a pending pair after a restart, from pairing.json", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea()
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    await pairings.accept(input)
    await waitFor(() => made.registered.length === 1)
    pairings.close()
    safeRemoveSync(join(teamsDir, WORKSPACE), { within: realpathSync(teamsDir), allowMissing: true })
    const pending = {
      v: 1,
      origin: ORIGIN,
      approvalRef: APPROVAL,
      accountId: ACCOUNT,
      computerId: keyId,
      workspaceId: WORKSPACE,
      workspaceSlug: SLUG,
      requestId: "car_AAAAAAAAAAAAAAAAAAAAAAAA",
      deviceSecret: "D".repeat(43),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      credential: "C".repeat(43),
    }
    mkdirSync(join(teamsDir, WORKSPACE), { recursive: true, mode: 0o700 })
    writeFileSync(join(teamsDir, WORKSPACE, "pairing.json"), JSON.stringify(pending), { mode: 0o600 })
    const restarted = deps(teamsDir, fake.fetch)
    const again = new Pairings(restarted.deps)
    again.restore()
    await waitFor(() => restarted.registered.length === 1)
    expect(restarted.registered[0]?.workspaceId).toBe(WORKSPACE)
    expect(readFileSync(join(teamsDir, WORKSPACE, "host-secret"), "utf8")).toBe("C".repeat(43))
    again.close()
  })

  it("restore resumes only its own origin's pending pair (S1 review: a host serving two origins)", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea()
    const pending = {
      v: 1,
      origin: "https://staging.example",
      approvalRef: APPROVAL,
      accountId: ACCOUNT,
      computerId: keyId,
      workspaceId: WORKSPACE,
      workspaceSlug: SLUG,
      requestId: "car_AAAAAAAAAAAAAAAAAAAAAAAA",
      deviceSecret: "D".repeat(43),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      credential: "C".repeat(43),
    }
    mkdirSync(join(teamsDir, WORKSPACE), { recursive: true, mode: 0o700 })
    writeFileSync(join(teamsDir, WORKSPACE, "pairing.json"), JSON.stringify(pending), { mode: 0o600 })
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    pairings.restore()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fake.calls).toEqual([])
    expect(existsSync(join(teamsDir, WORKSPACE, "pairing.json"))).toBe(true)
    pairings.close()
  })

  it("deletes a leftover pairing.json beside a registered team on restore", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea()
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    await pairings.accept(input)
    await waitFor(() => made.registered.length === 1)
    pairings.close()
    writeFileSync(join(teamsDir, WORKSPACE, "pairing.json"), "{}", { mode: 0o600 })
    const restarted = deps(teamsDir, fake.fetch)
    const again = new Pairings(restarted.deps)
    again.restore()
    expect(existsSync(join(teamsDir, WORKSPACE, "pairing.json"))).toBe(false)
    expect(restarted.registered).toEqual([])
    again.close()
  })

  it("writes no installation-key anywhere under teams, and never logs a secret", async () => {
    const teamsDir = freshTeamsDir()
    const fake = fakeHightea()
    const made = deps(teamsDir, fake.fetch)
    const pairings = new Pairings(made.deps)
    await pairings.accept(input)
    await waitFor(() => made.registered.length === 1)
    expect(readdirSync(join(teamsDir, WORKSPACE)).includes("installation-key")).toBe(false)
    const secret = readFileSync(join(teamsDir, WORKSPACE, "host-secret"), "utf8")
    expect(made.lines.join("\n")).not.toContain(secret)
    pairings.close()
  })

  it("computes the digest of the bearer token, as the members route hashes it", () => {
    expect(credentialDigest("abc")).toBe(`sha256:${createHash("sha256").update("abc").digest("hex")}`)
  })
})
