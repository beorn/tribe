/**
 * @failure a signed wake this host cannot verify wakes the seat anyway, or an unenrolled key reads as unsigned.
 * @level l1
 * @consumer packages/daemon/src/lib/ahp-host/signed-asks.ts (the Tribe host's own signed-ask check, #45361)
 * @testonly none
 */
import { generateKeyPairSync, sign } from "node:crypto"
import { expect, test } from "vitest"
import { checkSignedMessage, signedPostBytes, type TrustedKey } from "./signed-asks.ts"

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const rawPublic = Buffer.from(publicKey.export({ format: "der", type: "spki" }).subarray(-32)).toString("base64url")
const key: TrustedKey = { keyId: "k1", publicKey: rawPublic, name: "browser", memberId: "m_ana" }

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
const signature = sign(null, signedPostBytes(fields), privateKey).toString("base64url")
const message = {
  id: "msg_1",
  text: "hello",
  authorMemberId: "m_ana",
  replyTo: null,
  signed: { keyId: "k1", createdAt: fields.createdAt, signature, clientId: "c1", attachmentIds: [] as string[] },
}
const ctx = { workspaceId: "ws_1", roomId: "r_1", keys: [key] }

test("a signature by an enrolled key verifies", () => {
  expect(checkSignedMessage(message, ctx)).toEqual({ ok: true })
})

test("a changed body fails as ASK_UNSIGNED", () => {
  const check = checkSignedMessage({ ...message, text: "changed" }, ctx)
  expect(check.ok).toBe(false)
  if (!check.ok) expect(check.code).toBe("ASK_UNSIGNED")
})

test("an unenrolled key is ROOM_ASKS_UNTRUSTED, never unsigned", () => {
  const check = checkSignedMessage(message, { ...ctx, keys: [] })
  expect(check.ok).toBe(false)
  if (!check.ok) expect(check.code).toBe("ROOM_ASKS_UNTRUSTED")
})

test("an ask signed over 10 minutes ago is ASK_STALE", () => {
  const check = checkSignedMessage(message, { ...ctx, nowMs: Date.parse("2026-12-14T00:11:00.000Z") })
  expect(check.ok).toBe(false)
  if (!check.ok) expect(check.code).toBe("ASK_STALE")
})

test("an already accepted client id under another delivery is ASK_REPLAYED; under the same delivery it is not", () => {
  const replayed = checkSignedMessage(message, { ...ctx, seenDeliveries: new Map([["c1", "d1"]]), deliveryId: "d2" })
  expect(replayed.ok).toBe(false)
  if (!replayed.ok) expect(replayed.code).toBe("ASK_REPLAYED")
  expect(checkSignedMessage(message, { ...ctx, seenDeliveries: new Map([["c1", "d1"]]), deliveryId: "d1" })).toEqual({
    ok: true,
  })
})

test("the shared golden vector (signed by Hightea's signer) verifies", async () => {
  const vector = JSON.parse(await Bun.file(new URL("./signed-ask-vector.json", import.meta.url)).text()) as {
    keyId: string
    publicKey: string
    fields: Record<string, unknown>
    signature: string
  }
  const f = vector.fields as {
    workspaceId: string
    roomId: string
    authorMemberId: string
    clientId: string
    body: string
    createdAt: string
  }
  const check = checkSignedMessage(
    {
      id: "golden",
      text: f.body,
      authorMemberId: f.authorMemberId,
      replyTo: null,
      signed: {
        keyId: vector.keyId,
        createdAt: f.createdAt,
        signature: vector.signature,
        clientId: f.clientId,
        attachmentIds: [],
      },
    },
    { workspaceId: f.workspaceId, roomId: f.roomId, keys: [{ keyId: vector.keyId, publicKey: vector.publicKey }] },
  )
  expect(check).toEqual({ ok: true })
})

test("a key bound to another member fails", () => {
  const check = checkSignedMessage({ ...message, authorMemberId: "m_bo" }, ctx)
  expect(check.ok).toBe(false)
})
