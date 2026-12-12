/**
 * #44572 S3 (@dev/30's interface, 2026-12-11): pair a second Hightea team with this installation, from a `pair` op on a
 * team's link. Mirrored from Hightea's own host, which does this against the same routes:
 *
 * - /hh/hightea/packages/ahpd-ext-hi/src/computer-pairings.ts — #check and #sameScope (scope by computerId and
 *   approvalRef), #prepare (the device request, then the pending record), #finish (the share, the register poll, then
 *   start), #startSaved (a saved pairing restarts without another share), and the refusal codes it raises.
 * - /hh/hightea/packages/ahpd-ext-hi/src/join.ts — redeemHostClaim with a device: POST
 *   /api/computer-approvals/register {requestId, deviceSecret, registration:{credentialSecret, pluginVersion,
 *   ahpdVersion}}; 429 or 503 with HOST_REGISTRATION_UNSETTLED means keep polling; 410 means the approval is spent or
 *   cancelled; the receipt names workspaceId, hostId and state.
 * - /hh/hightea/packages/ahpd-ext-hi/src/computer-approval-http.ts — postComputerApproval: POST
 *   <origin>/api/computer-approvals[/share], redirect "error", a 10 s timeout, JSON.
 * - /hh/hightea/packages/ahpd-ext-hi/src/claim.ts:134-148 — the team bearer is a fresh 32 random bytes, base64url, and
 *   the digest the share signs is sha256 of that token (the same hash the members route takes of `Bearer <secret>`).
 * - /hh/hightea/packages/hi-ahp-ext/src/computer-pairing.ts — ComputerPairingInputSchema, ComputerShareProofSchema and
 *   computerShareProofBytes (the exact signed tuple).
 *
 * The installation key never enters this module: deps.installation carries its id and a sign(bytes) seam. Nothing here
 * writes the key anywhere, and no line this module logs carries the deviceSecret, a bearer or a signature.
 */
import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"

/** Hightea's schemas, mirrored (hi-ahp-ext/src/computer-pairing.ts). */
const APPROVAL_REF = /^csa_[A-Za-z0-9_-]{32}$/u
const COMPUTER_ID = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u
const WORKSPACE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const REQUEST_ID = /^car_[A-Za-z0-9_-]{24}$/u
const DEVICE_SECRET = /^[A-Za-z0-9_-]{43}$/u
const CREDENTIAL_DIGEST = /^sha256:[0-9a-f]{64}$/u
const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{1,64}$/u
const HOST_ID = /^[A-Za-z0-9_.:-]{1,128}$/u
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u

/** The `pair` op's input, exactly ComputerPairingInputSchema's five fields (strict: no sixth). */
export interface ComputerPairingInput {
  readonly approvalRef: string
  readonly accountId: string
  readonly computerId: string
  readonly workspaceId: string
  readonly workspaceSlug: string
}

export type PairingCode =
  | "COMPUTER_PAIRING_SCOPE_MISMATCH"
  | "COMPUTER_PAIRING_OWN_WORKSPACE"
  | "COMPUTER_PAIRING_INPUT_INVALID"
  | "COMPUTER_PAIRING_DEVICE_REQUEST_REFUSED"
  | "COMPUTER_PAIRING_SHARE_REFUSED"
  | "COMPUTER_PAIRING_EXPIRED"
  | "COMPUTER_PAIRING_RECEIPT_MISMATCH"
  | "COMPUTER_PAIRING_DEVICE_PROOF_LOST"
  | "COMPUTER_PAIRING_REGISTRATION_FAILED"
  | "COMPUTER_PAIRING_CLOSED"

export class PairingRefusal extends Error {
  constructor(
    readonly code: PairingCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`)
    this.name = "PairingRefusal"
  }
}

export interface PairingTeam {
  readonly workspaceId: string
  readonly hostId: string
  readonly slug: string
  readonly origin: string
}

export interface PairingDeps {
  /** The origin of the team whose link received the op. */
  readonly origin: string
  /** That link's workspace: a pair for it is refused (it is already here). */
  readonly receivingWorkspaceId: string
  /** Teams already joined: a pair for one of them is refused. */
  readonly joinedWorkspaceIds: () => ReadonlySet<string>
  /** Ed25519 over the exact tuple; the key itself never reaches this module. */
  readonly installation: { readonly keyId: string; sign(bytes: Uint8Array): Uint8Array }
  /** …/ahp-host/teams */
  readonly teamsDir: string
  /** The name join and initialize send as the machine label (tribeHostName()). */
  readonly hostName: string
  readonly pluginVersion: string
  readonly ahpdVersion: string
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly log: { info(line: string): void; warn(line: string): void; error(line: string): void }
  /** S1: start that team's link (startTeam). */
  readonly onRegistered: (team: PairingTeam) => void
}

/** What a pending pair keeps 0600 in teams/<workspaceId>/pairing.json until the team registers. */
interface PendingPairing {
  readonly v: 1
  /** The Hightea origin the pair runs against: restore() resumes only its own origin's (S1 review, #44572). */
  readonly origin: string
  readonly approvalRef: string
  readonly accountId: string
  readonly computerId: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly requestId: string
  readonly deviceSecret: string
  readonly expiresAt: string
  /** The team bearer the share signs and the registration presents; promoted to host-secret on registered. */
  readonly credential: string
}

const PAIRING_POLL_MS = 5_000
const HTTP_TIMEOUT_MS = 10_000

/** The tuple computerShareProofBytes signs (hi-ahp-ext/src/computer-pairing.ts:47-56). */
export function computerShareProofBytes(
  fields: Pick<ComputerPairingInput, "accountId" | "computerId" | "workspaceId" | "approvalRef"> & {
    readonly requestId: string
    readonly credentialDigest: string
  },
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      "hightea/computer-share/v1",
      fields.accountId,
      fields.computerId,
      fields.workspaceId,
      fields.approvalRef,
      fields.requestId,
      fields.credentialDigest,
    ]),
  )
}

/** The digest the share signs: sha256 of the bearer token, as the members route hashes `Bearer <secret>`. */
export function credentialDigest(credential: string): string {
  return `sha256:${createHash("sha256").update(credential).digest("hex")}`
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export function parsePairingInput(raw: unknown): ComputerPairingInput {
  if (!isRecord(raw)) throw new PairingRefusal("COMPUTER_PAIRING_INPUT_INVALID", "the pair input is not an object")
  const keys = Object.keys(raw).sort()
  if (keys.join(",") !== "accountId,approvalRef,computerId,workspaceId,workspaceSlug") {
    throw new PairingRefusal(
      "COMPUTER_PAIRING_INPUT_INVALID",
      `the pair input must be exactly {approvalRef, accountId, computerId, workspaceId, workspaceSlug}, got ${keys.join(", ")}`,
    )
  }
  const { approvalRef, accountId, computerId, workspaceId, workspaceSlug } = raw
  if (typeof approvalRef !== "string" || !APPROVAL_REF.test(approvalRef)) {
    throw new PairingRefusal("COMPUTER_PAIRING_INPUT_INVALID", "approvalRef is not csa_ and 32 base64url characters")
  }
  if (typeof accountId !== "string" || accountId.length < 1 || accountId.length > 128) {
    throw new PairingRefusal("COMPUTER_PAIRING_INPUT_INVALID", "accountId is not 1 to 128 characters")
  }
  if (typeof computerId !== "string" || !COMPUTER_ID.test(computerId)) {
    throw new PairingRefusal("COMPUTER_PAIRING_INPUT_INVALID", "computerId is not the base64url of 32 bytes")
  }
  if (typeof workspaceId !== "string" || workspaceId.length < 1 || workspaceId.length > 128) {
    throw new PairingRefusal("COMPUTER_PAIRING_INPUT_INVALID", "workspaceId is not 1 to 128 characters")
  }
  if (typeof workspaceSlug !== "string" || workspaceSlug.length > 40 || !WORKSPACE_SLUG.test(workspaceSlug)) {
    throw new PairingRefusal(
      "COMPUTER_PAIRING_INPUT_INVALID",
      "workspaceSlug is not a lowercase slug of at most 40 characters",
    )
  }
  return { approvalRef, accountId, computerId, workspaceId, workspaceSlug }
}

/** The device-request answer (DeviceStarted: the device schema plus expiresAt). */
interface DeviceStarted {
  readonly requestId: string
  readonly deviceSecret: string
  readonly expiresAt: number
}

function parseDeviceStarted(value: unknown): DeviceStarted {
  if (!isRecord(value)) {
    throw new PairingRefusal("COMPUTER_PAIRING_DEVICE_REQUEST_REFUSED", "the device request answered no object")
  }
  const { requestId, deviceSecret, expiresAt } = value
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
    throw new PairingRefusal("COMPUTER_PAIRING_DEVICE_REQUEST_REFUSED", "the device request answered no car_ requestId")
  }
  if (typeof deviceSecret !== "string" || !DEVICE_SECRET.test(deviceSecret)) {
    throw new PairingRefusal(
      "COMPUTER_PAIRING_DEVICE_REQUEST_REFUSED",
      "the device request answered no 43-character deviceSecret",
    )
  }
  const deadline = typeof expiresAt === "string" && ISO_INSTANT.test(expiresAt) ? Date.parse(expiresAt) : Number.NaN
  if (!Number.isFinite(deadline)) {
    throw new PairingRefusal("COMPUTER_PAIRING_DEVICE_REQUEST_REFUSED", "the device request answered no ISO expiresAt")
  }
  return { requestId, deviceSecret, expiresAt: deadline }
}

const sameScope = (a: ComputerPairingInput, b: ComputerPairingInput): boolean =>
  a.approvalRef === b.approvalRef &&
  a.accountId === b.accountId &&
  a.computerId === b.computerId &&
  a.workspaceId === b.workspaceId &&
  a.workspaceSlug === b.workspaceSlug

function parsePending(value: unknown): PendingPairing | undefined {
  if (!isRecord(value) || value.v !== 1) return undefined
  const text = (key: string): string | undefined =>
    typeof value[key] === "string" ? (value[key] as string) : undefined
  const approvalRef = text("approvalRef")
  const accountId = text("accountId")
  const computerId = text("computerId")
  const workspaceId = text("workspaceId")
  const workspaceSlug = text("workspaceSlug")
  const requestId = text("requestId")
  const deviceSecret = text("deviceSecret")
  const expiresAt = text("expiresAt")
  const credential = text("credential")
  const origin = text("origin")
  if (
    origin === undefined ||
    approvalRef === undefined ||
    accountId === undefined ||
    computerId === undefined ||
    workspaceId === undefined ||
    workspaceSlug === undefined ||
    requestId === undefined ||
    deviceSecret === undefined ||
    expiresAt === undefined ||
    credential === undefined
  ) {
    return undefined
  }
  if (
    !APPROVAL_REF.test(approvalRef) ||
    computerId === "" ||
    workspaceId === "" ||
    !REQUEST_ID.test(requestId) ||
    !DEVICE_SECRET.test(deviceSecret) ||
    !ISO_INSTANT.test(expiresAt) ||
    credential === ""
  ) {
    return undefined
  }
  return {
    v: 1,
    origin,
    approvalRef,
    accountId,
    computerId,
    workspaceId,
    workspaceSlug,
    requestId,
    deviceSecret,
    expiresAt,
    credential,
  }
}

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

/** The wire helpers' temp-copy write (ahp-host-secret.ts writePrivate), kept local because this module owns pairing.json. */
function writePrivate(path: string, text: string, createOnly: boolean): void {
  const temp = `${path}.${String(process.pid)}.tmp`
  const fd = openSync(temp, "w", 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  chmodSync(temp, 0o600)
  if (!createOnly) {
    renameSync(temp, path)
    return
  }
  try {
    linkSync(temp, path)
  } finally {
    unlinkSync(temp)
  }
}

const pairingPath = (teamDir: string): string => join(teamDir, "pairing.json")
const secretPath = (teamDir: string): string => join(teamDir, "host-secret")
const joinPath = (teamDir: string): string => join(teamDir, "host-join.json")

// Origins have separate Pairings instances but share the same team directory. Reserve its
// pending file until the device request has either been saved or failed.
const preparing = new Map<string, { scope: ComputerPairingInput & { origin: string }; ready: Promise<"accepted"> }>()

/**
 * The pairing custody: one pending pair per team, resumed from disk on a restart, finished in the background until the
 * team registers. accept() answers once the device request is made and pairing.json is written, as Hightea's accept does.
 */
export class Pairings {
  readonly #deps: PairingDeps
  readonly #abort = new AbortController()
  readonly #running = new Map<string, Promise<void>>()
  #closed = false

  constructor(deps: PairingDeps) {
    this.#deps = deps
  }

  async accept(raw: unknown): Promise<"accepted"> {
    if (this.#closed) throw new PairingRefusal("COMPUTER_PAIRING_CLOSED", "this host is closing")
    const input = parsePairingInput(raw)
    this.#check(input)
    if (
      input.workspaceId === this.#deps.receivingWorkspaceId ||
      this.#deps.joinedWorkspaceIds().has(input.workspaceId)
    ) {
      throw new PairingRefusal(
        "COMPUTER_PAIRING_OWN_WORKSPACE",
        `team ${input.workspaceId} is already served by this host; a pair is for another team`,
      )
    }
    const path = pairingPath(this.#teamDir(input.workspaceId))
    const active = preparing.get(path)
    const saved = active === undefined ? this.#readPending(input.workspaceId) : undefined
    const scope = active?.scope ?? saved
    if (scope !== undefined && (!sameScope(scope, input) || scope.origin !== this.#deps.origin)) {
      throw new PairingRefusal(
        "COMPUTER_PAIRING_SCOPE_MISMATCH",
        `another pair for team ${input.workspaceId} is pending (${scope.approvalRef}); a second pair must not change its scope`,
      )
    }
    if (active !== undefined) return active.ready
    if (saved !== undefined) {
      this.#resume(saved)
      return "accepted"
    }
    if (existsSync(joinPath(this.#teamDir(input.workspaceId)))) return "accepted"
    const ready = this.#prepare(input).finally(() => {
      preparing.delete(path)
    })
    preparing.set(path, { scope: { ...input, origin: this.#deps.origin }, ready })
    return ready
  }

  async #prepare(input: ComputerPairingInput): Promise<"accepted"> {
    const device = await this.#requestDevice()
    if (this.#closed) throw new PairingRefusal("COMPUTER_PAIRING_CLOSED", "this host is closing")
    if (device.expiresAt <= this.#now()) {
      throw new PairingRefusal("COMPUTER_PAIRING_EXPIRED", "the device request expired before the pair could use it")
    }
    const pending: PendingPairing = {
      v: 1,
      origin: this.#deps.origin,
      approvalRef: input.approvalRef,
      accountId: input.accountId,
      computerId: input.computerId,
      workspaceId: input.workspaceId,
      workspaceSlug: input.workspaceSlug,
      requestId: device.requestId,
      deviceSecret: device.deviceSecret,
      expiresAt: new Date(device.expiresAt).toISOString(),
      credential: randomBytes(32).toString("base64url"),
    }
    const teamDir = this.#teamDir(input.workspaceId)
    privateDir(teamDir)
    writePrivate(pairingPath(teamDir), `${JSON.stringify(pending, null, 2)}\n`, false)
    this.#resume(pending)
    return "accepted"
  }

  /**
   * On plugin start: finish or drop every teams/<workspaceId>/pairing.json that is not a registered team yet. The
   * resumed pairs run in the background; this returns once each is started or dropped.
   */
  restore(): void {
    let names: string[]
    try {
      names = readdirSync(this.#deps.teamsDir)
    } catch (error) {
      if ((error as { readonly code?: unknown }).code === "ENOENT") return
      throw error
    }
    for (const name of names) {
      const teamDir = join(this.#deps.teamsDir, name)
      if (!existsSync(pairingPath(teamDir))) continue
      if (existsSync(joinPath(teamDir))) {
        this.#remove(pairingPath(teamDir))
        continue
      }
      const pending = this.#readPending(name)
      // Another origin's pair (a host serving staging and production): that origin's Pairings resumes it.
      if (pending !== undefined && pending.origin !== this.#deps.origin) continue
      if (pending === undefined) {
        this.#deps.log.error(
          `ahp-host: COMPUTER_PAIRING_DEVICE_PROOF_LOST: ${pairingPath(teamDir)} is not a usable pending pair; pair the team again`,
        )
        continue
      }
      if (Date.parse(pending.expiresAt) <= this.#now()) {
        this.#remove(pairingPath(teamDir))
        this.#deps.log.error(
          `ahp-host: COMPUTER_PAIRING_EXPIRED: team ${pending.workspaceId}'s device approval expired before it registered; pair the team again`,
        )
        continue
      }
      this.#resume(pending)
    }
  }

  close(): void {
    this.#closed = true
    this.#abort.abort()
    this.#running.clear()
  }

  #teamDir(workspaceId: string): string {
    return join(this.#deps.teamsDir, workspaceId)
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now()
  }

  #check(input: ComputerPairingInput): void {
    if (input.computerId !== this.#deps.installation.keyId) {
      throw new PairingRefusal(
        "COMPUTER_PAIRING_SCOPE_MISMATCH",
        "the pair names a computer that is not this installation; only this installation's key can answer for it",
      )
    }
  }

  #readPending(workspaceId: string): PendingPairing | undefined {
    const path = pairingPath(this.#teamDir(workspaceId))
    try {
      return parsePending(JSON.parse(readFileSync(path, "utf8")))
    } catch {
      return undefined // silent-fallback-allow: restore() names an unusable pairing.json COMPUTER_PAIRING_DEVICE_PROOF_LOST, and accept() replaces it with a fresh pair
    }
  }

  #resume(pending: PendingPairing): void {
    if (this.#closed || this.#running.has(pending.workspaceId)) return
    const running = this.#finish(pending)
      .catch((error: unknown) => {
        if (this.#closed) return
        const code = error instanceof PairingRefusal ? error.code : "COMPUTER_PAIRING_REGISTRATION_FAILED"
        this.#deps.log.error(
          `ahp-host: ${error instanceof PairingRefusal ? error.message : `${code}: ${error instanceof Error ? error.message : String(error)}`}`,
        )
      })
      .finally(() => {
        this.#running.delete(pending.workspaceId)
      })
    this.#running.set(pending.workspaceId, running)
  }

  async #finish(pending: PendingPairing): Promise<void> {
    const digest = credentialDigest(pending.credential)
    const tuple = {
      accountId: pending.accountId,
      computerId: pending.computerId,
      workspaceId: pending.workspaceId,
      approvalRef: pending.approvalRef,
      requestId: pending.requestId,
      credentialDigest: digest,
    }
    if (!CREDENTIAL_DIGEST.test(digest)) {
      throw new PairingRefusal("COMPUTER_PAIRING_INPUT_INVALID", "the credential digest is malformed")
    }
    const signature = Buffer.from(this.#deps.installation.sign(computerShareProofBytes(tuple))).toString("base64url")
    const shared = await this.#post("/share", {
      accountId: tuple.accountId,
      computerId: tuple.computerId,
      workspaceId: tuple.workspaceId,
      approvalRef: tuple.approvalRef,
      requestId: tuple.requestId,
      credentialDigest: digest,
      deviceSecret: pending.deviceSecret,
      signature,
    })
    if (!shared.ok) {
      throw new PairingRefusal("COMPUTER_PAIRING_SHARE_REFUSED", `the share answered HTTP ${String(shared.status)}`)
    }
    for (;;) {
      if (this.#closed) return
      if (this.#now() >= Date.parse(pending.expiresAt)) {
        this.#remove(pairingPath(this.#teamDir(pending.workspaceId)))
        throw new PairingRefusal(
          "COMPUTER_PAIRING_EXPIRED",
          `team ${pending.workspaceId}'s device approval expired before it registered; pair the team again`,
        )
      }
      const receipt = await this.#register(pending)
      if (receipt !== undefined) {
        if (receipt.workspaceId !== pending.workspaceId) {
          throw new PairingRefusal(
            "COMPUTER_PAIRING_RECEIPT_MISMATCH",
            `the registration answered workspace ${receipt.workspaceId}, not ${pending.workspaceId}`,
          )
        }
        if (receipt.workspaceSlug !== undefined && receipt.workspaceSlug !== pending.workspaceSlug) {
          throw new PairingRefusal(
            "COMPUTER_PAIRING_RECEIPT_MISMATCH",
            `the registration answered team ${receipt.workspaceSlug}, not ${pending.workspaceSlug}`,
          )
        }
        if (receipt.state === "registered") {
          this.#complete(pending, receipt)
          return
        }
      }
      await this.#sleep(PAIRING_POLL_MS)
    }
  }

  /** POST /api/computer-approvals/register; undefined means "not settled yet, poll again". */
  async #register(pending: PendingPairing): Promise<RegisteredReceipt | undefined> {
    const response = await this.#post("/register", {
      requestId: pending.requestId,
      deviceSecret: pending.deviceSecret,
      registration: {
        credentialSecret: `Bearer ${pending.credential}`,
        pluginVersion: this.#deps.pluginVersion,
        ahpdVersion: this.#deps.ahpdVersion,
        // A host always has a name: the one the device request showed, as Hightea's own host passes its name to the
        // redemption (ahpd-ext-hi computer-pairings.ts; HostJoinRedemptionSchema name).
        name: this.#hostLabel(),
      },
    }).catch((error: unknown) => {
      // Hightea's own host (join.ts redeemHostClaim) reads an unreachable register as unsettled and polls on.
      if (error instanceof PairingRefusal && error.code === "COMPUTER_PAIRING_REGISTRATION_FAILED") return undefined
      throw error
    })
    if (response === undefined) return undefined
    if (response.status === 410) {
      this.#remove(pairingPath(this.#teamDir(pending.workspaceId)))
      throw new PairingRefusal(
        "COMPUTER_PAIRING_EXPIRED",
        "the approval was cancelled or is spent; pair the team again",
      )
    }
    if (response.status === 429) return undefined
    if (response.status === 503) {
      const body: unknown = await response.json().catch(() => undefined)
      const code = isRecord(body) && isRecord(body.error) ? body.error.code : undefined
      if (code === "HOST_REGISTRATION_UNSETTLED") return undefined
      throw new PairingRefusal("COMPUTER_PAIRING_REGISTRATION_FAILED", "the registration is unavailable (HTTP 503)")
    }
    if (!response.ok) {
      throw new PairingRefusal(
        "COMPUTER_PAIRING_REGISTRATION_FAILED",
        `the registration answered HTTP ${String(response.status)}`,
      )
    }
    const body: unknown = await response.json().catch(() => undefined)
    if (!isRecord(body)) {
      throw new PairingRefusal("COMPUTER_PAIRING_REGISTRATION_FAILED", "the registration answered no receipt")
    }
    const { workspaceId, hostId, state, workspaceSlug, agentMemberId } = body
    if (
      typeof workspaceId !== "string" ||
      !WORKSPACE_ID.test(workspaceId) ||
      typeof hostId !== "string" ||
      !HOST_ID.test(hostId) ||
      (state !== "pending" && state !== "registered") ||
      (workspaceSlug !== undefined && typeof workspaceSlug !== "string") ||
      (agentMemberId !== undefined && (typeof agentMemberId !== "string" || !HOST_ID.test(agentMemberId)))
    ) {
      throw new PairingRefusal(
        "COMPUTER_PAIRING_REGISTRATION_FAILED",
        "the registration receipt is not {workspaceId, hostId, state, workspaceSlug?, agentMemberId?}",
      )
    }
    return {
      workspaceId,
      hostId,
      state,
      ...(workspaceSlug === undefined ? {} : { workspaceSlug }),
      ...(agentMemberId === undefined ? {} : { agentMemberId }),
    }
  }

  /** Registered: the team's secret, then its join record, then pairing.json (with the deviceSecret) goes. */
  #complete(pending: PendingPairing, receipt: RegisteredReceipt): void {
    const teamDir = this.#teamDir(pending.workspaceId)
    privateDir(teamDir)
    const secret = secretPath(teamDir)
    if (existsSync(secret)) {
      const held = readFileSync(secret, "utf8")
      if (held !== pending.credential) {
        throw new PairingRefusal(
          "COMPUTER_PAIRING_RECEIPT_MISMATCH",
          `team ${pending.workspaceId} already holds a different host secret; it registered a credential this pair did not mint`,
        )
      }
    } else {
      writePrivate(secret, pending.credential, true)
    }
    const record = {
      origin: this.#deps.origin,
      workspaceId: pending.workspaceId,
      hostId: receipt.hostId,
      state: "registered" as const,
      slug: pending.workspaceSlug,
      home: false,
      ...(receipt.agentMemberId === undefined ? {} : { agentMemberId: receipt.agentMemberId }),
    }
    writePrivate(joinPath(teamDir), `${JSON.stringify(record, null, 2)}\n`, false)
    this.#remove(pairingPath(teamDir))
    if (!this.#closed) {
      this.#deps.onRegistered({
        workspaceId: pending.workspaceId,
        hostId: receipt.hostId,
        slug: pending.workspaceSlug,
        origin: this.#deps.origin,
      })
    }
  }

  #remove(path: string): void {
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as { readonly code?: unknown }).code !== "ENOENT") throw error
    }
  }

  /** The host's name, as Hightea's own host cleans it: no control characters, trimmed, at most 64 characters. */
  #hostLabel(): string {
    return (
      this.#deps.hostName
        .replace(/\p{Cc}/gu, "")
        .trim()
        .slice(0, 64) || "This host"
    )
  }

  async #requestDevice(): Promise<DeviceStarted> {
    const response = await this.#post("", { machineLabel: this.#hostLabel(), detectedAgents: [] })
    if (!response.ok) {
      throw new PairingRefusal(
        "COMPUTER_PAIRING_DEVICE_REQUEST_REFUSED",
        `the device request answered HTTP ${String(response.status)}`,
      )
    }
    const body: unknown = await response.json().catch(() => undefined)
    return parseDeviceStarted(body)
  }

  async #post(step: "" | "/share" | "/register", body: object): Promise<Response> {
    const send = this.#deps.fetch ?? fetch
    try {
      return await send(`${this.#deps.origin}/api/computer-approvals${step}`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    } catch {
      throw new PairingRefusal(
        step === ""
          ? "COMPUTER_PAIRING_DEVICE_REQUEST_REFUSED"
          : step === "/share"
            ? "COMPUTER_PAIRING_SHARE_REFUSED"
            : "COMPUTER_PAIRING_REGISTRATION_FAILED",
        `could not reach ${this.#deps.origin}; the pair is unfinished`,
      )
    }
  }

  #sleep(ms: number): Promise<void> {
    if (this.#deps.sleep !== undefined) return this.#deps.sleep(ms, this.#abort.signal)
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms)
      this.#abort.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer)
          reject(new Error("aborted"))
        },
        { once: true },
      )
    }).catch(() => {})
  }
}

interface RegisteredReceipt {
  readonly workspaceId: string
  readonly hostId: string
  readonly state: "pending" | "registered"
  readonly workspaceSlug?: string
  readonly agentMemberId?: string
}
