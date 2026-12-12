/**
 * #44572: the AHP host's state folder when one Tribe serves several Hightea teams.
 *
 * ```
 * <root>/installation-key          one key, one computer, every team (never copied into a team folder)
 * <root>/host.lock.db, .json       one host process (host-lock.ts)
 * <root>/teams/<workspaceId>/      host-join.json (with home), host-secret, ahp-seats.json, bindings.json
 * <root>/left/<workspaceId>-<ts>/  a team that was left, kept, never deleted
 * <root>/joining/<key>/            a join in progress: its secret, before Hightea names the workspace
 * ```
 *
 * The one-team layout kept the team's four files at the root. {@link migrateLegacyLayout} moves them into
 * `teams/<workspaceId>/` on the host's first start, holding the host lock: each file is hard-linked (atomic, same
 * inode, nothing rewritten), then the join record is written there with `home: true`, last, so a crash midway leaves no
 * complete team folder and the next start finishes it. The root names stay until the new layout has linked once, so an
 * older Tribe could still be put back. Then ({@link retireLegacyFiles}, @cto/hightea 06da4169 on condition 6: after the
 * move, exactly one name per secret) every root name that is a second name of its team file is unlinked, so host-secret
 * and every other linked file keeps only its team-folder name; only the root join record (a separate file, no secret) is
 * renamed into `left/legacy-<ts>/`.
 * `tribe ahp migrate --dry-run` prints {@link planMigration}'s steps and changes nothing.
 */
import { createHash } from "node:crypto"
import { existsSync, linkSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import {
  AhpHostFileError,
  type AhpHostJoinRecord,
  type AhpHostPaths,
  ahpHostPaths,
  isWorkspaceId,
  leftDir,
  privateDir,
  readJoinRecord,
  teamPaths,
  teamsDir,
  writeJoinRecord,
} from "./ahp-host-secret.ts"

/** One team's files, as the one-team layout kept them at the root; the join record last (it marks a folder complete). */
export const TEAM_FILES = ["host-secret", "ahp-seats.json", "bindings.json", "host-join.json"] as const
/** Files that stay at the root in every layout. */
export const ROOT_FILES = ["installation-key", "host.lock.db", "host.lock.json"] as const

export interface LayoutStep {
  /**
   * link: a second name for the same file; write: the join record with home; keep: stays where it is; retire: renamed
   * into left/; unlink: a root name that is a second name of its team file, removed so the file keeps one name.
   */
  readonly action: "link" | "write" | "keep" | "skip" | "retire" | "unlink"
  readonly from?: string
  readonly to: string
  readonly why: string
}

export interface MigrationPlan {
  /**
   * none: no one-team folder at the root. pending: one to move. migrated: moved, and the root names are kept until the
   * new layout links once.
   */
  readonly state: "none" | "pending" | "migrated"
  readonly workspaceId?: string
  readonly steps: readonly LayoutStep[]
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined
}

/** A time for a folder name: ISO, with no colon. */
export function folderStamp(now: Date): string {
  return now
    .toISOString()
    .replaceAll(":", "-")
    .replace(/\.\d{3}Z$/u, "Z")
}

/** The join records of every complete team folder (unreadable ones left out; the plugin names those). */
function teamRecords(root: string): AhpHostJoinRecord[] {
  const out: AhpHostJoinRecord[] = []
  for (const team of scanTeams(root).teams) {
    try {
      out.push(readJoinRecord(team.paths))
    } catch (error) {
      if (!(error instanceof AhpHostFileError)) throw error
    }
  }
  return out
}

/** Whether a new team at `origin` is the home team: no other team of that origin is joined (one home per origin). */
export function homeFor(root: string, origin: string, except?: string): boolean {
  return !teamRecords(root).some((record) => record.origin === origin && record.workspaceId !== except)
}

/**
 * What {@link migrateLegacyLayout} would do now, and changes nothing. A root join record that cannot be read throws by
 * name (AhpHostFileError): nothing is moved from a folder whose team is unknown.
 */
export function planMigration(root: string): MigrationPlan {
  const legacy = ahpHostPaths(root)
  if (!existsSync(legacy.join)) return { state: "none", steps: [] }
  const record = readJoinRecord(legacy)
  const target = teamPaths(root, record.workspaceId)
  const keep: LayoutStep[] = ROOT_FILES.filter((name) => existsSync(join(root, name))).map((name) => ({
    action: "keep",
    to: join(root, name),
    why: "stays at the root: one key and one lock for every team",
  }))
  const later = (when: string): LayoutStep[] =>
    TEAM_FILES.filter((name) => existsSync(join(root, name))).map((name) =>
      name === "host-join.json"
        ? {
            action: "retire",
            from: join(root, name),
            to: join(leftDir(root), "legacy-<ts>", name),
            why: `${when}, then renamed into left/ (a separate record, no secret)`,
          }
        : {
            action: "unlink",
            from: join(root, name),
            to: join(target.dir, name),
            why: `${when}, then this second name is removed: the file keeps one name, its team folder's`,
          },
    )
  if (existsSync(target.join)) {
    return {
      state: "migrated",
      workspaceId: record.workspaceId,
      steps: [...keep, ...later("kept until the moved team links once")],
    }
  }
  const steps: LayoutStep[] = []
  for (const name of TEAM_FILES) {
    const from = join(root, name)
    const to = join(target.dir, name)
    if (name === "host-join.json") {
      const home = homeFor(root, record.origin, record.workspaceId)
      steps.push({
        action: "write",
        from,
        to,
        why: `the same record with home: ${String(home)}${home ? "" : ` (another team of ${record.origin} is home)`}, written last`,
      })
    } else if (!existsSync(from)) continue
    else if (existsSync(to)) steps.push({ action: "skip", from, to, why: "already there (an earlier start linked it)" })
    else {
      steps.push({ action: "link", from, to, why: "hard link: the same file under its team folder, nothing rewritten" })
    }
  }
  return {
    state: "pending",
    workspaceId: record.workspaceId,
    steps: [...steps, ...keep, ...later("kept until the moved team links once")],
  }
}

/**
 * #44572: move the one-team layout's files into `teams/<workspaceId>/` (call it holding the host lock). Idempotent and
 * crash-safe: links that exist already are kept, and the join record, written last, is what makes the folder complete.
 * Returns the plan it carried out (state `migrated` once done, `none` when there was nothing to move).
 */
export function migrateLegacyLayout(root: string): MigrationPlan {
  const plan = planMigration(root)
  if (plan.state !== "pending" || plan.workspaceId === undefined) return plan
  const target = teamPaths(root, plan.workspaceId)
  privateDir(teamsDir(root))
  privateDir(target.dir)
  for (const step of plan.steps) {
    if (step.action === "link" && step.from !== undefined) {
      try {
        linkSync(step.from, step.to)
      } catch (error) {
        if (errnoCode(error) !== "EEXIST") {
          throw new AhpHostFileError(
            "AHP_HOST_FILE_UNREADABLE",
            step.to,
            `could not be linked from ${step.from} (${errnoCode(error) ?? "unknown error"}); nothing was removed`,
          )
        }
      }
    }
  }
  const record = readJoinRecord(ahpHostPaths(root))
  writeJoinRecord(target, { ...record, home: homeFor(root, record.origin, record.workspaceId) })
  return { ...plan, state: "migrated" }
}

/**
 * #44572 (@cto/hightea condition 6, 06da4169: after the move, exactly one name per secret): once the migrated team has
 * linked from its new folder, retire the root's old team files. A root name that is the same file as its team folder's
 * (same device and inode: the migration's hard link), or a byte-equal copy of it, is unlinked, so the secret keeps
 * exactly one name; a root file that differs (the join record, or bindings the running team has rewritten since) is
 * renamed into `left/legacy-<ts>/`, never deleted. Only
 * when the root record names `workspaceId` and that team's folder is complete; the join record goes last, so a crash
 * midway leaves it to retire the rest next time. Returns each step taken.
 */
export function retireLegacyFiles(
  root: string,
  workspaceId: string,
  now: Date = new Date(),
): readonly { readonly from: string; readonly to: string; readonly action: "unlinked" | "renamed" }[] {
  const legacy = ahpHostPaths(root)
  if (!existsSync(legacy.join) || !existsSync(teamPaths(root, workspaceId).join)) return []
  let named: string
  try {
    named = readJoinRecord(legacy).workspaceId
  } catch (error) {
    if (error instanceof AhpHostFileError) return []
    throw error
  }
  if (named !== workspaceId) return []
  const team = teamPaths(root, workspaceId)
  const dest = join(leftDir(root), `legacy-${folderStamp(now)}`)
  const moved: Array<{ from: string; to: string; action: "unlinked" | "renamed" }> = []
  for (const name of TEAM_FILES) {
    const from = join(root, name)
    if (!existsSync(from)) continue
    const kept = join(team.dir, name)
    if (sameFile(from, kept) || sameBytes(from, kept)) {
      // A second name of the team file (or a byte-equal copy), never other data: it keeps its one team-folder name.
      // raw-delete-allow: a hard link's extra name; the same inode stays named in teams/<ws>/.
      unlinkSync(from)
      moved.push({ from, to: kept, action: "unlinked" })
      continue
    }
    privateDir(leftDir(root))
    privateDir(dest)
    const to = join(dest, name)
    renameSync(from, to)
    moved.push({ from, to, action: "renamed" })
  }
  return moved
}

/** Whether two files hold the same bytes (compared here, never returned or logged); a missing one holds none. */
function sameBytes(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b))
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false
    throw error
  }
}

/** Whether two paths name the same file (device and inode); a missing one names none. */
function sameFile(a: string, b: string): boolean {
  try {
    const [one, two] = [statSync(a), statSync(b)]
    return one.dev === two.dev && one.ino === two.ino
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false
    throw error
  }
}

export interface TeamFolder {
  readonly workspaceId: string
  readonly paths: AhpHostPaths
}

export interface TeamScan {
  /** Folders that hold a join record and a secret, by workspace id. Their content is not read here. */
  readonly teams: readonly TeamFolder[]
  /** Entries in teams/ that are not a complete team folder, and why. */
  readonly incomplete: readonly { readonly name: string; readonly why: string }[]
  /**
   * #44572 S3: folders a pairing is still filling (pairing.json, no join record yet). Not a team and not broken: the
   * pairing writes host-secret, then host-join.json, and only then is the folder a team.
   */
  readonly pairing: readonly string[]
}

/** The record a pending pairing keeps in its team folder until Hightea registers the host (S3, pairing.ts). */
export const PAIRING_FILE = "pairing.json"

/** The team folders under `<root>/teams/`, sorted. A missing teams/ holds none. */
export function scanTeams(root: string): TeamScan {
  const teams: TeamFolder[] = []
  const incomplete: Array<{ name: string; why: string }> = []
  const pairing: string[] = []
  let names: string[]
  try {
    names = readdirSync(teamsDir(root)).sort()
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { teams, incomplete, pairing }
    throw new AhpHostFileError(
      "AHP_HOST_FILE_UNREADABLE",
      teamsDir(root),
      `could not be read (${errnoCode(error) ?? "unknown error"})`,
    )
  }
  for (const name of names) {
    const paths = ahpHostPaths(join(teamsDir(root), name))
    if (!statSync(paths.dir).isDirectory()) continue
    if (!isWorkspaceId(name)) {
      incomplete.push({ name, why: "is not named by a workspace id (ws_…)" })
      continue
    }
    if (!existsSync(paths.join) && existsSync(join(paths.dir, PAIRING_FILE))) {
      pairing.push(name)
      continue
    }
    const missing = [paths.join, paths.secret].filter((path) => !existsSync(path))
    if (missing.length > 0) {
      incomplete.push({ name, why: `has no ${missing.map((path) => path.slice(paths.dir.length + 1)).join(" or ")}` })
      continue
    }
    teams.push({ workspaceId: name, paths })
  }
  return { teams, incomplete, pairing }
}

/** Whether this root has anything for the daemon's host plugin: a team folder, or a one-team layout to migrate. */
export function hasHostState(root: string): boolean {
  if (existsSync(ahpHostPaths(root).join)) return true
  try {
    return readdirSync(teamsDir(root)).length > 0
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false
    return true // silent-fallback-allow: an unreadable teams/ is listed, so the plugin names it on start
  }
}

/** Where a join keeps its secret before Hightea names the workspace: one folder per origin and slug, so a retry reuses it. */
export function joiningPaths(root: string, origin: string, slug: string): AhpHostPaths {
  const key = createHash("sha256").update(`${origin}\n${slug}`).digest("hex").slice(0, 16)
  return ahpHostPaths(join(root, "joining", key))
}

export const AHP_LEAVE_CODES = ["AHP_LEAVE_UNKNOWN", "AHP_LEAVE_AMBIGUOUS", "AHP_LEAVE_FAILED"] as const
export type AhpLeaveCode = (typeof AHP_LEAVE_CODES)[number]

export class AhpLeaveError extends Error {
  constructor(
    readonly code: AhpLeaveCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`)
    this.name = "AhpLeaveError"
  }
}

export interface LeftTeam {
  readonly workspaceId: string
  readonly slug?: string
  readonly from: string
  readonly to: string
}

/**
 * #44572: leave one team: its folder moves to `left/<workspaceId>-<ts>/` (kept, never deleted), and the running host's
 * rescan stops that team's link alone. `team` is a workspace id or the slug the join was made with. A one-team layout's
 * root files for the same team move with it, so a restart never migrates the team back.
 */
export function leaveTeam(root: string, team: string, now: Date = new Date()): LeftTeam {
  const wanted = team.trim()
  const matches: Array<{ folder: TeamFolder; record?: AhpHostJoinRecord }> = []
  for (const folder of scanTeams(root).teams) {
    let record: AhpHostJoinRecord | undefined
    try {
      record = readJoinRecord(folder.paths)
    } catch (error) {
      if (!(error instanceof AhpHostFileError)) throw error
    }
    if (folder.workspaceId === wanted || record?.slug === wanted) {
      matches.push({ folder, ...(record === undefined ? {} : { record }) })
    }
  }
  if (matches.length === 0) {
    const joined = scanTeams(root).teams.map((folder) => folder.workspaceId)
    throw new AhpLeaveError(
      "AHP_LEAVE_UNKNOWN",
      `no joined team is ${JSON.stringify(wanted)} (by workspace id or slug) in ${teamsDir(root)}; joined: ${joined.join(", ") || "none"}`,
    )
  }
  if (matches.length > 1) {
    throw new AhpLeaveError(
      "AHP_LEAVE_AMBIGUOUS",
      `slug ${JSON.stringify(wanted)} names ${matches.map((match) => `${match.folder.workspaceId} (${match.record?.origin ?? "?"})`).join(" and ")}; give the workspace id`,
    )
  }
  const match = matches[0]
  if (match === undefined) {
    throw new AhpLeaveError("AHP_LEAVE_UNKNOWN", `no team folder in ${teamsDir(root)} is ${JSON.stringify(wanted)}`)
  }
  const { folder, record } = match
  retireLegacyFiles(root, folder.workspaceId, now)
  const to = join(leftDir(root), `${folder.workspaceId}-${folderStamp(now)}`)
  try {
    privateDir(leftDir(root))
    renameSync(folder.paths.dir, to)
  } catch (error) {
    throw new AhpLeaveError(
      "AHP_LEAVE_FAILED",
      `${folder.paths.dir} could not be moved to ${to} (${errnoCode(error) ?? String(error)}); the team is still joined`,
    )
  }
  return {
    workspaceId: folder.workspaceId,
    ...(record?.slug === undefined ? {} : { slug: record.slug }),
    from: folder.paths.dir,
    to,
  }
}

/** The dry run's lines: one per step, then what stays. */
export function formatMigrationPlan(root: string, plan: MigrationPlan): string[] {
  if (plan.state === "none") return [`nothing to migrate: ${join(root, "host-join.json")} is not there`]
  const head =
    plan.state === "pending"
      ? `would migrate team ${plan.workspaceId ?? "?"} into ${teamPaths(root, plan.workspaceId ?? "?").dir} (the daemon does this at its next start, holding the host lock):`
      : `team ${plan.workspaceId ?? "?"} is migrated; the root's old files are kept until it links once:`
  return [
    head,
    ...plan.steps.map((step) =>
      step.from === undefined
        ? `  ${step.action.padEnd(6)} ${step.to}  (${step.why})`
        : `  ${step.action.padEnd(6)} ${step.from} -> ${step.to}  (${step.why})`,
    ),
  ]
}
