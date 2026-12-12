/**
 * #44572 (@cto/hightea GO condition 3): with one installation key in several teams, team B's link must never make a
 * team-A member resolve as one of its agents. Tribe's side: each link aliases only its own team's seat-file members
 * (multi-team.test.ts T1). Hightea's side, run here as Hightea runs it: its own installation attestation
 * (hicloud-cf-team computer-approvals.ts ComputerApprovals.attestInstallation, on its own SQLite-backed D1 test storage),
 * given a team-B proof that aliases a team-A member.
 *
 * Cross-repo by path, as tribe-ahp-contract.hightea.test.ts does: the Hightea checkout at HIGHTEA_ROOT (default
 * /hh/hightea). A missing checkout or module fails by name with the cure; it never skips.
 *
 * FINDING (2026-12-11, Hightea 669e842684): attestInstallation does NOT refuse such a proof. It checks the proof's
 * shape, that an asserted origin is the socket's own team, and the signature, and never reads the aliased members; the
 * Gateway then stores the alias catalog as sent (gateway.ts `agent_aliases_json`). The alias resolves to nothing only
 * because the readers look members up in the alias's own team (computer-sharing-routes.ts source team listMembers;
 * workspace-object.ts host.agentAliases by member id). The test below pins that finding, so the day Hightea adds the
 * Gateway check @cto/hightea named, it fails here by name and its expectation flips to refused.
 *
 * @failure  team B's Tribe link aliases a team-A member and Hightea attests it, so a member of one team could be read
 *           as an agent of a computer in another
 * @level    l1
 * @consumer #44572 one Tribe host in several teams (@cto/hightea GO condition 3)
 * @testonly none
 */
import { execFileSync } from "node:child_process"
import { createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { installationProof, installationSigner, localAgentId } from "./frames.ts"

const HIGHTEA_ROOT = process.env.HIGHTEA_ROOT ?? "/hh/hightea"
const CURE = `clone the Hightea repo at ${HIGHTEA_ROOT}, or set HIGHTEA_ROOT to a checkout that has packages/hicloud-cf-team`
const MODULES = {
  approvals: join(HIGHTEA_ROOT, "packages/hicloud-cf-team/src/computer-approvals.ts"),
  members: join(HIGHTEA_ROOT, "packages/hicloud-cf-team/src/members-store.ts"),
  migrations: join(HIGHTEA_ROOT, "packages/hicloud-cf-team/src/migrations.ts"),
  askToken: join(HIGHTEA_ROOT, "packages/hicloud-cf-team/src/member-ask-token.ts"),
  testing: join(HIGHTEA_ROOT, "packages/hicloud-cf-core/src/testing.ts"),
} as const

function highteaHead(): string {
  try {
    return execFileSync("git", ["-C", HIGHTEA_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  } catch (error) {
    throw new Error(`44572 contract: no Hightea git checkout at ${HIGHTEA_ROOT} (${String(error)}); ${CURE}`)
  }
}
for (const [what, path] of Object.entries(MODULES)) {
  if (!existsSync(path)) throw new Error(`44572 contract: Hightea's ${what} module ${path} is missing; ${CURE}`)
}
const HEAD = highteaHead()
const at = (what: string) => `${what} (Hightea ${HEAD})`

type Attestation = { accountId: string; challenge: string; workspaceId: string; hostId: string }
type Approvals = { attestInstallation(registration: Attestation, proof: unknown): Promise<string | null> }
const { ComputerApprovals } = (await import(MODULES.approvals)) as {
  ComputerApprovals: new (members: unknown, now?: () => number) => Approvals
}
const { MembersStore } = (await import(MODULES.members)) as {
  MembersStore: new (options: { db: unknown }) => { ensureMigrated(): Promise<void> }
}
const { storageToD1Database } = (await import(MODULES.migrations)) as {
  storageToD1Database: (storage: unknown) => unknown
}
const { memberAskKeyId } = (await import(MODULES.askToken)) as {
  memberAskKeyId: (publicKey: string) => Promise<string>
}
const { sqliteStorage } = (await import(MODULES.testing)) as {
  sqliteStorage: () => {
    sql: { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } }
  }
}

/** Hightea's own team store on in-memory SQLite, with this computer installed for the account (as a pairing leaves it). */
async function hightea(key: KeyObject) {
  const storage = sqliteStorage()
  const members = new MembersStore({ db: storageToD1Database(storage) })
  await members.ensureMigrated()
  const approvals = new ComputerApprovals(members, () => 1_795_100_000_000)
  const publicKey = String(createPublicKey(key).export({ format: "jwk" }).x)
  const computerId = await memberAskKeyId(publicKey)
  storage.sql.exec(
    "INSERT INTO computer_installations (owner_account_id, computer_id, public_key) VALUES (?, ?, ?)",
    "acct_owner",
    computerId,
    publicKey,
  )
  return { approvals, storage, computerId }
}

describe("#44572 condition 3: team B's link aliasing a team-A member, against Hightea's own attestation", () => {
  const teamA = { accountId: "acct_owner", challenge: "conn-a", workspaceId: "ws_team_a", hostId: "host_a" }
  const teamB = { accountId: "acct_owner", challenge: "conn-b", workspaceId: "ws_team_b", hostId: "host_b" }
  const memberOfA = "mem_team_a_agent"
  const memberOfB = "mem_team_b_agent"

  test("Tribe's own proofs: home team A asserts its origin and its member; team B asserts no origin and only its member", async () => {
    const { privateKey } = generateKeyPairSync("ed25519")
    const { approvals, computerId } = await hightea(privateKey)
    // Exactly what each team's link signs (link.ts: assertOrigin only for home; members from that team's seat lane).
    const proofA = installationProof(privateKey, teamA, { members: [memberOfA], originWorkspaceId: teamA.workspaceId })
    const proofB = installationProof(privateKey, teamB, { members: [memberOfB] })
    expect(await approvals.attestInstallation(teamA, proofA), at("home team A attests")).toBe(computerId)
    expect(await approvals.attestInstallation(teamB, proofB), at("team B attests")).toBe(computerId)
    expect(proofB.originWorkspaceId).toBeUndefined()
    // The S3 signer's keyId is the computerId Hightea derives for this key (a pairing's input.computerId must equal it).
    expect(installationSigner(privateKey).keyId, at("signer keyId = Hightea computerId")).toBe(computerId)
    // A non-home proof that asserted A's origin on B's socket would be refused whole (condition 2's reason).
    const wrongOrigin = installationProof(
      privateKey,
      { ...teamB, challenge: "conn-b2" },
      {
        members: [memberOfB],
        originWorkspaceId: teamA.workspaceId,
      },
    )
    expect(
      await approvals.attestInstallation({ ...teamB, challenge: "conn-b2" }, wrongOrigin),
      at("origin of another team"),
    ).toBeNull()
  })

  test("FINDING: Hightea's attestation accepts a team-B proof that aliases a team-A member (no refusal; it never resolves only because readers scope members by team)", async () => {
    const { privateKey } = generateKeyPairSync("ed25519")
    const { approvals, computerId } = await hightea(privateKey)
    expect(
      await approvals.attestInstallation(
        teamA,
        installationProof(privateKey, teamA, { members: [memberOfA], originWorkspaceId: teamA.workspaceId }),
      ),
    ).toBe(computerId)
    const crossTeam = installationProof(privateKey, teamB, { members: [memberOfA, memberOfB] })
    expect(crossTeam.agentAliases).toEqual([
      { memberId: memberOfA, localAgentId: localAgentId(privateKey, memberOfA) },
      { memberId: memberOfB, localAgentId: localAgentId(privateKey, memberOfB) },
    ])
    const attested = await approvals.attestInstallation(teamB, crossTeam)
    // If this fails because attested is null, Hightea now refuses the cross-team alias at attestation (the Gateway check
    // @cto/hightea named for condition 3): flip this to toBeNull() and drop the FINDING note above.
    expect(
      attested,
      at(
        "FINDING #44572 condition 3: attestInstallation accepted team B's proof aliasing team-A member mem_team_a_agent; Hightea does not refuse it",
      ),
    ).toBe(computerId)
  })
})
