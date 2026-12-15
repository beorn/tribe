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
  writeTrustedKeys(dir, [...keys, { keyId: input.keyFingerprint, publicKey: input.publicKey, memberId: input.memberId, addedAt: input.issuedAt }])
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

export const OWNER_REVOKE_METHOD = "x-hh/browserApprovals/ownerRevoke"
export const TRUSTED_METHOD = "x-hh/browserApprovals/trusted"

export interface OwnerRevokeFields {
  readonly workspaceId: string
  readonly hostId: string
  readonly keyId: string
  readonly approverAccountId: string
  readonly issuedAt: string
}

/** Canonical bytes the owner signs for a revoke: its own method first, as in Hightea's ownerRevokeText. */
export function ownerRevokeBytes(fields: OwnerRevokeFields): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      method: OWNER_REVOKE_METHOD,
      workspaceId: fields.workspaceId,
      hostId: fields.hostId,
      keyId: fields.keyId,
      approverAccountId: fields.approverAccountId,
      issuedAt: fields.issuedAt,
    }),
  )
}

function ownerKey(dir: string) {
  return loadTrustedKeys(dir).find((key) => key.owner === true)
}

function fresh(issuedAt: string, nowMs: number): boolean {
  const issuedMs = Date.parse(issuedAt)
  return Number.isFinite(issuedMs) && Math.abs(nowMs - issuedMs) <= APPROVE_MAX_AGE_MS
}

interface ApprovalRowsOptions {
  readonly dir: string
  readonly workspaceId: string
  readonly hostId: string
  /** The host-pinned check characters for a waiting approval; undefined refuses as not waiting. */
  readonly pinnedCheck?: (approvalId: string) => string | undefined
  readonly now?: () => number
}

/**
 * The registration's approval rows on the host tables: owner approve, trusted list and signed revoke,
 * under the existing cloud-to-host method names. Dispatch goes through tables.handler like every row.
 */
export function registerApprovalRows(
  tables: { method(name: string, handler: (params: unknown, ctx: unknown) => unknown): void },
  options: ApprovalRowsOptions,
): void {
  const now = options.now ?? (() => Date.now())
  tables.method(OWNER_APPROVE_METHOD, (params) => {
    const request = params as { fields?: OwnerApproveFields & { publicKey?: string; memberId?: string }; signature?: { keyId?: string; signature?: string } }
    const fields = request?.fields
    const owner = ownerKey(options.dir)
    if (fields === undefined || request?.signature?.signature === undefined) {
      return { kind: "refused", code: "OWNER_APPROVE_UNSIGNED", reason: "the approve carries no signed fields" }
    }
    if (owner === undefined || request.signature.keyId !== owner.keyId) {
      return { kind: "refused", code: "OWNER_APPROVE_KEY_UNTRUSTED", reason: "the signer is not this host's trusted owner key" }
    }
    const check = options.pinnedCheck?.(fields.approvalId)
    if (check === undefined) {
      return { kind: "refused", code: "OWNER_APPROVE_NOT_WAITING", reason: "no browser approval is waiting with a pinned check here" }
    }
    const result = applyOwnerApprove(options.dir, {
      ...fields,
      publicKey: fields.publicKey ?? "",
      memberId: fields.memberId ?? "",
      signature: request.signature.signature,
      ownerPublicKey: owner.publicKey,
      expectedWorkspaceId: options.workspaceId,
      expectedHostId: options.hostId,
      expectedCheck: check,
      nowMs: now(),
    })
    return result.ok
      ? { kind: "approved", browser: fields.memberId ?? "", keyId: fields.keyFingerprint }
      : { kind: "refused", code: result.code, reason: result.why }
  })
  tables.method(TRUSTED_METHOD, (params) => {
    const request = params as { workspaceId?: string; hostId?: string }
    if (request?.workspaceId !== options.workspaceId || request?.hostId !== options.hostId) {
      return { browsers: [] }
    }
    return {
      browsers: loadTrustedKeys(options.dir).map((key) => ({
        keyId: key.keyId,
        name: key.name ?? "",
        personName: null,
        addedAt: key.addedAt ?? "",
        everyTeam: key.owner === true,
        web: null,
      })),
    }
  })
  tables.method(OWNER_REVOKE_METHOD, (params) => {
    const request = params as { fields?: OwnerRevokeFields; signature?: { keyId?: string; signature?: string } }
    const fields = request?.fields
    const owner = ownerKey(options.dir)
    if (fields === undefined || request?.signature?.signature === undefined) {
      return { kind: "refused", code: "OWNER_REVOKE_UNSIGNED", reason: "the revoke carries no signed fields" }
    }
    if (owner === undefined || request.signature.keyId !== owner.keyId) {
      return { kind: "refused", code: "OWNER_REVOKE_KEY_UNTRUSTED", reason: "the signer is not this host's trusted owner key" }
    }
    if (fields.workspaceId !== options.workspaceId || fields.hostId !== options.hostId) {
      return { kind: "refused", code: "OWNER_REVOKE_WRONG_HOST", reason: "the revoke names another workspace or host" }
    }
    if (!fresh(fields.issuedAt, now())) {
      return { kind: "refused", code: "OWNER_REVOKE_STALE", reason: "the revoke is not fresh" }
    }
    if (fields.keyId === owner.keyId) {
      return { kind: "refused", code: "OWNER_REVOKE_OWNER_KEY", reason: "an owner key is removed only at the host" }
    }
    if (!verifySignature(owner.publicKey, ownerRevokeBytes(fields), request.signature.signature)) {
      return { kind: "refused", code: "OWNER_REVOKE_BAD_SIGNATURE", reason: "the signature is not the trusted owner key's" }
    }
    const result = applyOwnerRevoke(options.dir, { workspaceId: fields.workspaceId, keyId: fields.keyId })
    return result.ok
      ? { kind: "revoked", browser: "", keyId: fields.keyId }
      : { kind: "refused", code: result.code, reason: result.why }
  })
}

