/**
 * #45361: this host checks member-signed wakes itself (shape (a), @cto/hightea ruling via @cpo/host 81800237).
 * The verifier is plain Node Ed25519 over the canonical signed-post bytes (Hightea #38271), ported here because
 * lane 1 imports no Hightea package (contract.ts). Keys are the ones this host's owner approved, in
 * `<stateDir>/ahp-trusted-keys.json`: [{ keyId, publicKey (base64url raw), name?, memberId? }]. The host declares
 * `member-signed-asks` only while at least one key is enrolled and this check runs on every wake.
 */
import { createPublicKey, verify } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const MEMBER_SIGNED_ASKS_CAPABILITY = "member-signed-asks"
export const TRUSTED_KEYS_FILE = "ahp-trusted-keys.json"

export interface TrustedKey {
  readonly keyId: string
  /** Raw Ed25519 public key, base64url. */
  readonly publicKey: string
  readonly name?: string
  readonly memberId?: string
  /** The host owner's own key. Only a key added by sign-in may be removed from another owner browser. */
  readonly owner?: boolean
  readonly signedInAt?: string
  readonly addedAt?: string
}

export interface SignedEnvelope {
  readonly keyId: string
  readonly createdAt: string
  readonly signature: string
  readonly clientId: string
  readonly attachmentIds: readonly string[]
}

/** The canonical bytes a signature covers (v1 JSON, fixed key order; port of @hi/ahp-ext signedPostText). */
export function signedPostBytes(fields: {
  readonly workspaceId: string
  readonly roomId: string
  readonly rootMessageId: string | null
  readonly authorMemberId: string
  readonly clientId: string
  readonly body: string
  readonly attachmentIds: readonly string[]
  readonly createdAt: string
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      workspaceId: fields.workspaceId,
      roomId: fields.roomId,
      rootMessageId: fields.rootMessageId,
      authorMemberId: fields.authorMemberId,
      clientId: fields.clientId,
      body: fields.body,
      attachmentIds: [...fields.attachmentIds],
      createdAt: fields.createdAt,
    }),
  )
}

const ED25519_SPKI_HEADER = Buffer.from("302a300506032b6570032100", "hex")

/** Owner-approved keys from the state dir; a missing file enrols none, a malformed one is loud. */
export function loadTrustedKeys(stateDir: string): readonly TrustedKey[] {
  const path = join(stateDir, TRUSTED_KEYS_FILE)
  if (!existsSync(path)) return []
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
  if (!Array.isArray(parsed)) throw new Error(`${TRUSTED_KEYS_FILE} must be a list of { keyId, publicKey }`)
  return parsed.map((row, index) => {
    const key = row as Partial<Record<keyof TrustedKey, unknown>>
    if (typeof key.keyId !== "string" || typeof key.publicKey !== "string") {
      throw new Error(`${TRUSTED_KEYS_FILE} row ${index} needs string keyId and publicKey`)
    }
    return {
      keyId: key.keyId,
      publicKey: key.publicKey,
      ...(typeof key.name === "string" ? { name: key.name } : {}),
      ...(typeof key.memberId === "string" ? { memberId: key.memberId } : {}),
      ...(key.owner === true ? { owner: true } : {}),
      ...(typeof key.signedInAt === "string" && Number.isFinite(Date.parse(key.signedInAt))
        ? { signedInAt: key.signedInAt }
        : {}),
      ...(typeof key.addedAt === "string" ? { addedAt: key.addedAt } : {}),
    }
  })
}

export type SignatureCheck =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly code: "ASK_UNSIGNED" | "ROOM_ASKS_UNTRUSTED" | "ASK_STALE" | "ASK_REPLAYED"
      readonly why: string
    }

/** A signed ask older than this is stale (the same 10 minutes as ahpd-ext-hi's ask-gate). */
export const SIGNED_ASK_MAX_AGE_MS = 10 * 60_000

/** Check one signed message against the enrolled keys; an unenrolled key is untrusted, never unsigned. */
export function checkSignedMessage(
  message: {
    readonly id: string
    readonly text: string
    readonly authorMemberId: string
    readonly replyTo: string | null
    readonly signed: SignedEnvelope
  },
  context: {
    readonly workspaceId: string
    readonly roomId: string
    readonly keys: readonly TrustedKey[]
    /** Now in ms; an ask signed earlier than SIGNED_ASK_MAX_AGE_MS ago is stale. */
    readonly nowMs?: number
    /** Only the original delivery can retry a failed wake write. */
    readonly seenDeliveries?: ReadonlyMap<string, { readonly deliveryId: string; readonly retryable: boolean }>
    readonly deliveryId?: string
  },
): SignatureCheck {
  const signed = message.signed
  const key = context.keys.find((trusted) => trusted.keyId === signed.keyId)
  if (key === undefined) {
    return {
      ok: false,
      code: "ROOM_ASKS_UNTRUSTED",
      why: `message ${message.id} is signed by key ${signed.keyId}, which this host does not trust yet`,
    }
  }
  if (key.memberId !== undefined && key.memberId !== message.authorMemberId) {
    return {
      ok: false,
      code: "ASK_UNSIGNED",
      why: `message ${message.id}'s key ${signed.keyId} is bound to another member`,
    }
  }
  const bytes = signedPostBytes({
    workspaceId: context.workspaceId,
    roomId: context.roomId,
    rootMessageId: message.replyTo,
    authorMemberId: message.authorMemberId,
    clientId: signed.clientId,
    body: message.text,
    attachmentIds: signed.attachmentIds,
    createdAt: signed.createdAt,
  })
  const signature = Buffer.from(signed.signature, "base64url")
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_HEADER, Buffer.from(key.publicKey, "base64url")]),
    format: "der",
    type: "spki",
  })
  if (signature.length !== 64 || !verify(null, bytes, publicKey, signature)) {
    return {
      ok: false,
      code: "ASK_UNSIGNED",
      why: `message ${message.id}'s signature by ${key.name ?? signed.keyId} does not match what the room returned`,
    }
  }
  if (context.nowMs !== undefined && context.nowMs - Date.parse(signed.createdAt) > SIGNED_ASK_MAX_AGE_MS) {
    return {
      ok: false,
      code: "ASK_STALE",
      why: `message ${message.id} was signed at ${signed.createdAt}, over 10 minutes ago`,
    }
  }
  const seenAt = context.seenDeliveries?.get(signed.clientId)
  if (seenAt !== undefined && (!seenAt.retryable || seenAt.deliveryId !== context.deliveryId)) {
    return {
      ok: false,
      code: "ASK_REPLAYED",
      why: `message ${message.id}'s client id ${signed.clientId} was already admitted under delivery ${seenAt.deliveryId}`,
    }
  }
  return { ok: true }
}
