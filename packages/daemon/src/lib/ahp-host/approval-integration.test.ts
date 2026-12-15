/**
 * @failure a browser approval that never joins this host's wake verification, or a revoke the next wake does not see.
 * @level l1
 * @consumer #45361 first disposable fixture: approval -> trusted list -> signed wake -> revoke -> refused wake.
 * @testonly a disposable team folder, test-only Ed25519 keys, and a seeded owner key; no live grant.
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { expect, test } from "vitest"
import {
  applyOwnerApprove,
  applyOwnerRevoke,
  ownerApproveBytes,
  ownerRevokeBytes,
  registerApprovalRows,
} from "./approval.ts"
import { checkSignedMessage, loadTrustedKeys, signedPostBytes, TRUSTED_KEYS_FILE } from "./signed-asks.ts"
import { createHostTables } from "./tables.ts"

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const raw = Buffer.from(publicKey.export({ format: "der", type: "spki" }).subarray(-32)).toString("base64url")
  return { raw, privateKey }
}

const owner = keyPair()
const browser = keyPair()
const NOW = Date.parse("2026-12-14T00:00:00.000Z")

function fixture() {
  const tempRoot = realpathSync(tmpdir())
  const dir = mkdtempSync(join(tempRoot, "tribe-45361-"))
  // Disposable owner trust only: the production bootstrap stays a human act.
  return { dir, cleanup: () => safeRemoveSync(dir, { within: tempRoot, allowMissing: true }) }
}

function approve(dir: string, over: Partial<Parameters<typeof applyOwnerApprove>[1]> = {}) {
  const fields = {
    workspaceId: "ws_1",
    hostId: "host_1",
    approvalId: "ap_1",
    keyFingerprint: createHash("sha256").update(Buffer.from(browser.raw, "base64url")).digest("base64url"),
    publicKey: browser.raw,
    memberId: "m_ana",
    check: "K7Q2",
    approverAccountId: "acct_owner",
    issuedAt: "2026-12-14T00:00:00.000Z",
    ...over,
  }
  const signature = sign(null, ownerApproveBytes(fields), owner.privateKey).toString("base64url")
  return applyOwnerApprove(dir, {
    ...fields,
    signature,
    ownerPublicKey: owner.raw,
    expectedWorkspaceId: "ws_1",
    expectedHostId: "host_1",
    expectedCheck: "K7Q2",
    nowMs: NOW,
  })
}

function wake(dir: string) {
  const fields = {
    workspaceId: "ws_1",
    roomId: "r_1",
    rootMessageId: null,
    authorMemberId: "m_ana",
    clientId: "c1",
    body: "hello",
    attachmentIds: [] as string[],
    createdAt: "2026-12-14T00:00:00.000Z",
  }
  const signature = sign(null, signedPostBytes(fields), browser.privateKey).toString("base64url")
  return checkSignedMessage(
    {
      id: "msg_1",
      text: "hello",
      authorMemberId: "m_ana",
      replyTo: null,
      signed: {
        keyId: createHash("sha256").update(Buffer.from(browser.raw, "base64url")).digest("base64url"),
        createdAt: fields.createdAt,
        signature,
        clientId: "c1",
        attachmentIds: [],
      },
    },
    { workspaceId: "ws_1", roomId: "r_1", keys: loadTrustedKeys(dir), nowMs: NOW },
  )
}

test("45361: owner approval joins wake verification, and revoke refuses the next wake without a restart", () => {
  const { dir, cleanup } = fixture()
  try {
    expect(wake(dir).ok).toBe(false)
    expect(approve(dir)).toEqual({ ok: true })
    expect(loadTrustedKeys(dir)).toHaveLength(1)
    expect(wake(dir)).toEqual({ ok: true })
    expect(
      applyOwnerRevoke(dir, {
        workspaceId: "ws_1",
        keyId: createHash("sha256").update(Buffer.from(browser.raw, "base64url")).digest("base64url"),
      }),
    ).toEqual({ ok: true })
    expect(loadTrustedKeys(dir)).toEqual([])
    expect(wake(dir).ok).toBe(false)
  } finally {
    cleanup()
  }
})

test("45361: dispatch through the host tables joins approval, trusted list and signed revoke on one registration", async () => {
  const { dir, cleanup } = fixture()
  try {
    const fingerprint = (raw: string) => createHash("sha256").update(Buffer.from(raw, "base64url")).digest("base64url")
    writeFileSync(
      join(dir, TRUSTED_KEYS_FILE),
      JSON.stringify([{ keyId: fingerprint(owner.raw), publicKey: owner.raw, owner: true }]) + "\n",
    )
    const tables = createHostTables()
    registerApprovalRows(tables, {
      dir,
      workspaceId: "ws_1",
      hostId: "host_1",
      pinnedCheck: (approvalId) => (approvalId === "ap_1" ? "K7Q2" : undefined),
      now: () => NOW,
    })
    const ctx = { notify: () => {}, linkUp: () => true, meta: undefined }
    const fields = {
      workspaceId: "ws_1",
      hostId: "host_1",
      approvalId: "ap_1",
      keyFingerprint: fingerprint(browser.raw),
      publicKey: browser.raw,
      memberId: "m_ana",
      check: "K7Q2",
      approverAccountId: "acct_owner",
      issuedAt: "2026-12-14T00:00:00.000Z",
    }
    const approveParams = {
      fields,
      signature: {
        keyId: fingerprint(owner.raw),
        signature: sign(null, ownerApproveBytes(fields), owner.privateKey).toString("base64url"),
      },
    }
    // Wrong registration: this team's handler refuses another workspace's approval and trusts nothing.
    const wrong = (await tables.handler("x-hh/browserApprovals/ownerApprove")!(
      { ...approveParams, fields: { ...fields, workspaceId: "ws_2" } },
      ctx,
    )) as { kind: string }
    expect(wrong.kind).toBe("refused")
    expect(loadTrustedKeys(dir)).toHaveLength(1)
    const approved = (await tables.handler("x-hh/browserApprovals/ownerApprove")!(approveParams, ctx)) as {
      kind: string
    }
    expect(approved.kind).toBe("approved")
    expect(wake(dir)).toEqual({ ok: true })
    const trusted = (await tables.handler("x-hh/browserApprovals/trusted")!(
      { workspaceId: "ws_1", hostId: "host_1" },
      ctx,
    )) as { browsers: Array<{ keyId: string }> }
    expect(trusted.browsers.map((row) => row.keyId)).toContain(fingerprint(browser.raw))
    const revokeFields = {
      workspaceId: "ws_1",
      hostId: "host_1",
      keyId: fingerprint(browser.raw),
      approverAccountId: "acct_owner",
      issuedAt: "2026-12-14T00:00:00.000Z",
    }
    const revoked = (await tables.handler("x-hh/browserApprovals/ownerRevoke")!(
      {
        fields: revokeFields,
        signature: {
          keyId: fingerprint(owner.raw),
          signature: sign(null, ownerRevokeBytes(revokeFields), owner.privateKey).toString("base64url"),
        },
      },
      ctx,
    )) as { kind: string }
    expect(revoked.kind).toBe("revoked")
    // The last eligible key is gone: a signed wake is refused, with no restart.
    expect(wake(dir).ok).toBe(false)
  } finally {
    cleanup()
  }
})

test("45361: wrong team, wrong check and a non-owner signature trust nothing", () => {
  const { dir, cleanup } = fixture()
  try {
    expect(approve(dir, { workspaceId: "ws_2" }).ok).toBe(false)
    expect(approve(dir, { check: "XXXX", expectedCheck: "K7Q2" }).ok).toBe(false)
    const fields = {
      workspaceId: "ws_1",
      hostId: "host_1",
      approvalId: "ap_1",
      keyFingerprint: createHash("sha256").update(Buffer.from(browser.raw, "base64url")).digest("base64url"),
      publicKey: browser.raw,
      memberId: "m_ana",
      check: "K7Q2",
      approverAccountId: "acct_owner",
      issuedAt: "2026-12-14T00:00:00.000Z",
    }
    const forged = sign(null, ownerApproveBytes(fields), browser.privateKey).toString("base64url")
    expect(
      applyOwnerApprove(dir, {
        ...fields,
        signature: forged,
        ownerPublicKey: owner.raw,
        expectedWorkspaceId: "ws_1",
        expectedHostId: "host_1",
        expectedCheck: "K7Q2",
        nowMs: NOW,
      }).ok,
    ).toBe(false)
    expect(loadTrustedKeys(dir)).toEqual([])
  } finally {
    cleanup()
  }
})
