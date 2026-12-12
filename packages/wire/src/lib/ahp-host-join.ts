/**
 * #44360: join this Tribe to a Hightea team as an AHP host, once (`tribe ahp join`). The host mints its own secret
 * (ahp-host-secret.ts), presents it as `credentialSecret` on the team's join route (the body ahpd-ext-hi join.ts sends),
 * and keeps the answer's `{workspaceId, hostId, state, agentMemberId?}` beside the secret. The Gateway stores only the
 * secret's digest; nothing returns it. The daemon's ahp-host plugin reads both files through this module.
 *
 * #44572: one Tribe joins several teams. Each join writes its own `teams/<workspaceId>/` folder (ahp-host-layout.ts):
 * the secret is minted in `joining/` first (Hightea names the workspace only in its answer), and the folder is renamed
 * into `teams/` complete, so the running host's rescan starts that team's link with no restart. Only a second join of
 * the same team is refused.
 */
import { existsSync, renameSync } from "node:fs"
import { join as joinPath } from "node:path"
import wirePackage from "../../package.json" with { type: "json" }
import { hostname } from "node:os"
import {
  type AhpHostJoinRecord,
  ahpHostPaths,
  ensureHostSecret,
  isJoinRecord,
  leftDir,
  privateDir,
  readJoinRecord,
  AhpHostFileError,
  teamPaths,
  teamsDir,
  writeJoinRecord,
} from "./ahp-host-secret.ts"
import { folderStamp, homeFor, joiningPaths, scanTeams } from "./ahp-host-layout.ts"

export * from "./ahp-host-secret.ts"
export * from "./ahp-host-layout.ts"

/**
 * Who joins and answers the Gateway: Tribe's published package and its real version (@cto 12:10 ruling 3: never a faked
 * one). The join sends it as both pluginVersion and ahpdVersion (the route requires both); initialize reports the same.
 */
export const TRIBE_HOST_SERVER_INFO: { readonly name: string; readonly version: string } = {
  name: wirePackage.name,
  version: wirePackage.version,
}

/** Every code a refused join carries (the daemon's AHP_HOST_CODES includes these). */
export const AHP_JOIN_CODES = [
  "AHP_JOIN_INPUT_MISSING",
  "AHP_JOIN_INPUT_INVALID",
  "AHP_JOIN_ORIGIN_CLEARTEXT",
  "AHP_JOIN_ALREADY_JOINED",
  "AHP_JOIN_MIGRATION_PENDING",
  "AHP_JOIN_CODE_UNKNOWN",
  "AHP_JOIN_CODE_EXPIRED",
  "AHP_JOIN_CANCELLED",
  "AHP_JOIN_CONFLICT",
  "AHP_JOIN_NOT_AUTHORIZED",
  "AHP_JOIN_TEAM_UNKNOWN",
  "AHP_JOIN_UNSETTLED",
  "AHP_JOIN_REFUSED",
  "AHP_JOIN_REMOTE_UNAVAILABLE",
  "AHP_JOIN_NETWORK_FAILED",
  "AHP_JOIN_RECEIPT_INVALID",
  "AHP_JOIN_FAILED",
] as const
export type AhpJoinErrorCode = (typeof AHP_JOIN_CODES)[number]

/** A join that did not complete. The message names the refusal and the cure; never the server's prose, never the secret. */
export class AhpJoinError extends Error {
  constructor(
    readonly code: AhpJoinErrorCode,
    detail: string,
    readonly status?: number,
    readonly serverCode?: string,
  ) {
    super(`${code}: ${detail}`)
    this.name = "AhpJoinError"
  }
}

/**
 * #44360, #44621: the name this host gives itself, at join (the redemption's `name`) and in initialize `_meta.hostName`
 * (hicloud-cf-gw gateway.ts #recordHostName), so Hightea's screens name the computer instead of "This agent host". Both
 * fields must pass Hightea's HostNameSchema (hicloud-cf-team host-join-types.ts NameSchema: trimmed, 1 to 64 characters,
 * no control characters); the Gateway sets the name at initialize only while the host's row has none or still reads
 * `machine`, so a name a person chose (`tribe ahp join --name`) stays. `machine` is the short host name (`hab1` of
 * `hab1.example.lan`); a machine with no usable name sends none. One helper, so the join and initialize say the same.
 */
export const HOST_NAME_SUFFIX = " · Tribe"
export const HOST_NAME_MAX = 64
export function tribeHostName(machineName: string = hostname()): { name: string; machine: string } | undefined {
  const machine = (machineName.split(".")[0] ?? "")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim()
    .slice(0, HOST_NAME_MAX - HOST_NAME_SUFFIX.length)
    .trim()
  return machine === "" ? undefined : { name: `${machine}${HOST_NAME_SUFFIX}`, machine }
}

/** Why `name` breaks Hightea's HostNameSchema, or undefined when it is a name (checked after trimming, as Hightea does). */
export function hostNameRefusal(name: string): string | undefined {
  const trimmed = name.trim()
  if (trimmed === "") return "the host name is empty"
  if (trimmed.length > HOST_NAME_MAX) {
    return `the host name is ${String(trimmed.length)} characters; Hightea takes at most ${String(HOST_NAME_MAX)}`
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return "the host name carries a control character"
  return undefined
}

export interface JoinOptions {
  /** The team's Hightea origin, e.g. https://hightea.example. http:// only for a loopback host (tests). */
  readonly origin: string
  readonly teamSlug: string
  /** The one-use host code the team's Add a computer dialog mints (10 minutes). */
  readonly code: string
  /** The host's name in Hightea; absent, {@link tribeHostName}. Refused by name before any request if Hightea would refuse it. */
  readonly name?: string
  /** The host's root folder (`dir`, default {@link ahpHostPaths}); the team's own folder is `teams/<workspaceId>/` in it. */
  readonly paths?: { readonly dir: string }
  readonly fetch?: typeof fetch
}

/** What a join stored, and the team folder it stored it in. */
export interface JoinResult extends AhpHostJoinRecord {
  readonly dir: string
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])
/** A server `error.code` is echoed only when it is a bare code; the server's message is never printed. */
const SERVER_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u

function normalizeOrigin(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new AhpJoinError(
      "AHP_JOIN_INPUT_INVALID",
      `origin ${JSON.stringify(raw)} is not a URL; give the team's Hightea address, e.g. https://hightea.example`,
    )
  }
  // @cto pmr-1211-D: the join posts the host secret, so http is refused by its own name unless it stays on this machine.
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) {
    throw new AhpJoinError(
      "AHP_JOIN_ORIGIN_CLEARTEXT",
      `origin ${url.origin} is http: the host secret would cross the network in cleartext; use https (http only for localhost, 127.0.0.1 or [::1])`,
    )
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new AhpJoinError(
      "AHP_JOIN_INPUT_INVALID",
      `origin ${url.origin} must be https (http only for a loopback address)`,
    )
  }
  return url.origin
}

async function serverCodeOf(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json()
    const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined
    return typeof code === "string" && SERVER_CODE.test(code) ? code : undefined
  } catch {
    return undefined // silent-fallback-allow: the refusal still names the HTTP status; a body with no code adds nothing
  }
}

function refusal(status: number, serverCode: string | undefined): AhpJoinError {
  const named = serverCode === undefined ? `HTTP ${String(status)}` : `HTTP ${String(status)} ${serverCode}`
  if (serverCode === "HOST_REGISTRATION_CANCELLED") {
    return new AhpJoinError(
      "AHP_JOIN_CANCELLED",
      `${named}: the owner cancelled this registration; mint a new code`,
      status,
      serverCode,
    )
  }
  if (status === 410) {
    return new AhpJoinError(
      "AHP_JOIN_CODE_EXPIRED",
      `${named}: the code is spent or expired (codes live 10 minutes, one use); mint a new code`,
      status,
      serverCode,
    )
  }
  if (serverCode === "JOIN_LINK_NOT_FOUND") {
    return new AhpJoinError(
      "AHP_JOIN_CODE_UNKNOWN",
      `${named}: this team has no such code; check it, or mint a new one`,
      status,
      serverCode,
    )
  }
  if (serverCode === "WORKSPACE_NOT_FOUND") {
    return new AhpJoinError(
      "AHP_JOIN_TEAM_UNKNOWN",
      `${named}: no team has this slug at this origin; check --team and --origin`,
      status,
      serverCode,
    )
  }
  if (serverCode === "HOST_REGISTRATION_UNSETTLED") {
    return new AhpJoinError(
      "AHP_JOIN_UNSETTLED",
      `${named}: Hightea did not settle the registration in time; the code is unspent, run the same command again in a minute`,
      status,
      serverCode,
    )
  }
  if (status === 409) {
    return new AhpJoinError(
      "AHP_JOIN_CONFLICT",
      `${named}: this code or an agent in it is bound to another host; revoke that host, then mint a new code`,
      status,
      serverCode,
    )
  }
  if (status === 401 || status === 403) {
    return new AhpJoinError(
      "AHP_JOIN_NOT_AUTHORIZED",
      `${named}: the team refused this host; mint a new code as a member who owns the agents`,
      status,
      serverCode,
    )
  }
  if (status === 404) {
    return new AhpJoinError(
      "AHP_JOIN_CODE_UNKNOWN",
      `${named}: nothing answers this team and code; check --team, --code and --origin`,
      status,
      serverCode,
    )
  }
  if (status >= 500) {
    return new AhpJoinError(
      "AHP_JOIN_REMOTE_UNAVAILABLE",
      `${named}: Hightea is unavailable; try again later`,
      status,
      serverCode,
    )
  }
  return new AhpJoinError("AHP_JOIN_REFUSED", `${named}: the team refused this join`, status, serverCode)
}

function required(name: string, value: string | undefined): string {
  if (value === undefined || value.trim() === "") {
    throw new AhpJoinError("AHP_JOIN_INPUT_MISSING", `${name} is required`)
  }
  return value.trim()
}

/** Every joined team's record, each said with its folder (an unreadable one is skipped: the daemon names it). */
function joinedRecords(root: string): Array<{ readonly record: AhpHostJoinRecord; readonly dir: string }> {
  const out: Array<{ record: AhpHostJoinRecord; dir: string }> = []
  for (const team of scanTeams(root).teams) {
    try {
      out.push({ record: readJoinRecord(team.paths), dir: team.paths.dir })
    } catch (error) {
      if (!(error instanceof AhpHostFileError)) throw error
    }
  }
  return out
}

/**
 * Redeem a host code for one more team. The secret is minted in this origin and slug's `joining/` folder when absent, so
 * a retried join presents the same one. Refuses by name a team this Tribe has joined already (same slug at the same
 * origin before the code is spent; same workspace after), and a one-team folder the daemon has not migrated yet.
 */
export async function join(opts: JoinOptions): Promise<JoinResult> {
  const origin = normalizeOrigin(required("origin", opts.origin))
  const teamSlug = required("team", opts.teamSlug)
  const code = required("code", opts.code)
  const name = opts.name === undefined ? tribeHostName()?.name : opts.name.trim()
  const badName = opts.name === undefined ? undefined : hostNameRefusal(opts.name)
  if (badName !== undefined) {
    throw new AhpJoinError(
      "AHP_JOIN_INPUT_INVALID",
      `--name: ${badName} (trimmed, 1 to 64 characters, no control characters)`,
    )
  }
  const root = (opts.paths ?? ahpHostPaths()).dir
  if (existsSync(ahpHostPaths(root).join)) {
    const legacy = readJoinRecord(ahpHostPaths(root))
    if (!existsSync(teamPaths(root, legacy.workspaceId).join)) {
      throw new AhpJoinError(
        "AHP_JOIN_MIGRATION_PENDING",
        `${root} still holds one team (${legacy.workspaceId}) in the old one-team layout; restart the Tribe daemon once so it moves that team into teams/ (\`tribe ahp migrate --dry-run\` shows the moves), then join again`,
      )
    }
  }
  const joined = joinedRecords(root)
  const same = joined.find(({ record }) => record.origin === origin && record.slug === teamSlug)
  if (same !== undefined) {
    throw new AhpJoinError(
      "AHP_JOIN_ALREADY_JOINED",
      `this Tribe is already host ${same.record.hostId} of team ${teamSlug} (${same.record.workspaceId}) at ${origin} (${same.dir}); \`tribe ahp leave --team ${teamSlug}\` first to join it afresh`,
    )
  }
  const paths = joiningPaths(root, origin, teamSlug)
  const secret = ensureHostSecret(paths)
  const body = {
    // The members route reads `Bearer <secret>` and hashes only the secret (hi-ahp-ext host-credential.ts).
    credentialSecret: `Bearer ${secret}`,
    pluginVersion: TRIBE_HOST_SERVER_INFO.version,
    ahpdVersion: TRIBE_HOST_SERVER_INFO.version,
    ...(name === undefined ? {} : { name }),
  }
  const url = `${origin}/api/ws/${encodeURIComponent(teamSlug)}/join/${encodeURIComponent(code)}`
  let response: Response
  try {
    response = await (opts.fetch ?? fetch)(url, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify(body),
    })
  } catch {
    // The exception can carry the request; it is never printed.
    throw new AhpJoinError(
      "AHP_JOIN_NETWORK_FAILED",
      `could not reach ${origin}; check the origin and the network, then run the same command again`,
    )
  }
  if (!response.ok) throw refusal(response.status, await serverCodeOf(response))
  let receipt: unknown
  try {
    receipt = await response.json()
  } catch {
    throw new AhpJoinError(
      "AHP_JOIN_RECEIPT_INVALID",
      `${origin} answered HTTP ${String(response.status)} with no JSON receipt`,
      response.status,
    )
  }
  const fields = typeof receipt === "object" && receipt !== null ? (receipt as Record<string, unknown>) : {}
  const received = {
    origin,
    workspaceId: fields.workspaceId,
    hostId: fields.hostId,
    state: fields.state,
    ...(fields.agentMemberId === undefined ? {} : { agentMemberId: fields.agentMemberId }),
    slug: teamSlug,
  }
  if (!isJoinRecord(received)) {
    throw new AhpJoinError(
      "AHP_JOIN_RECEIPT_INVALID",
      `${origin} answered a receipt without a valid workspaceId, hostId and state (or with an invalid agentMemberId)`,
      response.status,
    )
  }
  const target = teamPaths(root, received.workspaceId)
  if (existsSync(target.dir)) {
    // Hightea registered a new host for a team this Tribe already serves (a migrated folder has no slug to match
    // first). The new host's secret is kept in left/, never in the joined team's folder.
    const kept = joinPath(leftDir(root), `${received.workspaceId}-duplicate-${folderStamp(new Date())}`)
    privateDir(leftDir(root))
    renameSync(paths.dir, kept)
    throw new AhpJoinError(
      "AHP_JOIN_ALREADY_JOINED",
      `this Tribe already serves workspace ${received.workspaceId} (${target.dir}); Hightea registered a second host ${received.hostId} for it, which this Tribe will not dial: revoke host ${received.hostId} in the team's settings (its secret is kept in ${kept})`,
    )
  }
  const record: AhpHostJoinRecord = { ...received, home: homeFor(root, origin) }
  writeJoinRecord(paths, record)
  privateDir(teamsDir(root))
  // One rename publishes the complete folder: the running host's rescan never sees a team without its record.
  renameSync(paths.dir, target.dir)
  return { ...record, dir: target.dir }
}
