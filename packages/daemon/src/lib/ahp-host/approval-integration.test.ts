/**
 * @failure a browser approval that never joins this host's wake verification, or a revoke the next wake does not see.
 * @level l1
 * @consumer #45361 first disposable fixture: approval -> trusted list -> signed wake -> revoke -> refused wake.
 * @testonly a disposable team folder, test-only Ed25519 keys, and a seeded owner key; no live grant.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { expect, test } from "vitest"
import {
  answerBrowsers,
  registrationOwner,
  applyOwnerApprove,
  applyOwnerRevoke,
  ownerApproveBytes,
  ownerRevokeBytes,
  registerApprovalRows,
} from "./approval.ts"
import {
  answerWaiting,
  entryCheck,
  listWaiting,
  OWNER_APPROVALS_FILE,
  pinFor,
  readPins,
  removedBefore,
  type WaitingEntry,
} from "./approval-record.ts"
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
  return { dir, cleanup: () => safeRemoveSync(dir, { within: tempRoot, allowMissing: true }) }
}

const fingerprint = (raw: string) => createHash("sha256").update(Buffer.from(raw, "base64url")).digest("base64url")

function approveFields(over: Record<string, string> = {}) {
  return {
    workspaceId: "ws_1",
    hostId: "host_1",
    approvalId: "ap_1",
    keyFingerprint: fingerprint(browser.raw),
    publicKey: browser.raw,
    memberId: "m_ana",
    check: "K7Q2",
    approverAccountId: "acct_owner",
    issuedAt: "2026-12-14T00:00:00.000Z",
    ...over,
  }
}

function trustOwner(dir: string, second = false) {
  const owners = [
    ...(second
      ? [
          {
            keyId: fingerprint(browser.raw),
            publicKey: browser.raw,
            owner: true,
            signedInAt: new Date(NOW).toISOString(),
          },
        ]
      : []),
    { keyId: fingerprint(owner.raw), publicKey: owner.raw, owner: true },
  ]
  writeFileSync(join(dir, TRUSTED_KEYS_FILE), JSON.stringify(owners) + "\n")
}

function approve(dir: string, over: Partial<Parameters<typeof applyOwnerApprove>[1]> = {}) {
  const fields = { ...approveFields(), ...over }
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

/** A browser that filed, was answered by this host's own pin, and revealed: what the host lists, and its characters. */
function waitingEntry(dir: string, id = "ap_1", key = browser.raw): { entry: WaitingEntry; check: string } {
  const nonce = randomBytes(32).toString("base64url")
  const commit = createHash("sha256")
    .update("hightea-approval-commit-v1", "utf8")
    .update(Buffer.from(key, "base64url"))
    .update(Buffer.from(nonce, "base64url"))
    .digest("base64url")
  const pinned = pinFor(dir, { publicKey: key, commit }, NOW)
  if ("error" in pinned) throw new Error(pinned.error)
  const entry = { id, publicKey: key, commit, hostRandom: pinned.pin.hostRandom, nonce }
  const derived = entryCheck(dir, entry, NOW)
  if (!("check" in derived)) throw new Error("no characters")
  return { entry, check: derived.check }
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

test("the host retains the filing account only when the gateway supplies it", async () => {
  const key = { id: "ap_1", publicKey: browser.raw }
  const pending = [
    { ...key, filerAccountId: "acct_owner" },
    { ...key, id: "ap_2" },
  ]
  expect(await listWaiting({ request: async () => ({ pending }) })).toEqual(pending)
})

test("a second owner can revoke a signed-in browser but a signed-in browser cannot revoke a manual owner", async () => {
  const { dir, cleanup } = fixture()
  try {
    trustOwner(dir, true)
    const tables = createHostTables()
    const registration = { workspaceId: "ws_1", hostId: "host_1" }
    registerApprovalRows(tables, { dir, ...registration, now: () => NOW })
    const ctx = { notify: () => {}, linkUp: () => true, meta: undefined }
    const revoke = (signer: typeof owner, target: typeof owner) => {
      const fields = {
        ...registration,
        keyId: fingerprint(target.raw),
        approverAccountId: "acct_owner",
        issuedAt: new Date(NOW).toISOString(),
      }
      const signature = sign(null, ownerRevokeBytes(fields), signer.privateKey).toString("base64url")
      return tables.handler("x-hh/browserApprovals/ownerRevoke")!(
        { fields, signature: { keyId: fingerprint(signer.raw), signature } },
        ctx,
      )
    }
    expect(loadTrustedKeys(dir)[0]?.signedInAt).toBe(new Date(NOW).toISOString())
    expect(await revoke(browser, owner)).toMatchObject({ kind: "refused", code: "OWNER_REVOKE_OWNER_KEY" })
    expect(await revoke(browser, browser)).toMatchObject({ kind: "refused", code: "OWNER_REVOKE_OWNER_KEY" })
    expect(await revoke(owner, browser)).toMatchObject({ kind: "revoked" })
    expect(wake(dir).ok).toBe(false)
    expect(approve(dir).ok).toBe(true)
    expect(await revoke(owner, browser)).toMatchObject({ kind: "refused", code: "OWNER_REVOKE_REPLAYED" })
    expect(wake(dir).ok).toBe(true)
    expect(removedBefore(dir, fingerprint(browser.raw))).toBe(true)
    expect(removedBefore(dir, fingerprint(owner.raw))).toBe(false)
    writeFileSync(join(dir, OWNER_APPROVALS_FILE), "{}\n")
    expect(() => removedBefore(dir, fingerprint(browser.raw))).toThrow("Unreadable browser approval record")
  } finally {
    cleanup()
  }
})

test("45361: dispatch through the host tables joins approval, trusted list and signed revoke on one registration", async () => {
  const { dir, cleanup } = fixture()
  try {
    trustOwner(dir)
    const waiting = waitingEntry(dir)
    const tables = createHostTables()
    registerApprovalRows(tables, {
      dir,
      workspaceId: "ws_1",
      hostId: "host_1",
      waiting: async () => [waiting.entry],
      now: () => NOW,
    })
    const ctx = { notify: () => {}, linkUp: () => true, meta: undefined }
    const fields = approveFields({ check: waiting.check })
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
    const fields = approveFields()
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

async function approveThrough(
  dir: string,
  waiting: () => Promise<readonly WaitingEntry[]>,
  over: Record<string, string>,
) {
  const tables = createHostTables()
  registerApprovalRows(tables, { dir, workspaceId: "ws_1", hostId: "host_1", waiting, now: () => NOW })
  const fields = approveFields(over)
  const signature = sign(null, ownerApproveBytes(fields), owner.privateKey).toString("base64url")
  const ctx = { notify: () => {}, linkUp: () => true, meta: undefined }
  const handler = tables.handler("x-hh/browserApprovals/ownerApprove")!
  return (await handler({ fields, signature: { keyId: fingerprint(owner.raw), signature } }, ctx)) as { kind: string }
}

test.each([
  ["an entry this host doesn't list", "unlisted", "OWNER_APPROVE_NOT_WAITING"],
  ["an entry when the list fails", "list-fails", "OWNER_APPROVE_NOT_WAITING"],
  ["a key other than the listed one", "other-key", "OWNER_APPROVE_NOT_WAITING"],
  ["characters this host doesn't make", "wrong-check", "OWNER_APPROVE_CHECK_MISMATCH"],
  ["a browser that hasn't revealed", "unrevealed", "OWNER_APPROVE_NOT_WAITING"],
  ["an approval already acted on", "twice", "OWNER_APPROVE_REPLAYED"],
] as const)("an approve naming %s is refused and changes no trust", async (_, change, code) => {
  const { dir, cleanup } = fixture()
  try {
    trustOwner(dir)
    const { entry, check } = waitingEntry(dir, "ap_1", change === "other-key" ? keyPair().raw : browser.raw)
    const { nonce: _nonce, ...unrevealed } = entry
    const entries = change === "unlisted" ? [] : [change === "unrevealed" ? unrevealed : entry]
    const waiting = change === "list-fails" ? () => Promise.reject(new Error("down")) : async () => entries
    const over = { check: change === "wrong-check" ? "000000" : check }
    if (change === "twice") expect(await approveThrough(dir, waiting, over)).toMatchObject({ kind: "approved" })
    const before = loadTrustedKeys(dir)
    expect(await approveThrough(dir, waiting, over)).toMatchObject({ kind: "refused", code })
    expect(loadTrustedKeys(dir)).toEqual(before)
  } finally {
    cleanup()
  }
})

test("the trusted key is the listed one, never the approve's own fields", async () => {
  const { dir, cleanup } = fixture()
  try {
    trustOwner(dir)
    const { entry, check } = waitingEntry(dir)
    const forged = { check, publicKey: keyPair().raw, memberId: "m_mallory" }
    expect(await approveThrough(dir, async () => [entry], forged)).toMatchObject({ kind: "approved" })
    const added = loadTrustedKeys(dir).filter((key) => key.owner !== true)
    expect(added.map((key) => [key.publicKey, key.memberId])).toEqual([[browser.raw, undefined]])
  } finally {
    cleanup()
  }
})

test("the host state must name the linked registration and its own account", async () => {
  const reg = { origin: "https://team.invalid", workspaceId: "ws_1", hostId: "host_1" }
  const view = { hostId: "host_1", link: "ready", ownerAccountId: "acct_owner", ownerMemberId: "mem_owner" }
  expect(
    await registrationOwner(reg, "fixture", async (url, init) => {
      expect(url).toBe("https://team.invalid/gateway/ws_1/host/state")
      expect(init).toMatchObject({
        redirect: "manual",
        headers: { Authorization: "Bearer fixture", "Hightea-Host": "host_1" },
      })
      return Response.json(view)
    }),
  ).toEqual({ accountId: "acct_owner", memberId: "mem_owner" })
  const inactive = async () => Response.json({ ...view, ownerMemberId: undefined })
  expect(await registrationOwner(reg, "fixture", inactive)).toEqual({ accountId: "acct_owner" })
  for (const change of [{ hostId: "other" }, { link: "none" }, { ownerAccountId: "" }]) {
    await expect(registrationOwner(reg, "fixture", async () => Response.json({ ...view, ...change }))).rejects.toThrow()
  }
})

test("owner sign-in trusts two revealed browsers from an empty folder and never restores a removed key", async () => {
  const { dir, cleanup } = fixture()
  try {
    const file = (id: string, key: string) => ({
      ...waitingEntry(dir, id, key).entry,
      label: id,
      filerAccountId: "acct_owner",
      expiresAt: new Date(NOW + 60000).toISOString(),
    })
    const pending = [file("first", browser.raw), file("second", owner.raw)]
    const spent: unknown[] = []
    const link = {
      request: async (method: string, params: unknown) => {
        if (method === "x-hh/browserApprovals/list") return { pending }
        spent.push({ method, params })
        return {}
      },
    }
    const run = () =>
      answerBrowsers(
        dir,
        link,
        async () => "acct_owner",
        () => NOW,
      )
    await run()
    expect(loadTrustedKeys(dir).map((k) => [k.name, k.owner, k.signedInAt])).toEqual(
      ["first", "second"].map((name) => [name, true, new Date(NOW).toISOString()]),
    )
    expect(spent).toEqual(
      pending.map((p) => ({
        method: "x-hh/browserApprovals/approve",
        params: { id: p.id, keyFingerprint: fingerprint(p.publicKey) },
      })),
    )
    expect(readPins(dir)).toEqual([])
    expect(wake(dir).ok).toBe(true)
    expect(applyOwnerRevoke(dir, { workspaceId: "ws_1", keyId: fingerprint(browser.raw) }).ok).toBe(true)
    pending.splice(0, 2, file("again", browser.raw))
    await run()
    expect(wake(dir).ok).toBe(false)
    expect(spent).toHaveLength(2)
  } finally {
    cleanup()
  }
})

test("other, unknown, invalid and expired filings leave the pin and explicit approval intact", async () => {
  const { dir, cleanup } = fixture()
  try {
    trustOwner(dir)
    const { entry, check } = waitingEntry(dir)
    const valid = { ...entry, filerAccountId: "acct_owner", expiresAt: new Date(NOW + 1000).toISOString() }
    for (const change of [
      { filerAccountId: undefined },
      { filerAccountId: "other" },
      { nonce: "wrong" },
      { hostRandom: "wrong" },
      { expiresAt: new Date(NOW).toISOString() },
    ]) {
      const link = { request: async () => ({ pending: [{ ...valid, ...change }] }) }
      await answerBrowsers(
        dir,
        link,
        async () => "acct_owner",
        () => NOW,
      )
      expect(wake(dir).ok).toBe(false)
    }
    expect(await approveThrough(dir, async () => [entry], { check })).toMatchObject({ kind: "approved" })
  } finally {
    cleanup()
  }
})

test("a refused wake answers a new waiting browser once, with the random pinned before it is sent", async () => {
  const { dir, cleanup } = fixture()
  try {
    const sent: Array<{ params: unknown; pinned: boolean }> = []
    const filed = { id: "ap_2", publicKey: browser.raw, commit: randomBytes(32).toString("base64url") }
    const requester = {
      request: async (method: string, params: unknown) => {
        if (method === "x-hh/browserApprovals/list") return { pending: [filed, waitingEntry(dir).entry] }
        sent.push({ params, pinned: readPins(dir).some((pin) => pin.commit === filed.commit) })
        return {}
      },
    }
    expect(await answerWaiting(dir, requester, NOW)).toEqual(["approval ap_2: answered"])
    const pin = readPins(dir).find((one) => one.commit === filed.commit)
    expect(sent).toEqual([{ params: { id: "ap_2", hostRandom: pin?.hostRandom }, pinned: true }])
  } finally {
    cleanup()
  }
})
