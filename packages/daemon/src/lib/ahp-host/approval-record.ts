/**
 * The record a Tribe host keeps of a browser waiting to be trusted, and the only source an owner's approve binds from.
 * It ports the Hightea host's pins and check characters (lane 1 imports no Hightea package, contract.ts): the host lists
 * its own waiting browsers over its own link, where the Gateway answers only for that socket's host; it pins a random in
 * the team folder before it answers a browser; and it computes the characters only from that pin, after the browser's
 * reveal. A deployment that guesses the characters still needs this host's random, which never leaves before its pin.
 *
 * `browser-approvals.json` in the team folder holds the pins: `{ v: 1, pins: [{ publicKey, commit, hostRandom, at }] }`,
 * mode 0600, replaced whole. A pin holds one of three slots for ten minutes and gives no characters after an hour.
 * `owner-approvals.jsonl` remembers every approval acted on, written before the trusted keys change, so one signature
 * acts once.
 */
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const BROWSER_APPROVALS_LIST_METHOD = "x-hh/browserApprovals/list"
export const BROWSER_APPROVALS_ANSWER_METHOD = "x-hh/browserApprovals/answer"
/** Declared so the Gateway relays a six-character filing to this host instead of asking it to update. */
export const BROWSER_APPROVAL_SIX_CAPABILITY = "browser-approval-six@1"
/**
 * Declared so the Gateway files a browser's approval for this host: it answers the commitment, and shows characters only
 * after the reveal opens it (entryCheck).
 */
export const BROWSER_APPROVAL_COMMIT_CAPABILITY = "browser-approval-commit@1"
export const APPROVAL_PINS_FILE = "browser-approvals.json"
export const OWNER_APPROVALS_FILE = "owner-approvals.jsonl"
export const APPROVAL_PINS_LIVE = 3
export const APPROVAL_PIN_SLOT_MS = 10 * 60_000
export const APPROVAL_PIN_CEILING_MS = 60 * 60_000
const COMMIT_TAG = "hightea-approval-commit-v1"
const CHECK_TAG = "hightea-approval-check-v1"
const B64_32 = /^[A-Za-z0-9_-]{43}$/u

/** One waiting browser as this host's own list gives it. */
export interface WaitingEntry {
  readonly filerAccountId?: string
  readonly label?: string
  readonly expiresAt?: string
  readonly id: string
  readonly publicKey: string
  readonly commit?: string
  readonly hostRandom?: string
  readonly nonce?: string
  /** Four characters on a filing made before the six-character pages; it only names the width. */
  readonly check?: string
}

export interface StoredPin {
  readonly publicKey: string
  readonly commit: string
  readonly hostRandom: string
  /** When this host made the random, by its own clock. */
  readonly at: string
}

/** The keyId a browser key is trusted under: base64url SHA-256 of its raw public key. */
export function keyIdOf(publicKey: string): string {
  return createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("base64url")
}

/** A typed check as the characters to compare: trimmed, upper-cased, one `XXX-XXX` hyphen removed. */
export function normalizeCheck(value: string): string {
  return value
    .trim()
    .replace(/^(.{3})-(.{3})$/u, "$1$2")
    .toUpperCase()
}

export function writeAtomic(file: string, value: unknown): void {
  const next = `${file}.next`
  writeFileSync(next, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 })
  renameSync(next, file)
}

/** The pins this host holds. An unreadable file throws, so the caller refuses rather than answers again. */
export function readPins(dir: string): readonly StoredPin[] {
  const file = join(dir, APPROVAL_PINS_FILE)
  if (!existsSync(file)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new Error(`APPROVAL_PINS_UNREADABLE: ${file} isn't JSON`)
  }
  const pins = (parsed as { v?: unknown; pins?: unknown }).pins
  const isPin = (value: unknown) => {
    const pin = (value ?? {}) as Partial<Record<keyof StoredPin, unknown>>
    return (
      [pin.publicKey, pin.commit, pin.hostRandom].every((one) => typeof one === "string" && B64_32.test(one)) &&
      typeof pin.at === "string"
    )
  }
  if ((parsed as { v?: unknown }).v !== 1 || !Array.isArray(pins) || !pins.every(isPin)) {
    throw new Error(`APPROVAL_PINS_UNREADABLE: ${file} is not { v: 1, pins: [...] }`)
  }
  return pins as StoredPin[]
}

function pinSpent(pin: StoredPin, now: number): boolean {
  const at = Date.parse(pin.at)
  return !Number.isFinite(at) || now - at >= APPROVAL_PIN_CEILING_MS
}

/**
 * The pin to answer a filing with: the one held for its commit, or a new random written to the file before it is
 * returned. Past three randoms made in ten minutes it refuses and makes none.
 */
export function pinFor(
  dir: string,
  filing: { readonly publicKey: string; readonly commit: string },
  now: number,
): { readonly pin: StoredPin; readonly made: boolean } | { readonly error: string } {
  const kept = readPins(dir).filter((pin) => !pinSpent(pin, now))
  const held = kept.find((pin) => pin.commit === filing.commit)
  if (held !== undefined) return { pin: held, made: false }
  if (kept.filter((pin) => now - Date.parse(pin.at) < APPROVAL_PIN_SLOT_MS).length >= APPROVAL_PINS_LIVE) {
    return {
      error: "APPROVAL_PINS_FULL: this host answered 3 browser approvals in the last ten minutes",
    }
  }
  const pin: StoredPin = {
    publicKey: filing.publicKey,
    commit: filing.commit,
    hostRandom: randomBytes(32).toString("base64url"),
    at: new Date(now).toISOString(),
  }
  writeAtomic(join(dir, APPROVAL_PINS_FILE), { v: 1, pins: [...kept, pin] })
  return { pin, made: true }
}

/** Drops a filing's pin once it is approved, so it no longer holds a slot. */
export function dropPin(dir: string, commit: string): void {
  const pins = readPins(dir)
  if (pins.some((pin) => pin.commit === commit)) {
    writeAtomic(join(dir, APPROVAL_PINS_FILE), {
      v: 1,
      pins: pins.filter((pin) => pin.commit !== commit),
    })
  }
}

/** The characters for a waiting browser from this host's own pin, or why there are none yet. Never throws. */
export function entryCheck(
  dir: string,
  entry: WaitingEntry,
  now: number,
): { readonly check: string } | { readonly state: "unanswered" | "waiting" } | { readonly error: string } {
  if (!B64_32.test(entry.publicKey))
    return {
      error: "APPROVAL_KEY_INVALID: the waiting browser carries no raw Ed25519 key",
    }
  if (entry.commit === undefined)
    return {
      error: "APPROVAL_NO_COMMIT: the browser asked without a commitment",
    }
  let pin: StoredPin | undefined
  try {
    pin = readPins(dir).find((one) => one.commit === entry.commit)
  } catch (error) {
    return { error: (error as Error).message }
  }
  if (pin === undefined) {
    return entry.hostRandom === undefined
      ? { state: "unanswered" }
      : {
          error: "APPROVAL_PIN_MISSING: this approval was answered, but not by this host's own pin",
        }
  }
  if (pinSpent(pin, now))
    return {
      error: "APPROVAL_PIN_EXPIRED: this host answered that browser over an hour ago",
    }
  if (pin.publicKey !== entry.publicKey) {
    return {
      error: "APPROVAL_COMMIT_CHANGED: the key listed is not the one this host answered",
    }
  }
  if (entry.hostRandom !== undefined && entry.hostRandom !== pin.hostRandom) {
    return {
      error: "APPROVAL_ANSWER_CHANGED: the list shows an answer this host did not give",
    }
  }
  if (entry.nonce === undefined) return { state: "waiting" }
  const opened = createHash("sha256")
    .update(COMMIT_TAG, "utf8")
    .update(Buffer.from(entry.publicKey, "base64url"))
    .update(Buffer.from(entry.nonce, "base64url"))
    .digest("base64url")
  if (!B64_32.test(entry.nonce) || opened !== pin.commit) {
    return {
      error: "APPROVAL_REVEAL_INVALID: the browser's reveal does not open the commitment it filed",
    }
  }
  const digest = createHash("sha256")
    .update(CHECK_TAG, "utf8")
    .update(Buffer.from(entry.publicKey, "base64url"))
    .update(Buffer.from(entry.nonce, "base64url"))
    .update(Buffer.from(pin.hostRandom, "base64url"))
    .digest()
  const width = entry.check !== undefined && entry.check.length === 4 ? 2 : 3
  return { check: digest.subarray(0, width).toString("hex").toUpperCase() }
}

/** A damaged record must never turn a removal back into permission to trust a sign-in. */
function decisions(dir: string) {
  const file = join(dir, OWNER_APPROVALS_FILE)
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const row = JSON.parse(line) as { approvalId?: string; revoke?: string; keyId: string }
      if (typeof row.keyId !== "string" || (typeof row.approvalId !== "string" && typeof row.revoke !== "string")) {
        throw new Error("Unreadable browser approval record")
      }
      return row
    })
}

export function actedOn(dir: string, approvalId: string): boolean {
  return decisions(dir).some((row) => row.approvalId === approvalId)
}

export function removedBefore(dir: string, keyId: string): boolean {
  return decisions(dir).some((row) => row.revoke !== undefined && row.keyId === keyId)
}

export function rememberRemoval(dir: string, keyId: string, revoke: string): boolean {
  if (decisions(dir).some((row) => row.revoke === revoke)) return false
  appendFileSync(join(dir, OWNER_APPROVALS_FILE), JSON.stringify({ keyId, revoke }) + "\n", { mode: 0o600 })
  return true
}

export function rememberActed(
  dir: string,
  row: { approvalId: string; approverKeyId: string; keyId: string; at: string },
) {
  appendFileSync(join(dir, OWNER_APPROVALS_FILE), JSON.stringify(row) + "\n", {
    mode: 0o600,
  })
}

export interface ApprovalRequester {
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
}

/** This host's own waiting browsers, from the Gateway over its link. Throws when the answer isn't a list. */
export async function listWaiting(requester: ApprovalRequester): Promise<readonly WaitingEntry[]> {
  const answer = (await requester.request(BROWSER_APPROVALS_LIST_METHOD, {})) as { pending?: unknown }
  if (!Array.isArray(answer?.pending)) throw new Error("the Gateway's approval list has no pending rows")
  return answer.pending.flatMap((row: unknown) => {
    const one = row as Record<string, unknown>
    if (typeof one.id !== "string" || typeof one.publicKey !== "string") return []
    const text = (key: string) => (typeof one[key] === "string" ? { [key]: one[key] as string } : {})
    return [
      {
        id: one.id,
        publicKey: one.publicKey,
        ...text("filerAccountId"),
        ...text("label"),
        ...text("expiresAt"),
        ...text("commit"),
        ...text("hostRandom"),
        ...text("nonce"),
        ...text("check"),
      } as WaitingEntry,
    ]
  })
}

/**
 * Answers every waiting browser this host has not answered: pins first, then sends. Returns one line per outcome; a
 * refused or failed answer is a line, never a throw, so the next refusal tries again.
 */
export async function answerWaiting(
  dir: string,
  requester: ApprovalRequester,
  now: number,
  revealed?: (entry: WaitingEntry) => Promise<string>,
): Promise<readonly string[]> {
  const lines: string[] = []
  for (const entry of await listWaiting(requester)) {
    if (revealed !== undefined && entry.hostRandom !== undefined && entry.nonce !== undefined && entry.filerAccountId) {
      try {
        lines.push(`approval ${entry.id}: ${await revealed(entry)}`)
      } catch (error) {
        lines.push(`approval ${entry.id}: owner sign-in failed: ${(error as Error).message}`)
      }
      continue
    }
    if (entry.commit === undefined || entry.hostRandom !== undefined) continue
    const state = entryCheck(dir, entry, now)
    if ("error" in state) {
      lines.push(`approval ${entry.id}: ${state.error}`)
      continue
    }
    const pinned = pinFor(dir, { publicKey: entry.publicKey, commit: entry.commit }, now)
    if ("error" in pinned) {
      lines.push(`approval ${entry.id}: ${pinned.error}`)
      continue
    }
    try {
      await requester.request(BROWSER_APPROVALS_ANSWER_METHOD, {
        id: entry.id,
        hostRandom: pinned.pin.hostRandom,
      })
      lines.push(`approval ${entry.id}: answered`)
    } catch (error) {
      lines.push(`approval ${entry.id}: the answer failed: ${(error as Error).message}`)
    }
  }
  return lines
}
