/**
 * #45361: the receiving host side of browser owner approval. An approval adds one scoped key to the team
 * folder's trusted-keys file that signed wake verification already reads (signed-asks.ts); a revoke removes
 * it there, so the next wake sees the change with no restart and no second authority. Signed bytes are the
 * port of Hightea's ownerApproveText (lane 1 imports no Hightea package, contract.ts).
 */
import { createPublicKey, verify } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { loadTrustedKeys, TRUSTED_KEYS_FILE, type TrustedKey } from "./signed-asks.ts"

export const OWNER_APPROVE_METHOD = "x-hh/browserApprovals/ownerApprove"
const APPROVE_MAX_AGE_MS = 10 * 60_000
const ED25519_SPKI_HEADER = Buffer.from("302a300506032b6570032100", "hex")

export interface OwnerApproveFields {
  readonly workspaceId: string
  readonly hostId: string
  readonly approvalId: string
  /** The keyId of the browser key this approval trusts (base64url SHA-256 of its raw public key). */
  readonly keyFingerprint: string
  readonly publicKey: string
  readonly memberId: string
  readonly check: string
  readonly approverAccountId: string
  readonly issuedAt: string
}

/** Canonical bytes the owner signs: fixed key order, opening with the method so a signed post can never approve. */
export function ownerApproveBytes(fields: OwnerApproveFields): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      method: OWNER_APPROVE_METHOD,
      workspaceId: fields.workspaceId,
      hostId: fields.hostId,
      approvalId: fields.approvalId,
      keyFingerprint: fields.keyFingerprint,
      check: fields.check,
      approverAccountId: fields.approverAccountId,
      issuedAt: fields.issuedAt,
    }),
  )
}

function verifySignature(publicKeyRaw: string, bytes: Uint8Array, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_HEADER, Buffer.from(publicKeyRaw, "base64url")]), format: "der", type: "spki" })
    return verify(null, bytes, key, Buffer.from(signature, "base64url"))
  } catch {
    return false
  }
}

function writeTrustedKeys(dir: string, keys: readonly TrustedKey[]): void {
  writeFileSync(join(dir, TRUSTED_KEYS_FILE), JSON.stringify(keys, null, 2) + "\n")
}

export type ApprovalResult = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly why: string }

/** Apply one owner approval to this team's trusted keys. Every refusal leaves the file unchanged. */
export function applyOwnerApprove(
  dir: string,
  input: OwnerApproveFields & {
    readonly signature: string
    /** The already locally trusted owner browser key (production bootstrap is a human act, never this call). */
    readonly ownerPublicKey: string
    readonly expectedWorkspaceId: string
    readonly expectedHostId: string
    readonly expectedCheck: string
    readonly nowMs: number
  },
): ApprovalResult {
  if (input.workspaceId !== input.expectedWorkspaceId || input.hostId !== input.expectedHostId) {
    return { ok: false, code: "OWNER_APPROVE_WRONG_HOST", why: "the approval names another workspace or host" }
  }
  if (input.check !== input.expectedCheck) {
    return { ok: false, code: "OWNER_APPROVE_CHECK_MISMATCH", why: "the check characters are not the ones this host pinned" }
  }
  const issuedMs = Date.parse(input.issuedAt)
  if (!Number.isFinite(issuedMs) || Math.abs(input.nowMs - issuedMs) > APPROVE_MAX_AGE_MS) {
    return { ok: false, code: "OWNER_APPROVE_STALE", why: "the approval is not fresh" }
  }
  if (!verifySignature(input.ownerPublicKey, ownerApproveBytes(input), input.signature)) {
    return { ok: false, code: "OWNER_APPROVE_BAD_SIGNATURE", why: "the signature is not the trusted owner key's" }
  }
  const keys = loadTrustedKeys(dir)
  if (keys.some((key) => key.keyId === input.keyFingerprint)) return { ok: true }
  writeTrustedKeys(dir, [...keys, { keyId: input.keyFingerprint, publicKey: input.publicKey, memberId: input.memberId }])
  return { ok: true }
}

/** Remove one trusted key from this team's file; the next wake reads the smaller set. */
export function applyOwnerRevoke(dir: string, input: { readonly workspaceId: string; readonly keyId: string }): ApprovalResult {
  void input.workspaceId
  const keys = loadTrustedKeys(dir)
  const next = keys.filter((key) => key.keyId !== input.keyId)
  if (next.length === keys.length) return { ok: false, code: "OWNER_REVOKE_NOT_TRUSTED", why: "no browser with that key is trusted here" }
  writeTrustedKeys(dir, next)
  return { ok: true }
}

