/**
 * #44360: the Tribe daemon as an AHP host for Hightea teams, as a daemon plugin named "ahp-host".
 *
 * Unavailable, by name, until this Tribe has joined a team (`tribe ahp join` writes the team's secret and join record).
 * Once joined, start() runs one team per folder in `teams/<workspaceId>/` (#44572): each with its own host tables, seat
 * lane, session host, reply poster, link and alert subject; the lanes register their rows on that team's tables. One
 * process and one host lock serve them all, and every link proves with the one installation key at the root.
 *
 * #44572 (@cto/hightea 0cba6444): what keeps the teams apart.
 * - A wake is served by the link it came on, from that team's own seat file, and its turn lives in that team's session
 *   host; a seat's turn end goes to the one host that holds its delivery (turn-end.ts), never a default team.
 * - Only the home team's link asserts `originWorkspaceId`; each link aliases only its own seat file's members.
 * - A 4003/4004 stops that team's link alone and fires that team's alert subject (`ahp-host <slug|workspaceId>`).
 * - Wake balls an earlier run left open are settled once per plugin start, before any team starts, never per team: a
 *   team joining later would otherwise settle the live balls of the teams already running.
 * - The folder is rescanned every `rescanMs` (5 s, the seat poll's cadence): a complete new folder starts that team's
 *   link, and a folder moved to `left/` (`tribe ahp leave`) stops it.
 *
 * The one-team layout (the team's files at the root) is migrated into `teams/<workspaceId>/` on the first availability
 * check, holding the lock (ahp-host-layout.ts); its old root files are renamed into `left/` once that team has linked.
 *
 * One Tribe per host identity (host-lock.ts): availability takes the host lock at the root before it reads any host
 * file, and a daemon that finds it held reads nothing, dials nothing and is inactive, saying AHP_HOST_HELD once. The
 * lock is held while the plugin runs and released on stop (or by the OS when the daemon dies).
 *
 * The three terminal states (not joined, revoked 4003, refused 4004) are raised as alert observations through the
 * daemon's existing edge-alert emitter (the path the health and GitHub watchlist plugins use), which Hab turns into an
 * alarm; each clears when the state does. A turn that runs TURN_LONG_MS raises one more on the same emitter, one per
 * turn (AHP_TURN_LONG), cleared when that turn ends (@cto 8782f679 row 5).
 *
 * pmr-1211-J MED 1: an edge alone is lost with the process that held it (a daemon that dies mid-turn never writes its
 * long turn's resolve), so the plugin also states its whole open set as a `state: "sync"` row (#42973) at each start
 * and every ALERT_SYNC_INTERVAL_MS while it runs. Hab clears every tribe-ahp-host alarm such a row leaves out.
 */
import type { KeyObject } from "node:crypto"
import { createLogger } from "loggily"
import {
  ALERT_SYNC_INTERVAL_MS,
  type AlertObservationInput,
  type AlertSyncOpenEntry,
  alertObservationKey,
  createEdgeAlertEmitter,
  formatAlertSyncLine,
} from "tribe-wire/lib/alert-observation"
import { type HostTables, HostRefusal, type ReplyPoster, type SeatRoster, type SeatWaker } from "./contract.ts"
import type { TribeClientApi, TribePluginApi } from "../plugin-api.ts"
import {
  type InstallationSigner,
  installationSigner,
  localAgentId,
  resourceNotServed,
  tribeHostName,
} from "./frames.ts"
import { registerOperation } from "./operations.ts"
import { type PairingDeps, PairingRefusal, Pairings } from "./pairing.ts"
import { type HostLink, type HostLinkOptions, realTimers, startHostLink, terminalMeaning } from "./link.ts"
import {
  type AhpHostJoinRecord,
  AhpHostFileError,
  ahpHostStateDir,
  ensureInstallationKey,
  hasHostState,
  migrateLegacyLayout,
  planMigration,
  readHostSecret,
  readJoinRecord,
  removeStrayHostTemps,
  retireLegacyFiles,
  scanTeams,
  type TeamFolder,
  teamsDir,
  TRIBE_HOST_SERVER_INFO,
} from "tribe-wire/lib/ahp-host-join"
import { createMcpReplyPoster, mcpDoorUrl, type ReplyFetch } from "./reply-poster.ts"
import { createMcpRoomReader } from "./room-read.ts"
import { createSessionHost, type LongTurn, type SessionHost, tribeSeatWaker } from "./sessions.ts"
import { loadTrustedKeys } from "./signed-asks.ts"
import { registerHostLists } from "./host-lists.ts"
import { registerVoiceMint, type VoiceMintPluginOptions } from "./voice-mint.ts"
import {
  answerBrowsers,
  BROWSER_APPROVAL_PENDING_CAPABILITY,
  registerApprovalRows,
  registrationOwner,
} from "./approval.ts"
import { BROWSER_APPROVAL_COMMIT_CAPABILITY, BROWSER_APPROVAL_SIX_CAPABILITY, listWaiting } from "./approval-record.ts"
import { type HostLock, takeHostLock } from "./host-lock.ts"
import { createHostTables } from "./tables.ts"
import { publishTurnEnder } from "./turn-end.ts"
import { createOwnTurnClient, type OwnTurnClient } from "./own-turn.ts"
import { type ChatReaderBindings, publishChatReader } from "./chat-read.ts"

/** Requests carry no workspaceId/hostId in `_meta` (hi-ahp-ext META_ROUTING_IDS_CAPABILITY). */
export const META_ROUTING_IDS = "meta-routing-ids@1"
/** The Gateway sends x-hh/agents/list (not the old x-ahpd name) and turnStarted as an id-less notification. */
export const WAKE_NOTIFICATION = "wake-notification@1"

/** One lane's rows on the host tables. */
export type HostRegistration = (tables: HostTables) => void

/**
 * Lane 1's link rows: the two capabilities the link itself honours, and the services backup pull (`resourceRead`)
 * the Gateway sends after initialize. Its readiness `listSessions` is the session host's (sessions.ts).
 */
export const registerLinkRows: HostRegistration = (tables) => {
  tables.capability({ capability: META_ROUTING_IDS, enabled: () => true })
  tables.capability({ capability: WAKE_NOTIFICATION, enabled: () => true })
  tables.method("resourceRead", (params) => {
    const uri = typeof params === "object" && params !== null ? (params as { uri?: unknown }).uri : undefined
    throw resourceNotServed(typeof uri === "string" ? uri : "(no uri)")
  })
}

/** The alert observation's labels: one emitter; the host-wide subject, and one subject per team (#44572). */
export const AHP_HOST_ALERT_EMITTER = "tribe-ahp-host"
export const AHP_HOST_ALERT_SUBJECT = "ahp-host"
export const AHP_HOST_ALERT_CONDITIONS = [
  "AHP_HOST_NOT_JOINED",
  "AHP_LINK_REVOKED",
  "AHP_LINK_REFUSED",
  // pmr-1211-J MED 4: Hightea holds an alias set the seats no longer serve, and a redial did not prove the new one.
  "AHP_ALIASES_STALE",
] as const
type AlertCondition = (typeof AHP_HOST_ALERT_CONDITIONS)[number]
/** @cto 8782f679 row 5: a turn past TURN_LONG_MS; its subject names the turn, so each long turn is its own alert. */
export const AHP_TURN_LONG = "AHP_TURN_LONG"

/** #44572: a team's name in alerts and log lines: its slug when the join kept one, else its workspace id. */
export function teamLabel(record: Pick<AhpHostJoinRecord, "workspaceId" | "slug">): string {
  return record.slug ?? record.workspaceId
}

/** #44572: one team's alert subject, so a revoke in one team pages for that team alone. */
export function teamAlertSubject(record: Pick<AhpHostJoinRecord, "workspaceId" | "slug">): string {
  return `${AHP_HOST_ALERT_SUBJECT} ${record.workspaceId}`
}

/** The long-turn page for one turn: owned by @chief by default, naming the seat, the turn and its age. */
export function longTurnAlert(turn: LongTurn, state: "firing" | "resolved", owner = "@chief"): AlertObservationInput {
  const minutes = String(Math.floor(turn.ageMs / 60_000))
  return {
    emitter: AHP_HOST_ALERT_EMITTER,
    subject: `turn ${turn.turnId}`,
    condition: AHP_TURN_LONG,
    state,
    owner,
    summary:
      state === "firing"
        ? `${AHP_TURN_LONG}: ${turn.seat} has run Hightea turn ${turn.turnId} (delivery ${turn.deliveryId}) for ${minutes} min; the turn runs on (no cap ends it). Check the seat's pane`
        : `${AHP_TURN_LONG}: ${turn.seat} ended Hightea turn ${turn.turnId} after ${minutes} min`,
    extra: { seat: turn.seat, turn_id: turn.turnId, delivery_id: turn.deliveryId, age_ms: turn.ageMs },
  }
}

/** One team as the plugin starts it: its workspace, its own folder, and its join record. */
export interface TeamInfo {
  readonly workspaceId: string
  readonly dir: string
  readonly record: AhpHostJoinRecord
  /** This installation's alias for a member (frames.ts localAgentId with the one key; condition 4's recomputation). */
  readonly localAgentId: (memberId: string) => string
}

/**
 * #44572: one team's lane 2 (seat-lane.ts seatLane on that team's folder): its roster, rows, bindings and aliases.
 * Every field is that team's own; nothing in it may read another team's folder.
 */
export interface TeamLane {
  /**
   * The team's seat list, built from the plugin api when the team starts. Absent: no member is a seat, so every
   * createSession is refused AGENT_NOT_MAPPED by name (said once at start). Its `close` runs when the team stops.
   */
  readonly roster?: (api: TribeClientApi) => SeatRoster & { close?(): void }
  /** Rows to register on the team's tables after lane 1's, in order. */
  readonly registrations?: readonly HostRegistration[]
  /** #40107: an initialize's agentBindings, handed on by the team's link (seat-lane.ts reconcileBindings). */
  readonly reconcileBindings?: (agentBindings: unknown) => void
  /** The team's Hightea bindings; a seat the seat file does not list reads as its bound member. */
  readonly bindings?: ChatReaderBindings
  /**
   * #40107: the members the installation proof aliases (seat-lane.ts aliasMembers), read by the link after the bindings
   * on each initialize. Absent: none. Hightea proves a share by its own row and reconnects nobody for a bind, so only an
   * unbind or a seat-file edit moves this set while linked. pmr-1211-J MED 4: such a change is said once by name
   * (AHP_ALIASES_STALE) and the link redials once for it, so the next initialize proves the new set; a set the redial
   * did not prove (or a redial that could not start) raises AHP_ALIASES_STALE on the alert emitter until a proof does.
   */
  readonly aliasMembers?: () => readonly string[]
  /** #44895: wire throttled agents-changed@1 notices on this team's link. */
  readonly notifyChanges?: (ctx: { notify(method: string, params: unknown): void; linkUp(): boolean }) => () => void
}

export interface AhpHostPluginOptions {
  /** The host's root folder (default `$XDG_DATA_HOME/tribe/ahp-host`): the key, the lock, `teams/` and `left/`. */
  readonly dir?: string
  /** This daemon's socket, written beside the host lock so a refused daemon names who holds the host. */
  readonly socket?: string
  /** Rows every team registers after lane 1's, before its lane's own. */
  readonly registrations?: readonly HostRegistration[]
  /** #44572: each team's lane 2, built when that team starts (daemon-run.ts: seatLane on the team's folder). */
  readonly lane?: (team: TeamInfo) => TeamLane
  /** Every team link's up/down, with the team's workspace id. */
  readonly onLinkChange?: (up: boolean, workspaceId: string) => void
  /** Who owns the terminal-state alarms (default @chief, as the GitHub watchlist's incidents). */
  readonly alertOwner?: string
  /** Where alert observation lines go (default stdout, which Hab's supervisor reads). */
  readonly writeAlert?: (line: string) => void
  /** Test seams for the links: timers, jitter, dial, log. */
  readonly link?: Pick<HostLinkOptions, "timers" | "jitter" | "dial" | "log">
  /** Test seams for the session hosts: the waker (default: an id-only Tribe row), the poster, or its fetch. */
  readonly sessions?: { readonly waker?: SeatWaker; readonly poster?: ReplyPoster; readonly fetch?: ReplyFetch }
  /** How often `teams/` is rescanned for joined and left teams, in ms (default 5000, the seat poll's). */
  readonly rescanMs?: number
  /** #44572 S3 test seams for the pairing (pairing.ts): its fetch, clock, sleep and machine label. */
  readonly pairing?: Partial<Pick<PairingDeps, "fetch" | "now" | "sleep" | "hostName">>
  /** #44360 (@cto 12281821) test seams for voice mint/close (voice-mint.ts): envFile, fetch, openSocket, endpoints. */
  readonly voice?: VoiceMintPluginOptions
}

/** hi-ahp-ext COMPUTER_PAIRING_CAPABILITY and COMPUTER_PAIRING_OPERATION. */
export const COMPUTER_PAIRING_CAPABILITY = "computer-pairing@1"
export const COMPUTER_PAIRING_OPERATION = "pair"

/** Nobody is a seat: a team's roster until its lane 2 is wired. */
const NO_SEATS: SeatRoster = {
  seats: () => [],
  byMember: () => undefined,
  bySeat: () => undefined,
  wakeOf: () => "unwakable",
  onChange: () => () => {},
}

export interface AhpHostPlugin extends TribePluginApi {
  /**
   * A running team's session host (by workspace id), or, with no id, the only team's while exactly one runs; undefined
   * otherwise. The seat's turn end goes through turn-end.ts's registry, never through this.
   */
  sessions(workspaceId?: string): SessionHost | undefined
  /** The workspace ids of the teams running now, sorted. */
  teams(): readonly string[]
  /** Rescan `teams/` now (the timer does it every rescanMs): start new complete folders, stop removed ones. */
  rescan(): void
  /**
   * #44572 S3 seam: every team this Tribe has joined (a complete folder in teams/, running or not), so a pairing for one
   * is refused before anything is written.
   */
  joinedWorkspaceIds(): ReadonlySet<string>
  /**
   * #44572 S3 seam: the one installation key as a signer, built once (the key never leaves it). Throws by name when the
   * key cannot be read or made, as the link's proof does.
   */
  installation(): InstallationSigner
  /**
   * #44572 S3 seam (pairing's onRegistered): a teams/<ws>/ folder just became complete; start it now instead of at the
   * next rescan. Idempotent: a team already running, or a folder not complete yet, changes nothing; before start the
   * host's own first scan starts it.
   */
  teamRegistered(team: { readonly workspaceId: string }): void
}

const log = createLogger("tribe:ahp-host")
const daemonLog = {
  info: (line: string) => log.info?.(line),
  error: (line: string) => log.error?.(line),
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The daemon's plugin list entry. A Tribe that never joined (no team folder, no one-team record) is off on purpose:
 * no plugin, so the loader's "not available" warning never pages for it, and one info line says how to turn it on. A
 * joined Tribe gets the plugin, whose own NOT_JOINED alarm then names a secret or record that went bad.
 */
export function ahpHostPlugins(options: AhpHostPluginOptions = {}): TribePluginApi[] {
  const dir = options.dir ?? ahpHostStateDir()
  if (!hasHostState(dir)) {
    log.info?.(
      `ahp-host: off, this Tribe has not joined a Hightea team (no ${teamsDir(dir)}); run \`tribe ahp join\` to join`,
    )
    return []
  }
  return [createAhpHostPlugin({ ...options, dir })]
}

interface Team {
  readonly info: TeamInfo
  readonly host: SessionHost
  readonly link: HostLink
  stop(): void
}

export function createAhpHostPlugin(options: AhpHostPluginOptions = {}): AhpHostPlugin {
  const root = options.dir ?? ahpHostStateDir()
  const linkLog = options.link?.log ?? daemonLog
  const owner = options.alertOwner ?? "@chief"
  const writeAlert = options.writeAlert ?? ((line: string) => void process.stdout.write(line))
  const edges = createEdgeAlertEmitter(writeAlert)
  /**
   * pmr-1211-J MED 1: what this run holds firing, by edge key, across every team's subjects: the open set each sync
   * row states (one emitter for the whole host, so one sync row covers every team).
   */
  const firing = new Map<string, AlertSyncOpenEntry>()
  const alerts = {
    emit(input: AlertObservationInput) {
      if (input.state === "firing") {
        firing.set(alertObservationKey(input), [input.subject, input.condition, input.owner ?? "@chief"])
      } else firing.delete(alertObservationKey(input))
      return edges.emit(input)
    },
  }
  const syncAlerts = () =>
    writeAlert(formatAlertSyncLine({ emitter: AHP_HOST_ALERT_EMITTER, open: [...firing.values()] }))
  const alert = (subject: string, condition: AlertCondition, state: "firing" | "resolved", summary: string) => {
    alerts.emit({ emitter: AHP_HOST_ALERT_EMITTER, subject, condition, state, owner, summary })
  }
  const teams = new Map<string, Team>()
  /** Why a team folder would not start, by workspace id: said once per distinct reason, retried each rescan. */
  const refused = new Map<string, string>()
  /** Incomplete entries in teams/ already said, so each is said once. */
  const saidIncomplete = new Map<string, string>()
  /** One installation key for every team: read (or minted) on the first initialize that asks, then held. */
  let installationKey: KeyObject | undefined
  let signer: InstallationSigner | undefined
  let lock: HostLock | undefined
  let lockRefusal: string | undefined
  /** Take the host lock (unless held already); a refusal is logged once per refused streak and returned. */
  const lockHost = (): string | undefined => {
    if (lock !== undefined) return undefined
    const taken = takeHostLock(root, options.socket === undefined ? {} : { socket: options.socket })
    if (!taken.ok) {
      if (lockRefusal !== taken.reason) linkLog.error(`ahp-host: ${taken.reason}`)
      lockRefusal = taken.reason
      return taken.reason
    }
    lockRefusal = undefined
    lock = taken.lock
    return undefined
  }
  const unlockHost = () => {
    const held = lock
    lock = undefined
    try {
      held?.release()
    } catch (error) {
      linkLog.error(
        `ahp-host: AHP_HOST_LOCK_FAILED: the host lock's info file could not be removed: ${describe(error)}`,
      )
    }
  }
  /**
   * Lock first, then the host files. `keep` holds a lock this call took only when the host is usable (available(),
   * which start() follows); unavailableReason() never keeps one, since no start (and no stop) follows it.
   */
  const check = (keep: boolean): string | undefined => {
    const heldBefore = lock !== undefined
    const held = lockHost()
    if (held !== undefined) return held
    const why = missing()
    if (!heldBefore && (why !== undefined || !keep)) unlockHost()
    return why
  }
  /** Holding the lock: move a one-team folder into teams/ (once), each step said by name. */
  const migrate = (): void => {
    if (planMigration(root).state !== "pending") return
    const done = migrateLegacyLayout(root)
    linkLog.info(
      `ahp-host: AHP_HOST_MIGRATED: moved the one-team folder's team ${done.workspaceId ?? "?"} into ${teamsDir(root)}: ${done.steps
        .filter((step) => step.action === "link" || step.action === "write" || step.action === "skip")
        .map((step) => `${step.action} ${step.to}`)
        .join("; ")}; the root's old files stay until that team links`,
    )
  }
  /** A team folder's secret and record, read with every check, or the refusal that names the file. */
  const readTeam = (folder: TeamFolder): { readonly secret: string; readonly record: AhpHostJoinRecord } => {
    const secret = readHostSecret(folder.paths)
    const record = readJoinRecord(folder.paths)
    if (record.workspaceId !== folder.workspaceId) {
      throw new AhpHostFileError(
        "AHP_HOST_JOIN_INVALID",
        folder.paths.join,
        `names workspace ${record.workspaceId}, but sits in the folder of ${folder.workspaceId}; move it back, or leave and join again`,
      )
    }
    return { secret, record }
  }
  const missing = (): string | undefined => {
    try {
      migrate()
      const scan = scanTeams(root)
      let usable = 0
      let first: string | undefined
      for (const folder of scan.teams) {
        try {
          readTeam(folder)
          usable++
        } catch (error) {
          if (!(error instanceof AhpHostFileError)) throw error
          first ??= error.message
          alert(
            teamAlertSubject({ workspaceId: folder.workspaceId }),
            "AHP_HOST_NOT_JOINED",
            "firing",
            `AHP_HOST_NOT_JOINED: ${error.message}`,
          )
        }
      }
      if (usable === 0) {
        const problem =
          scan.incomplete.length === 0
            ? "this Tribe has joined no Hightea team"
            : scan.incomplete.map(({ name, why }) => `${name} ${why}`).join(", ")
        const why =
          first ??
          new AhpHostFileError(
            "AHP_HOST_JOIN_MISSING",
            teamsDir(root),
            `${problem}; run \`tribe ahp join <code> --origin <url> --team <slug>\` once`,
          ).message
        alert(AHP_HOST_ALERT_SUBJECT, "AHP_HOST_NOT_JOINED", "firing", `AHP_HOST_NOT_JOINED: ${why}`)
        return why
      }
      alert(AHP_HOST_ALERT_SUBJECT, "AHP_HOST_NOT_JOINED", "resolved", "this Tribe holds a usable team folder")
      return undefined
    } catch (error) {
      if (!(error instanceof AhpHostFileError)) throw error
      alert(AHP_HOST_ALERT_SUBJECT, "AHP_HOST_NOT_JOINED", "firing", `AHP_HOST_NOT_JOINED: ${error.message}`)
      return error.message
    }
  }
  /** @cto 8782f679 row 10: the host files' temp copies a write that did not finish left, each said by name. */
  function sweepStrayTemps(dir: string): void {
    const stray = removeStrayHostTemps({ dir })
    for (const path of stray.removed) {
      linkLog.info(
        `ahp-host: AHP_HOST_TEMP_REMOVED: removed ${path}, a copy of a host file that a write which did not finish left behind`,
      )
    }
    for (const { path, pid } of stray.kept) {
      linkLog.info(
        `ahp-host: AHP_HOST_TEMP_KEPT: kept ${path}: process ${String(pid)}, which writes it, is still running`,
      )
    }
    for (const { path, why } of stray.failed) {
      linkLog.error(`ahp-host: AHP_HOST_TEMP_UNREMOVED: ${path} ${why}; it may hold a copy of the host secret or key`)
    }
  }
  let api: TribeClientApi | undefined
  let waker: SeatWaker | undefined
  let rescanTimer: ReturnType<typeof setInterval> | undefined
  /**
   * #44572 S3: one pairing custody per Hightea origin (pairing.json records its origin, so each resumes only its own).
   * Made when the first team of that origin starts, which also restores that origin's pending pairs; closed at stop.
   */
  const pairings = new Map<string, Pairings>()
  let alertSyncTimer: unknown
  const runningSessions = (workspaceId?: string): SessionHost | undefined => {
    if (workspaceId !== undefined) return teams.get(workspaceId)?.host
    if (teams.size !== 1) return undefined
    for (const team of teams.values()) return team.host
    return undefined
  }
  const plugin: AhpHostPlugin = {
    name: "ahp-host",
    available: () => check(true) === undefined,
    unavailableReason: () => check(false),
    sessions: runningSessions,
    teams: () => [...teams.keys()].sort(),
    rescan: () => sync(),
    joinedWorkspaceIds: () => new Set([...teams.keys(), ...scanTeams(root).teams.map((folder) => folder.workspaceId)]),
    installation: () => (signer ??= installationSigner((installationKey ??= ensureInstallationKey({ dir: root })))),
    teamRegistered: ({ workspaceId }) => {
      if (teams.has(workspaceId)) return
      linkLog.info(`ahp-host: team ${workspaceId} registered; starting its folder now`)
      sync()
    },
    start(startApi) {
      const held = lockHost()
      if (held !== undefined) throw new Error(held)
      try {
        return startHost(startApi)
      } catch (error) {
        unlockHost()
        throw error
      }
    },
  }
  return plugin

  function startHost(startApi: TribeClientApi): () => void {
    api = startApi
    migrate()
    sweepStrayTemps(root)
    const seatWaker = options.sessions?.waker ?? tribeSeatWaker(startApi)
    waker = seatWaker
    // A daemon restart forgot every turn: no ball it left open outlives that (@cto 1cc8d6ae (c)). Once per start, before
    // any team runs (#44572): a team that joins later must never settle the live balls of the teams already running.
    try {
      const left = seatWaker.settleLeftover("AHP_HOST_RESTARTED")
      if (left > 0) {
        linkLog.info(`ahp-host: AHP_HOST_RESTARTED: settled ${String(left)} wake balls a previous run left open`)
      }
    } catch (error) {
      linkLog.error(
        `ahp-host: AHP_TURN_BALL_UNSETTLED: the wake balls a previous run left could not be read: ${describe(error)}`,
      )
    }
    sync()
    // pmr-1211-J MED 1: the whole open set (every team's subjects) at start and every ALERT_SYNC_INTERVAL_MS. At start
    // nothing this run knows of is a long turn, so a page a dead run left is cleared here.
    const syncTimers = options.link?.timers ?? realTimers
    const syncNow = () => {
      alertSyncTimer = undefined
      try {
        syncAlerts()
      } catch (error) {
        linkLog.error(`ahp-host: AHP_ALERT_SYNC_FAILED: the alert sync row could not be written: ${describe(error)}`)
      }
      alertSyncTimer = syncTimers.set(syncNow, ALERT_SYNC_INTERVAL_MS)
    }
    syncNow()
    rescanTimer = setInterval(() => {
      try {
        sync()
      } catch (error) {
        // A timer callback outside any caught chain: never a throw into the daemon.
        linkLog.error(`ahp-host: AHP_TEAM_SCAN_FAILED: the rescan of ${teamsDir(root)} threw: ${describe(error)}`)
      }
    }, options.rescanMs ?? 5_000)
    ;(rescanTimer as { unref?: () => void }).unref?.()
    return () => {
      if (rescanTimer !== undefined) clearInterval(rescanTimer)
      rescanTimer = undefined
      if (alertSyncTimer !== undefined) syncTimers.clear(alertSyncTimer)
      alertSyncTimer = undefined
      for (const custody of pairings.values()) custody.close()
      pairings.clear()
      for (const workspaceId of teams.keys()) stopTeam(workspaceId, "the host stopped")
      api = undefined
      waker = undefined
      unlockHost()
    }
  }

  /** Start every complete team folder not running; stop every running team whose folder left teams/. */
  function sync(): void {
    if (api === undefined || waker === undefined) return
    let scan: ReturnType<typeof scanTeams>
    try {
      scan = scanTeams(root)
    } catch (error) {
      linkLog.error(`ahp-host: AHP_TEAM_SCAN_FAILED: ${describe(error)}; the running teams stay as they are`)
      return
    }
    const present = new Set(scan.teams.map((folder) => folder.workspaceId))
    for (const workspaceId of teams.keys()) {
      if (!present.has(workspaceId)) stopTeam(workspaceId, `its folder left ${teamsDir(root)} (tribe ahp leave)`, true)
    }
    // A folder that would not start and is gone now (left) pages no more.
    for (const workspaceId of refused.keys()) {
      if (present.has(workspaceId)) continue
      refused.delete(workspaceId)
      clearTeamAlerts([teamAlertSubject({ workspaceId })], "its folder left teams/")
    }
    for (const { name, why } of scan.incomplete) {
      if (saidIncomplete.get(name) === why) continue
      saidIncomplete.set(name, why)
      linkLog.error(`ahp-host: AHP_TEAM_INCOMPLETE: ${teamsDir(root)}/${name} ${why}; it is not started`)
    }
    for (const folder of scan.teams) {
      if (teams.has(folder.workspaceId)) continue
      try {
        startTeam(folder)
        refused.delete(folder.workspaceId)
      } catch (error) {
        const why = describe(error)
        if (refused.get(folder.workspaceId) === why) continue
        refused.set(folder.workspaceId, why)
        linkLog.error(`ahp-host: AHP_HOST_NOT_JOINED: team ${folder.workspaceId} is not started: ${why}`)
        alert(
          teamAlertSubject({ workspaceId: folder.workspaceId }),
          "AHP_HOST_NOT_JOINED",
          "firing",
          `AHP_HOST_NOT_JOINED: ${why}`,
        )
      }
    }
  }

  /** A team this host no longer serves (left) keeps no alarm: each condition on its subjects resolves. */
  function clearTeamAlerts(subjects: readonly string[], why: string): void {
    for (const subject of new Set(subjects)) {
      for (const condition of AHP_HOST_ALERT_CONDITIONS) alert(subject, condition, "resolved", `${subject}: ${why}`)
    }
  }

  function stopTeam(workspaceId: string, why: string, left = false): void {
    const team = teams.get(workspaceId)
    if (team === undefined) return
    teams.delete(workspaceId)
    team.stop()
    if (left) {
      clearTeamAlerts([teamAlertSubject({ workspaceId })], "this Tribe left the team")
    }
    linkLog.info(
      `ahp-host: AHP_TEAM_STOPPED: team ${teamLabel(team.info.record)} (${workspaceId}) stopped: ${why}; every other team's link is untouched`,
    )
  }

  function startTeam(folder: TeamFolder): void {
    if (api === undefined || waker === undefined) throw new Error("the host is not started")
    sweepStrayTemps(folder.paths.dir)
    const { secret, record } = readTeam(folder)
    const info: TeamInfo = {
      workspaceId: record.workspaceId,
      dir: folder.paths.dir,
      record,
      localAgentId: (memberId) => localAgentId((installationKey ??= ensureInstallationKey({ dir: root })), memberId),
    }
    const label = teamLabel(record)
    const subject = teamAlertSubject(record)
    // Every line this team says names it: several teams share one daemon log.
    const teamLog = {
      info: (line: string) => linkLog.info(`${line} [team ${record.workspaceId}]`),
      error: (line: string) => linkLog.error(`${line} [team ${record.workspaceId}]`),
    }
    alert(subject, "AHP_HOST_NOT_JOINED", "resolved", `team ${label} holds a usable host secret and join record`)
    const tables = createHostTables()
    registerLinkRows(tables)
    const lane = options.lane?.(info)
    if (lane?.roster === undefined) {
      teamLog.error(
        "ahp-host: AHP_SEAT_UNKNOWN: no seat roster is wired, so every createSession is refused AGENT_NOT_MAPPED",
      )
    }
    const roster = lane?.roster?.(api)
    let withdraw: (() => void) | undefined
    let withdrawChatRead: (() => void) | undefined
    let ownTurn: OwnTurnClient | undefined
    let link: HostLink | undefined
    let unwatchAliases: (() => void) | undefined
    let unwatchAgents: (() => void) | undefined
    let voiceMint: { close(): void } | undefined
    let followUps: ReturnType<typeof setTimeout>[] = []
    const cleanup = () => {
      for (const timer of followUps) clearTimeout(timer)
      unwatchAgents?.()
      unwatchAliases?.()
      withdrawChatRead?.()
      withdraw?.()
      voiceMint?.close()
      ownTurn?.dropAll()
      link?.stop()
      host.linkChanged(false)
      roster?.close?.()
    }
    let generation = 0
    let answering = false
    let again = false
    const answer = async () => {
      if (!link?.linkUp()) return
      if (answering) {
        again = true
        return
      }
      answering = true
      do {
        again = false
        const current = generation
        let owner: ReturnType<typeof registrationOwner> | undefined
        try {
          const lines = await answerBrowsers(folder.paths.dir, link, async () => {
            const { accountId } = await (owner ??= registrationOwner(record, secret))
            if (current !== generation || !link?.linkUp()) throw new Error("host link changed during owner read")
            return accountId
          })
          for (const line of lines) teamLog.info(`ahp-host: ${line}`)
        } catch (error) {
          teamLog.error(`ahp-host: APPROVAL_LIST_FAILED: ${(error as Error).message}`)
        }
      } while (again && link.linkUp())
      answering = false
    }
    const answerWaitingSoon = () => {
      if (!link?.linkUp()) return false
      void answer()
      for (const timer of followUps) clearTimeout(timer)
      followUps = [3000, 15000].map((delay) => setTimeout(() => void answer(), delay))
      for (const timer of followUps) timer.unref?.()
      return true
    }
    const host = createSessionHost({
      roster: roster ?? NO_SEATS,
      waker,
      // This team's own door: a reply is posted to the team whose wake it answers, under that turn's token.
      poster:
        options.sessions?.poster ??
        createMcpReplyPoster({
          origin: record.origin,
          workspaceId: record.workspaceId,
          installation: plugin.installation,
          ...(options.sessions?.fetch === undefined ? {} : { fetch: options.sessions.fetch }),
        }),
      // #40107: the room read at wake, at this team's door with the same fetch seam as the reply post.
      reader: createMcpRoomReader({
        origin: record.origin,
        workspaceId: record.workspaceId,
        ...(options.sessions?.fetch === undefined ? {} : { fetch: options.sessions.fetch }),
      }),
      toolsResource: mcpDoorUrl(record.origin, record.workspaceId),
      // #45361: signed wakes are verified against the keys this host's owner approved in its team folder.
      workspaceId: record.workspaceId,
      trustedKeys: () => loadTrustedKeys(folder.paths.dir),
      ownerMember: async () => (await registrationOwner(record, secret)).memberId,
      untrusted: answerWaitingSoon,
      log: teamLog,
      ...(options.link?.timers === undefined ? {} : { timers: options.link.timers }),
      longTurn: (turn, state) => void alerts.emit(longTurnAlert(turn, state, owner)),
    })
    try {
      withdraw = publishTurnEnder(host)
      host.register(tables)
      // #44621: the relayed list asks (a Tribe host shares no lists), answered for this team's workspace.
      registerHostLists(tables, record.workspaceId)
      registerApprovalRows(tables, {
        dir: folder.paths.dir,
        workspaceId: record.workspaceId,
        hostId: record.hostId,
        pending: answerWaitingSoon,
        waiting: () => (link === undefined ? Promise.reject(new Error("the link isn't up")) : listWaiting(link)),
      })
      tables.capability({ capability: BROWSER_APPROVAL_PENDING_CAPABILITY, enabled: () => true })
      tables.capability({ capability: BROWSER_APPROVAL_COMMIT_CAPABILITY, enabled: () => true })
      tables.capability({ capability: BROWSER_APPROVAL_SIX_CAPABILITY, enabled: () => true })
      // #44360 (@cto 12281821): voice session mint and close for calls to this team's mapped seats.
      voiceMint = registerVoiceMint(tables, {
        workspaceId: record.workspaceId,
        roster: roster ?? NO_SEATS,
        log: teamLog,
        ...options.voice,
      })
      for (const register of options.registrations ?? []) register(tables)
      for (const register of lane?.registrations ?? []) register(tables)
      // #44572 S3 (computer-pairing@1): a pair op on this team's link pairs another team of this origin. Refusals answer
      // by the pairing's own code; the Gateway reads {status: "accepted"} (gateway.ts #relayWorkspacePairing).
      tables.capability({ capability: COMPUTER_PAIRING_CAPABILITY, enabled: () => true })
      const custody = pairingsFor(record.origin, record.workspaceId, teamLog)
      registerOperation(tables, COMPUTER_PAIRING_OPERATION, async (params) => {
        const input = typeof params === "object" && params !== null ? (params as { input?: unknown }).input : undefined
        try {
          await custody.accept(input)
        } catch (error) {
          if (error instanceof PairingRefusal) throw new HostRefusal(error.code, error.message)
          throw error
        }
        teamLog.info(`ahp-host: team ${label} accepted a pair; the new team starts once Hightea registers it`)
        return { status: "accepted" }
      })
      /** The members the last proof aliased, and the differing set already redialed for: one redial per change. */
      let proven: string | undefined
      let redialedFor: string | undefined
      let retired = false
      const aliasMembers = () => [...(lane?.aliasMembers?.() ?? [])]
      const teamLink = startHostLink({
        tables,
        origin: record.origin,
        workspaceId: record.workspaceId,
        hostId: record.hostId,
        secret,
        // One key for every team, minted on the first initialize that asks, then held: every connect of every team
        // proves with it. A file that cannot be read throws by name each time, so the link refuses that initialize and
        // never mints a second key.
        installationKey: () => (installationKey ??= ensureInstallationKey({ dir: root })),
        // One home per origin: only its link asserts the origin (@cto/hightea condition 2).
        assertOrigin: record.home === true,
        serverInfo: TRIBE_HOST_SERVER_INFO,
        ...(lane?.reconcileBindings === undefined ? {} : { reconcileBindings: lane.reconcileBindings }),
        agentAliasMembers: () => {
          const members = aliasMembers()
          proven = JSON.stringify(members)
          return members
        },
        onLinkChange: (up) => {
          generation++
          host.linkChanged(up)
          if (!up) ownTurn?.dropAll()
          if (up) {
            alert(subject, "AHP_LINK_REVOKED", "resolved", `team ${label}: host ${record.hostId} is linked`)
            alert(subject, "AHP_LINK_REFUSED", "resolved", `team ${label}: host ${record.hostId} is linked`)
            if (!retired) {
              retired = true
              retireLegacy(record.workspaceId, teamLog)
            }
            checkAliases()
          }
          options.onLinkChange?.(up, record.workspaceId)
        },
        onTerminal: (code, closeCode, reason) => {
          const said = reason === "" ? "" : `: ${reason}`
          alert(
            subject,
            code,
            "firing",
            `${code}: team ${label}: ${terminalMeaning(closeCode, reason, record.hostId)} (the Gateway closed host ${record.hostId} with ${String(closeCode)}${said}); Tribe will not redial this team's link, and every other team's link stays up`,
          )
        },
        log: teamLog,
        ...(options.link?.timers === undefined ? {} : { timers: options.link.timers }),
        ...(options.link?.jitter === undefined ? {} : { jitter: options.link.jitter }),
        ...(options.link?.dial === undefined ? {} : { dial: options.link.dial }),
      })
      link = teamLink
      ownTurn = createOwnTurnClient({
        workspaceId: record.workspaceId,
        requester: teamLink,
        log: teamLog,
        ...(options.link?.timers === undefined ? {} : { timers: options.link.timers }),
      })
      const readerBindings = lane?.bindings
      withdrawChatRead = publishChatReader({
        workspaceId: record.workspaceId,
        ...(record.slug === undefined ? {} : { slug: record.slug }),
        label,
        roster: roster ?? NO_SEATS,
        ...(readerBindings === undefined ? {} : { bindings: readerBindings }),
        linkUp: () => teamLink.linkUp(),
        ownTurn,
        doorUrl: mcpDoorUrl(record.origin, record.workspaceId),
        ...(options.sessions?.fetch === undefined ? {} : { fetch: options.sessions.fetch }),
      })
      unwatchAliases = roster?.onChange(() => checkAliases())
      unwatchAgents = lane?.notifyChanges?.({
        notify: (method, params) => {
          teamLink.notify(method, params)
        },
        linkUp: () => teamLink.linkUp(),
      })
      /**
       * pmr-1211-J MED 4, per team: compare the members this team's seats serve now with this link's last proof, while
       * linked. Equal: this team's stale alert clears. A new set: said once and this team's link redials once (no other
       * team's link moves). A set already redialed for and still unproven: an alert on this team's subject, never another
       * redial.
       */
      function checkAliases(): void {
        if (proven === undefined || !teamLink.linkUp()) return
        const seen = JSON.stringify(aliasMembers())
        if (seen === proven) {
          // Once the proof matches, the next mismatch gets a fresh redial even if the same set returns.
          redialedFor = undefined
          alert(
            subject,
            "AHP_ALIASES_STALE",
            "resolved",
            `team ${label}: host ${record.hostId}'s proof aliases the members its seats serve`,
          )
          return
        }
        const stale = `team ${label}: this host's proof aliased members ${proven}, and its seats now serve ${seen} from the seat file`
        const raise = (why: string) =>
          alert(
            subject,
            "AHP_ALIASES_STALE",
            "firing",
            `AHP_ALIASES_STALE: ${stale}; ${why}, so Hightea reads the computer as incomplete in this team until a connect proves the new set (a Tribe daemon restart reconnects now)`,
          )
        if (seen === redialedFor) {
          raise("the redial for that set did not prove it")
          return
        }
        redialedFor = seen
        teamLog.info(
          `ahp-host: AHP_ALIASES_STALE: ${stale}; redialing this team's link once so the next initialize proves it`,
        )
        try {
          if (!teamLink.redial(`the alias set changed to ${seen}`)) raise("the link could not redial")
        } catch (error) {
          raise(`the redial threw: ${describe(error)}`)
        }
      }
    } catch (error) {
      cleanup()
      throw error
    }
    teams.set(record.workspaceId, { info, host, link, stop: cleanup })
    teamLog.info(
      `ahp-host: AHP_TEAM_STARTED: team ${label} (${record.workspaceId}) at ${record.origin} as host ${record.hostId}${record.home === true ? ", home team" : ""}`,
    )
  }

  /** The pairing custody for `origin`, made (and its pending pairs restored) on first use. */
  function pairingsFor(
    origin: string,
    receivingWorkspaceId: string,
    teamLog: { info(line: string): void; error(line: string): void },
  ): Pairings {
    const held = pairings.get(origin)
    if (held !== undefined) return held
    const custody = new Pairings({
      origin,
      receivingWorkspaceId,
      joinedWorkspaceIds: () => plugin.joinedWorkspaceIds(),
      installation: plugin.installation(),
      teamsDir: teamsDir(root),
      hostName: options.pairing?.hostName ?? tribeHostName()?.name ?? "This host",
      pluginVersion: TRIBE_HOST_SERVER_INFO.version,
      ahpdVersion: TRIBE_HOST_SERVER_INFO.version,
      ...(options.pairing?.fetch === undefined ? {} : { fetch: options.pairing.fetch }),
      ...(options.pairing?.now === undefined ? {} : { now: options.pairing.now }),
      ...(options.pairing?.sleep === undefined ? {} : { sleep: options.pairing.sleep }),
      log: {
        info: (line) => teamLog.info(line),
        warn: (line) => teamLog.error(line),
        error: (line) => teamLog.error(line),
      },
      onRegistered: (team) => plugin.teamRegistered(team),
    })
    pairings.set(origin, custody)
    try {
      custody.restore()
    } catch (error) {
      teamLog.error(
        `ahp-host: COMPUTER_PAIRING_REGISTRATION_FAILED: the pending pairs in ${teamsDir(root)} could not be restored: ${describe(error)}`,
      )
    }
    return custody
  }

  /** Condition 6: the migrated team has linked from its new folder, so the root's old files move into left/. */
  function retireLegacy(workspaceId: string, teamLog: { info(line: string): void; error(line: string): void }): void {
    try {
      const moved = retireLegacyFiles(root, workspaceId)
      if (moved.length > 0) {
        teamLog.info(
          `ahp-host: AHP_HOST_LEGACY_RETIRED: the team linked from its own folder, so the one-team layout's old names are gone (one name per secret): ${moved.map((move) => (move.action === "unlinked" ? `${move.from} unlinked (its file keeps one name, ${move.to})` : `${move.from} -> ${move.to}`)).join("; ")}`,
        )
      }
    } catch (error) {
      teamLog.error(
        `ahp-host: AHP_HOST_MIGRATION_FAILED: the one-team layout's old names could not be retired: ${describe(error)}; they stay at the root, and the team runs from its own folder`,
      )
    }
  }
}
