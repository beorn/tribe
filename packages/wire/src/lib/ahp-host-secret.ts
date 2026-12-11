/**
 * #44360: the AHP host's two files, at a fixed path in Tribe's own state folder (`$XDG_DATA_HOME/tribe/ahp-host`,
 * else `~/.local/share/tribe/ahp-host`, the folder the GitHub plugin's cursor uses). No env var names them (@cto 12:10
 * ruling 4).
 *
 * - `host-secret`: the host's own secret, minted here once (32 random bytes, base64url). The Gateway stores only its
 *   digest. It is never printed, logged or journaled; a file another user could read is refused by name.
 * - `host-join.json`: what the join answered (`origin`, `workspaceId`, `hostId`, `state`, and `agentMemberId` when
 *   the join created one), no secret in it.
 *
 * Both are 0600 in a 0700 folder.
 */
import { randomBytes } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
  chmodSync,
} from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export interface AhpHostPaths {
  readonly dir: string
  readonly secret: string
  readonly join: string
}

type Env = Readonly<Record<string, string | undefined>>

/** The fixed folder: Tribe's data folder, `ahp-host`. */
export function ahpHostStateDir(env: Env = process.env): string {
  const dataHome = env.XDG_DATA_HOME?.trim() || resolve(env.HOME?.trim() || homedir(), ".local/share")
  return resolve(dataHome, "tribe", "ahp-host")
}

export function ahpHostPaths(dir: string = ahpHostStateDir()): AhpHostPaths {
  return { dir, secret: join(dir, "host-secret"), join: join(dir, "host-join.json") }
}

/** Every code a host file refusal carries (the daemon's AHP_HOST_CODES includes these). */
export const AHP_HOST_FILE_CODES = [
  "AHP_HOST_SECRET_MISSING",
  "AHP_HOST_SECRET_EXPOSED",
  "AHP_HOST_SECRET_INVALID",
  "AHP_HOST_JOIN_MISSING",
  "AHP_HOST_JOIN_EXPOSED",
  "AHP_HOST_JOIN_INVALID",
  "AHP_HOST_FILE_UNREADABLE",
] as const
export type AhpHostFileCode = (typeof AHP_HOST_FILE_CODES)[number]

/** A host file that cannot be used. The message names the file and the cure, never the secret. */
export class AhpHostFileError extends Error {
  constructor(
    readonly code: AhpHostFileCode,
    readonly path: string,
    detail: string,
  ) {
    super(`${code}: ${path}: ${detail}`)
    this.name = "AhpHostFileError"
  }
}

/** A minted secret: 32 bytes as base64url (43 characters). A shorter or other-shaped file was not minted here. */
const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/u

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined
}

/** Refuse a file whose mode lets anyone but its owner read or write it. */
function requirePrivateMode(path: string, code: "AHP_HOST_SECRET_EXPOSED" | "AHP_HOST_JOIN_EXPOSED"): void {
  const mode = statSync(path).mode & 0o777
  if ((mode & 0o077) !== 0) {
    throw new AhpHostFileError(
      code,
      path,
      `mode is ${mode.toString(8).padStart(4, "0")}, wider than 0600; run chmod 600 on it, or remove it and join again`,
    )
  }
}

function readPrivate(
  path: string,
  missing: AhpHostFileCode,
  tooWide: "AHP_HOST_SECRET_EXPOSED" | "AHP_HOST_JOIN_EXPOSED",
  cure: string,
): string {
  try {
    requirePrivateMode(path, tooWide)
    return readFileSync(path, "utf8")
  } catch (error) {
    if (error instanceof AhpHostFileError) throw error
    if (errnoCode(error) === "ENOENT") throw new AhpHostFileError(missing, path, cure)
    throw new AhpHostFileError(
      "AHP_HOST_FILE_UNREADABLE",
      path,
      `could not be read (${errnoCode(error) ?? "unknown error"})`,
    )
  }
}

const JOIN_CURE =
  "this Tribe has not joined a Hightea team; run `tribe ahp join <code> --origin <url> --team <slug>` once"

/** The host secret. Throws by name when it is missing, wider than 0600, or not one this host minted. */
export function readHostSecret(paths: AhpHostPaths): string {
  const text = readPrivate(paths.secret, "AHP_HOST_SECRET_MISSING", "AHP_HOST_SECRET_EXPOSED", JOIN_CURE)
  const secret = text.trim()
  if (!SECRET_SHAPE.test(secret)) {
    throw new AhpHostFileError(
      "AHP_HOST_SECRET_INVALID",
      paths.secret,
      "does not hold a secret this host minted (43 base64url characters); remove it and join again",
    )
  }
  return secret
}

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

/** Write a file 0600 by temp + rename, so a reader never sees half of it and the mode never starts wider. */
function writePrivate(path: string, text: string, exclusive: boolean): void {
  const target = exclusive ? path : `${path}.${process.pid}.tmp`
  const fd = openSync(target, exclusive ? "wx" : "w", 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  chmodSync(target, 0o600)
  if (!exclusive) renameSync(target, path)
}

/**
 * The host secret, minted now if this host has none. An existing file is read with every check of readHostSecret, so a
 * wide or foreign file is refused, never overwritten.
 */
export function ensureHostSecret(paths: AhpHostPaths): string {
  privateDir(paths.dir)
  try {
    writePrivate(paths.secret, randomBytes(32).toString("base64url"), true)
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") {
      throw new AhpHostFileError(
        "AHP_HOST_FILE_UNREADABLE",
        paths.secret,
        `could not be created (${errnoCode(error) ?? "unknown error"})`,
      )
    }
  }
  return readHostSecret(paths)
}

/** What a join answered, plus the origin it was made against. No secret. */
export interface AhpHostJoinRecord {
  readonly origin: string
  readonly workspaceId: string
  readonly hostId: string
  readonly state: "pending" | "registered"
  /** The agent the join created for this host, when the receipt named one (the seat file maps seats to members). */
  readonly agentMemberId?: string
}

const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{1,64}$/u
const HOST_ID = /^[A-Za-z0-9_.:-]{1,128}$/u

export function isJoinRecord(value: unknown): value is AhpHostJoinRecord {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.origin === "string" &&
    /^(https?):\/\//u.test(record.origin) &&
    typeof record.workspaceId === "string" &&
    WORKSPACE_ID.test(record.workspaceId) &&
    typeof record.hostId === "string" &&
    HOST_ID.test(record.hostId) &&
    (record.state === "pending" || record.state === "registered") &&
    (record.agentMemberId === undefined ||
      (typeof record.agentMemberId === "string" && HOST_ID.test(record.agentMemberId)))
  )
}

export function readJoinRecord(paths: AhpHostPaths): AhpHostJoinRecord {
  const text = readPrivate(paths.join, "AHP_HOST_JOIN_MISSING", "AHP_HOST_JOIN_EXPOSED", JOIN_CURE)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AhpHostFileError("AHP_HOST_JOIN_INVALID", paths.join, "is not JSON; remove the folder and join again")
  }
  if (!isJoinRecord(parsed)) {
    throw new AhpHostFileError(
      "AHP_HOST_JOIN_INVALID",
      paths.join,
      "does not hold {origin, workspaceId, hostId, state, agentMemberId?}; remove the folder and join again",
    )
  }
  return pickJoinRecord(parsed)
}

/** Only the record's own fields, so nothing else a caller holds can reach the file. */
export function pickJoinRecord(record: AhpHostJoinRecord): AhpHostJoinRecord {
  return {
    origin: record.origin,
    workspaceId: record.workspaceId,
    hostId: record.hostId,
    state: record.state,
    ...(record.agentMemberId === undefined ? {} : { agentMemberId: record.agentMemberId }),
  }
}

export function writeJoinRecord(paths: AhpHostPaths, record: AhpHostJoinRecord): void {
  privateDir(paths.dir)
  writePrivate(paths.join, `${JSON.stringify(pickJoinRecord(record), null, 2)}\n`, false)
}
