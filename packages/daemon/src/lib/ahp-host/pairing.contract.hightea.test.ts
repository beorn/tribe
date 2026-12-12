/**
 * #44572 S3 (@dev/30's interface): the pair a second Hightea team with this installation — this test pins Tribe's signed
 * tuple, its share body and its input mirror against Hightea's own validators, so a Gateway change to any of them fails
 * here before a host pairs a wrong thing.
 *
 * Cross-repo by name: reads the Hightea checkout at HIGHTEA_ROOT (default /hh/hightea) and imports, by path, only
 * `@hi/ahp-ext`'s exported schemas and bytes (packages/hi-ahp-ext/src/index.ts). Nothing here is a package dependency of
 * the daemon. A missing checkout or a missing export fails by name with the cure; it never skips. The Hightea HEAD it
 * read is in every failure.
 *
 * @failure  Hightea changes computerShareProofBytes, ComputerShareProofSchema or ComputerPairingInputSchema and Tribe's
 *           pair signs or sends something the Gateway refuses
 * @level    l1
 * @consumer #44572 pair (S3), wired by S1's startTeam
 * @testonly none
 * @reach    fs-read <Hightea's packages/hi-ahp-ext entry, outside this repo>
 */
import { execFileSync } from "node:child_process"
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto"
import { existsSync, mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, test } from "vitest"
import { computerShareProofBytes, credentialDigest, parsePairingInput, Pairings, type PairingDeps } from "./pairing.ts"

const HIGHTEA_ROOT = process.env.HIGHTEA_ROOT ?? "/hh/hightea"
const ENTRY = join(HIGHTEA_ROOT, "packages/hi-ahp-ext/src/index.ts")
const CURE = `clone the Hightea repo at ${HIGHTEA_ROOT}, or set HIGHTEA_ROOT to a checkout that has packages/hi-ahp-ext`
if (!existsSync(ENTRY)) throw new Error(`pairing contract: Hightea's @hi/ahp-ext entry ${ENTRY} is missing; ${CURE}`)
const HEAD = (() => {
  try {
    return execFileSync("git", ["-C", HIGHTEA_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  } catch (error) {
    throw new Error(`pairing contract: no Hightea git checkout at ${HIGHTEA_ROOT} (${String(error)}); ${CURE}`)
  }
})()
const SYMBOLS = ["ComputerPairingInputSchema", "ComputerShareProofSchema", "computerShareProofBytes"] as const
const loaded = (await import(ENTRY)) as Record<string, unknown>
const missing = SYMBOLS.filter((name) => loaded[name] === undefined)
if (missing.length > 0) {
  throw new Error(`pairing contract: @hi/ahp-ext at Hightea ${HEAD} no longer exports ${missing.join(", ")} (${ENTRY})`)
}
interface SafeParse {
  safeParse(value: unknown): { success: boolean }
}
const hightea = loaded as unknown as {
  ComputerPairingInputSchema: SafeParse
  ComputerShareProofSchema: SafeParse
  computerShareProofBytes(fields: {
    accountId: string
    computerId: string
    workspaceId: string
    approvalRef: string
    requestId: string
    credentialDigest: string
  }): Uint8Array
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
})

const { privateKey, publicKey } = generateKeyPairSync("ed25519")
/** computerId = sha256(publicKey), as computer-approvals.ts:888 computes it. */
const computerId = createHash("sha256")
  .update(publicKey.export({ format: "der", type: "spki" }))
  .digest("base64url")
const APPROVAL = `csa_${"A".repeat(32)}`
const WORKSPACE = "ws_01M9PAIR"
const SLUG = "bearlymade"
const ORIGIN = "https://hightea.example"
const REQUEST_ID = "car_AAAAAAAAAAAAAAAAAAAAAAAA"
const DEVICE_SECRET = "D".repeat(43)
const fields = {
  accountId: "acct_01M9MBBA",
  computerId,
  workspaceId: WORKSPACE,
  approvalRef: APPROVAL,
  requestId: REQUEST_ID,
  credentialDigest: credentialDigest("e".repeat(43)),
}

describe("the pair's signed tuple and share body are Hightea's", () => {
  test("computerShareProofBytes signs the same bytes as @hi/ahp-ext", () => {
    expect(Array.from(computerShareProofBytes(fields))).toEqual(Array.from(hightea.computerShareProofBytes(fields)))
  })

  test("the share body a real accept sends parses under ComputerShareProofSchema, and its signature verifies over Hightea's bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "pairing-contract-"))
    dirs.push(root)
    let shareBody: Record<string, unknown> | undefined
    const send = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const path = new URL(String(input)).pathname
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      if (path === "/api/computer-approvals") {
        return Response.json({
          requestId: REQUEST_ID,
          deviceSecret: DEVICE_SECRET,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        })
      }
      if (path === "/api/computer-approvals/share") {
        shareBody = body
        return new Response(null, { status: 200 })
      }
      return Response.json({
        workspaceId: WORKSPACE,
        workspaceSlug: SLUG,
        hostId: "host_contract_1",
        state: "registered",
      })
    }
    let registered = false
    const deps: PairingDeps = {
      origin: ORIGIN,
      receivingWorkspaceId: "ws_01M9HOME",
      joinedWorkspaceIds: () => new Set(["ws_01M9HOME"]),
      installation: { keyId: computerId, sign: (bytes) => new Uint8Array(sign(null, bytes, privateKey)) },
      teamsDir: join(root, "teams"),
      hostName: "Contract box",
      pluginVersion: "0.0.0-test",
      ahpdVersion: "0.0.0-test",
      fetch: send as unknown as typeof fetch,
      sleep: async () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      onRegistered: () => {
        registered = true
      },
    }
    const pairings = new Pairings(deps)
    await pairings.accept({
      approvalRef: APPROVAL,
      accountId: fields.accountId,
      computerId,
      workspaceId: WORKSPACE,
      workspaceSlug: SLUG,
    })
    for (let i = 0; i < 200 && !registered; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(registered, `no registration at Hightea ${HEAD}`).toBe(true)
    expect(shareBody, `no share body at Hightea ${HEAD}`).toBeDefined()
    const body = shareBody ?? {}
    expect(
      hightea.ComputerShareProofSchema.safeParse(body).success,
      `the share body at Hightea ${HEAD}: ${JSON.stringify(Object.keys(body))}`,
    ).toBe(true)
    const signature = Buffer.from(String(body.signature), "base64url")
    const bytes = hightea.computerShareProofBytes({
      accountId: String(body.accountId),
      computerId: String(body.computerId),
      workspaceId: String(body.workspaceId),
      approvalRef: String(body.approvalRef),
      requestId: String(body.requestId),
      credentialDigest: String(body.credentialDigest),
    })
    expect(verify(null, bytes, publicKey, signature)).toBe(true)
    pairings.close()
  })
})

describe("the input mirror accepts and refuses what ComputerPairingInputSchema does", () => {
  const valid = { approvalRef: APPROVAL, accountId: "acct_1", computerId, workspaceId: WORKSPACE, workspaceSlug: SLUG }
  const cases: readonly (readonly [string, unknown])[] = [
    ["the valid input", valid],
    ["a missing accountId", { ...valid, accountId: undefined }],
    ["a sixth key", { ...valid, extra: "x" }],
    ["a short approvalRef", { ...valid, approvalRef: `csa_${"A".repeat(31)}` }],
    ["a capitalised slug", { ...valid, workspaceSlug: "Bearly" }],
    ["a 41-character slug", { ...valid, workspaceSlug: "a".repeat(41) }],
    ["a computerId outside the canonical base64url set", { ...valid, computerId: `${"A".repeat(42)}B` }],
    ["an empty workspaceId", { ...valid, workspaceId: "" }],
    ["a 129-character workspaceId", { ...valid, workspaceId: "w".repeat(129) }],
    ["a number for accountId", { ...valid, accountId: 5 }],
  ]
  for (const [name, value] of cases) {
    test(`agrees on ${name}`, () => {
      const upstream = hightea.ComputerPairingInputSchema.safeParse(value).success
      const mine = (() => {
        try {
          parsePairingInput(value)
          return true
        } catch {
          return false
        }
      })()
      expect(mine, `Hightea ${HEAD} accepts=${String(upstream)}; Tribe accepts=${String(mine)}`).toBe(upstream)
    })
  }
})
