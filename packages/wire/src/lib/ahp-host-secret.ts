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
 * - `installation-key`: #44360 the host's Ed25519 installation key (PKCS#8 PEM), minted on the first initialize that
 *   asks for proof and reused on every connect. Its public half is the computer Hightea pairs; losing or replacing it
 *   means pairing this computer again, so a file that cannot be read is refused by name, never replaced.
 *
 * All are 0600 in a 0700 folder.
 *
 * #44572: one Tribe serves several teams. The folder above is the host's root: it keeps `installation-key` (one key,
 * one computer, for every team) and the host lock. Each team's secret, join record, seat file and bindings live in
 * `teams/<workspaceId>/` ({@link teamPaths}); a team that was left is kept in `left/<workspaceId>-<ts>/`. An
 * {@link AhpHostPaths} names one such folder: a team's, or (for the key and the lock) the root.
 *
 * Each is written through a temp copy `<file>.<pid>.tmp` beside it. A write that did not finish (a crash between the
 * fsync and the unlink) leaves that copy; {@link removeStrayHostTemps} removes it when the host starts.
 */
import { createPrivateKey, generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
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

/** #44572: the folder that holds one folder per joined team. */
export function teamsDir(root: string): string {
  return join(root, "teams")
}

/** #44572: where a left team's folder is kept, never deleted. */
export function leftDir(root: string): string {
  return join(root, "left")
}

/** #44572: one team's files: `<root>/teams/<workspaceId>/`. */
export function teamPaths(root: string, workspaceId: string): AhpHostPaths {
  return ahpHostPaths(join(teamsDir(root), workspaceId))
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
  "AHP_HOST_INSTALLATION_KEY_MISSING",
  "AHP_HOST_INSTALLATION_KEY_EXPOSED",
  "AHP_HOST_INSTALLATION_KEY_INVALID",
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
type ExposedCode = "AHP_HOST_SECRET_EXPOSED" | "AHP_HOST_JOIN_EXPOSED" | "AHP_HOST_INSTALLATION_KEY_EXPOSED"

function requirePrivateMode(path: string, code: ExposedCode): void {
  const mode = statSync(path).mode & 0o777
  if ((mode & 0o077) !== 0) {
    throw new AhpHostFileError(
      code,
      path,
      `mode is ${mode.toString(8).padStart(4, "0")}, wider than 0600; run chmod 600 on it, or remove it and join again`,
    )
  }
}

function readPrivate(path: string, missing: AhpHostFileCode, tooWide: ExposedCode, cure: string): string {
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

export function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

/**
 * Write a file 0600 by temp + rename, so a reader never sees half of it and the mode never starts wider. Exclusive
 * publishes the temp by hard link instead, which fails EEXIST when the file is already there, so a first write never
 * replaces one and a crash never leaves half a file at the path.
 */
function writePrivate(path: string, text: string, exclusive: boolean): void {
  const target = `${path}.${process.pid}.tmp`
  const fd = openSync(target, "w", 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  chmodSync(target, 0o600)
  if (!exclusive) {
    renameSync(target, path)
    return
  }
  try {
    linkSync(target, path)
  } finally {
    unlinkSync(target)
  }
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
  /**
   * #44572: this team is the installation's home team, so its link alone asserts `originWorkspaceId` (Hightea pins it
   * once). One home per origin: the first team joined at an origin, or the folder migrated from the one-team layout.
   */
  readonly home?: boolean
  /** #44572: the team slug the join was made with; absent for a record migrated from the one-team layout. */
  readonly slug?: string
}

const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{1,64}$/u
const HOST_ID = /^[A-Za-z0-9_.:-]{1,128}$/u
/** A team slug as given to `tribe ahp join --team`: any printable text up to 128 characters, no path separator. */
const SLUG = /^[^/\\\u0000-\u001f]{1,128}$/u

/** #44572: a workspace id as Hightea mints it; a team folder is named by one. */
export function isWorkspaceId(value: string): boolean {
  return WORKSPACE_ID.test(value)
}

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
      (typeof record.agentMemberId === "string" && HOST_ID.test(record.agentMemberId))) &&
    (record.home === undefined || typeof record.home === "boolean") &&
    (record.slug === undefined || (typeof record.slug === "string" && SLUG.test(record.slug)))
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
      "does not hold {origin, workspaceId, hostId, state, agentMemberId?, home?, slug?}; remove the folder and join again",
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
    ...(record.home === undefined ? {} : { home: record.home }),
    ...(record.slug === undefined ? {} : { slug: record.slug }),
  }
}

export function writeJoinRecord(paths: AhpHostPaths, record: AhpHostJoinRecord): void {
  privateDir(paths.dir)
  writePrivate(paths.join, `${JSON.stringify(pickJoinRecord(record), null, 2)}\n`, false)
}

/**
 * Where the installation key lives: at the host's root (#44572), one key for every team, never in a team folder (a team
 * folder is moved to `left/` when the team is left, and its files may be read by whoever joins it). `root.dir` is the
 * ahp-host folder.
 */
export function installationKeyPath(root: { readonly dir: string }): string {
  return join(root.dir, "installation-key")
}

const KEY_CURE =
  "Tribe will not replace it, because a new key is a new computer that must be paired again; restore the file, or remove it and pair this computer again in Hightea"

/**
 * #44360: the host's Ed25519 installation key. Throws by name when it is missing, wider than 0600, or not an Ed25519
 * private key; the message names the file, never its content.
 */
export function readInstallationKey(paths: { readonly dir: string }): KeyObject {
  const path = installationKeyPath(paths)
  const text = readPrivate(
    path,
    "AHP_HOST_INSTALLATION_KEY_MISSING",
    "AHP_HOST_INSTALLATION_KEY_EXPOSED",
    "this host has no installation key yet; the next initialize that asks for proof mints it",
  )
  let key: KeyObject
  try {
    key = createPrivateKey({ key: text, format: "pem" })
  } catch {
    throw new AhpHostFileError("AHP_HOST_INSTALLATION_KEY_INVALID", path, `is not a private key; ${KEY_CURE}`)
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new AhpHostFileError("AHP_HOST_INSTALLATION_KEY_INVALID", path, `is not an Ed25519 key; ${KEY_CURE}`)
  }
  return key
}

/**
 * The installation key, minted now (0600, published atomically) only when the file does not exist. An existing file is
 * read with every check of readInstallationKey, so a wide, empty or foreign file is refused by name, never replaced.
 */
export function ensureInstallationKey(paths: { readonly dir: string }): KeyObject {
  try {
    return readInstallationKey(paths)
  } catch (error) {
    if (!(error instanceof AhpHostFileError && error.code === "AHP_HOST_INSTALLATION_KEY_MISSING")) throw error
  }
  privateDir(paths.dir)
  const path = installationKeyPath(paths)
  const { privateKey } = generateKeyPairSync("ed25519")
  try {
    writePrivate(path, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), true)
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") {
      throw new AhpHostFileError(
        "AHP_HOST_FILE_UNREADABLE",
        path,
        `could not be created (${errnoCode(error) ?? "unknown error"})`,
      )
    }
  }
  // Read back, so two first connects that race both use the one key that landed.
  return readInstallationKey(paths)
}

/** A host file's temp copy (writePrivate): `<file>.<pid>.tmp`, for the three files this module writes. */
const HOST_TEMP = /^(?:host-secret|host-join\.json|installation-key)\.(\d+)\.tmp$/u

/** Whether process `pid` runs now. This process has no host file write in flight when it asks (writes are synchronous). */
function writerRunning(pid: number): boolean {
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists under another user.
    return errnoCode(error) === "EPERM"
  }
}

export interface StrayHostTemps {
  /** Temp copies removed: a write that did not finish left each one. */
  readonly removed: readonly string[]
  /** Temp copies kept because the process that writes them is still running (a join in progress). */
  readonly kept: readonly { readonly path: string; readonly pid: number }[]
  /** Temp copies (or the folder) that could not be removed or read, and why. */
  readonly failed: readonly { readonly path: string; readonly why: string }[]
}

/**
 * @cto 8782f679 row 10 (pmr-1211-G LOW 10): remove the temp copies of the host secret, join record and installation
 * key that a write which did not finish left in the host folder. Only those three files' `<file>.<pid>.tmp` names are
 * touched; one whose writer still runs is kept. The caller says each one by name. A folder that does not exist holds
 * none.
 */
export function removeStrayHostTemps(
  paths: { readonly dir: string },
  isRunning: (pid: number) => boolean = writerRunning,
): StrayHostTemps {
  const removed: string[] = []
  const kept: Array<{ path: string; pid: number }> = []
  const failed: Array<{ path: string; why: string }> = []
  let names: string[]
  try {
    names = readdirSync(paths.dir)
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { removed, kept, failed }
    return {
      removed,
      kept,
      failed: [{ path: paths.dir, why: `the folder could not be read (${errnoCode(error) ?? "unknown error"})` }],
    }
  }
  for (const name of names.sort()) {
    const match = HOST_TEMP.exec(name)
    if (match === null) continue
    const path = join(paths.dir, name)
    const pid = Number(match[1])
    if (isRunning(pid)) {
      kept.push({ path, pid })
      continue
    }
    try {
      unlinkSync(path)
      removed.push(path)
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") {
        failed.push({ path, why: `could not be removed (${errnoCode(error) ?? "unknown error"})` })
      }
    }
  }
  return { removed, kept, failed }
}
