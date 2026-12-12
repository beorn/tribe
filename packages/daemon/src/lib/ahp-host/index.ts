/**
 * #44360: the Tribe daemon as an AHP host for one Hightea team, as a daemon plugin named "ahp-host".
 *
 * Unavailable, by name, until this Tribe has joined (`tribe ahp join` writes the secret and the join record). Once joined,
 * start() builds the host tables, lets each lane register its rows, and keeps one link to the Gateway. Lane 1 registers
 * the rows below; a later lane passes its own registration (e.g. agent-wake@1 and x-hh/agents/list) in
 * `registrations`, on the same tables and the same connection, never a second host.
 *
 * One Tribe per host identity (host-lock.ts): availability takes the host lock in the state folder before it reads any
 * host file, and a daemon that finds it held reads nothing, dials nothing and is inactive, saying AHP_HOST_HELD once.
 * The lock is held while the plugin runs and released on stop (or by the OS when the daemon dies).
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
import { existsSync } from "node:fs"
import { createLogger } from "loggily"
import {
  ALERT_SYNC_INTERVAL_MS,
  type AlertObservationInput,
  type AlertSyncOpenEntry,
  alertObservationKey,
  createEdgeAlertEmitter,
  formatAlertSyncLine,
} from "tribe-wire/lib/alert-observation"
import type { HostTables, ReplyPoster, SeatRoster, SeatWaker } from "./contract.ts"
import type { TribeClientApi, TribePluginApi } from "../plugin-api.ts"
import { resourceNotServed } from "./frames.ts"
import { type HostLinkOptions, realTimers, startHostLink, terminalMeaning } from "./link.ts"
import {
  type AhpHostPaths,
  AhpHostFileError,
  ahpHostPaths,
  ensureInstallationKey,
  readHostSecret,
  readJoinRecord,
  removeStrayHostTemps,
  TRIBE_HOST_SERVER_INFO,
} from "tribe-wire/lib/ahp-host-join"
import { createMcpReplyPoster, mcpDoorUrl, type ReplyFetch } from "./reply-poster.ts"
import { createMcpRoomReader } from "./room-read.ts"
import { createSessionHost, type LongTurn, type SessionHost, tribeSeatWaker } from "./sessions.ts"
import { registerHostLists } from "./host-lists.ts"
import { type HostLock, takeHostLock } from "./host-lock.ts"
import { createHostTables } from "./tables.ts"
import { publishTurnEnder } from "./turn-end.ts"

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

/** The alert observation's labels: one emitter, one subject, a condition per terminal state. */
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

export interface AhpHostPluginOptions {
  readonly paths?: AhpHostPaths
  /** This daemon's socket, written beside the host lock so a refused daemon names who holds the host. */
  readonly socket?: string
  /** Rows to register after lane 1's, in order. */
  readonly registrations?: readonly HostRegistration[]
  /** #40107: an initialize's agentBindings, handed on by the link (seat-lane.ts reconcileBindings). */
  readonly reconcileBindings?: (agentBindings: unknown) => void
  /**
   * #40107: the members the installation proof aliases (seat-lane.ts aliasMembers), read by the link after the bindings
   * on each initialize. Absent: none. Hightea proves a share by its own row and reconnects nobody for a bind, so only an
   * unbind or a seat-file edit moves this set while linked. pmr-1211-J MED 4: such a change is said once by name
   * (AHP_ALIASES_STALE) and the link redials once for it, so the next initialize proves the new set; a set the redial
   * did not prove (or a redial that could not start) raises AHP_ALIASES_STALE on the alert emitter until a proof does.
   */
  readonly aliasMembers?: () => readonly string[]
  readonly onLinkChange?: (up: boolean) => void
  /** Who owns the terminal-state alarms (default @chief, as the GitHub watchlist's incidents). */
  readonly alertOwner?: string
  /** Where alert observation lines go (default stdout, which Hab's supervisor reads). */
  readonly writeAlert?: (line: string) => void
  /** Test seams for the link: timers, jitter, dial, log. */
  readonly link?: Pick<HostLinkOptions, "timers" | "jitter" | "dial" | "log">
  /**
   * Lane 2's seat list, built from the plugin api at start. Absent: no member is a seat, so every createSession is
   * refused AGENT_NOT_MAPPED by name (said once at start). Its `close`, when it has one (the seat file's re-read timer),
   * runs when the plugin stops.
   */
  readonly roster?: (api: TribeClientApi) => SeatRoster & { close?(): void }
  /** Test seams for the session host: the waker (default: an id-only Tribe row), the poster, or its fetch. */
  readonly sessions?: { readonly waker?: SeatWaker; readonly poster?: ReplyPoster; readonly fetch?: ReplyFetch }
}

/** Nobody is a seat: the session host's roster until lane 2's is wired. */
const NO_SEATS: SeatRoster = {
  seats: () => [],
  byMember: () => undefined,
  bySeat: () => undefined,
  wakeOf: () => "unwakable",
  onChange: () => () => {},
}

export interface AhpHostPlugin extends TribePluginApi {
  /** The running session host (finishTurn for the seat's turn-end call), or undefined while stopped. */
  sessions(): SessionHost | undefined
}

const log = createLogger("tribe:ahp-host")
const daemonLog = {
  info: (line: string) => log.info?.(line),
  error: (line: string) => log.error?.(line),
}

/**
 * The daemon's plugin list entry. A Tribe that was never joined (no join record) is off on purpose: no plugin, so the
 * loader's "not available" warning never pages for it, and one info line says how to turn it on. A joined Tribe gets
 * the plugin, whose own NOT_JOINED alarm then names a secret or record that went bad.
 */
export function ahpHostPlugins(options: AhpHostPluginOptions = {}): TribePluginApi[] {
  const paths = options.paths ?? ahpHostPaths()
  if (!existsSync(paths.join)) {
    log.info?.(
      `ahp-host: off, this Tribe has not joined a Hightea team (no ${paths.join}); run \`tribe ahp join\` to join`,
    )
    return []
  }
  return [createAhpHostPlugin({ ...options, paths })]
}

export function createAhpHostPlugin(options: AhpHostPluginOptions = {}): AhpHostPlugin {
  let sessions: SessionHost | undefined
  const paths = options.paths ?? ahpHostPaths()
  const linkLog = options.link?.log ?? daemonLog
  const writeAlert = options.writeAlert ?? ((line: string) => void process.stdout.write(line))
  const edges = createEdgeAlertEmitter(writeAlert)
  /** What this run holds firing, by edge key: the open set each sync row states. */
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
  const alert = (condition: AlertCondition, state: "firing" | "resolved", summary: string) => {
    alerts.emit({
      emitter: AHP_HOST_ALERT_EMITTER,
      subject: AHP_HOST_ALERT_SUBJECT,
      condition,
      state,
      owner: options.alertOwner ?? "@chief",
      summary,
    })
  }
  let lock: HostLock | undefined
  let refusal: string | undefined
  /** Take the host lock (unless held already); a refusal is logged once per refused streak and returned. */
  const lockHost = (): string | undefined => {
    if (lock !== undefined) return undefined
    const taken = takeHostLock(paths.dir, options.socket === undefined ? {} : { socket: options.socket })
    if (!taken.ok) {
      if (refusal !== taken.reason) linkLog.error(`ahp-host: ${taken.reason}`)
      refusal = taken.reason
      return taken.reason
    }
    refusal = undefined
    lock = taken.lock
    return undefined
  }
  const unlockHost = () => {
    const held = lock
    lock = undefined
    try {
      held?.release()
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      linkLog.error(`ahp-host: AHP_HOST_LOCK_FAILED: the host lock's info file could not be removed: ${why}`)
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
  const missing = (): string | undefined => {
    try {
      readHostSecret(paths)
      readJoinRecord(paths)
      alert("AHP_HOST_NOT_JOINED", "resolved", "this Tribe holds a usable host secret and join record")
      return undefined
    } catch (error) {
      if (!(error instanceof AhpHostFileError)) throw error
      alert("AHP_HOST_NOT_JOINED", "firing", `AHP_HOST_NOT_JOINED: ${error.message}`)
      return error.message
    }
  }
  return {
    name: "ahp-host",
    available: () => check(true) === undefined,
    unavailableReason: () => check(false),
    sessions: () => sessions,
    start(api) {
      const held = lockHost()
      if (held !== undefined) throw new Error(held)
      try {
        return startHost(api)
      } catch (error) {
        unlockHost()
        throw error
      }
    },
  }
  /** @cto 8782f679 row 10: the host files' temp copies a write that did not finish left, each said by name. */
  function sweepStrayTemps(): void {
    const stray = removeStrayHostTemps(paths)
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
  function startHost(api: TribeClientApi): () => void {
    sweepStrayTemps()
    const secret = readHostSecret(paths)
    const joined = readJoinRecord(paths)
    const tables = createHostTables()
    let installationKey: KeyObject | undefined
    registerLinkRows(tables)
    if (options.roster === undefined) {
      linkLog.error(
        "ahp-host: AHP_SEAT_UNKNOWN: no seat roster is wired, so every createSession is refused AGENT_NOT_MAPPED",
      )
    }
    const waker = options.sessions?.waker ?? tribeSeatWaker(api)
    // A daemon restart forgot every turn: no ball it left open outlives that (@cto 1cc8d6ae (c)).
    try {
      const left = waker.settleLeftover("AHP_HOST_RESTARTED")
      if (left > 0) {
        linkLog.info(`ahp-host: AHP_HOST_RESTARTED: settled ${String(left)} wake balls a previous run left open`)
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      linkLog.error(`ahp-host: AHP_TURN_BALL_UNSETTLED: the wake balls a previous run left could not be read: ${why}`)
    }
    const roster = options.roster?.(api)
    const host = createSessionHost({
      roster: roster ?? NO_SEATS,
      waker,
      poster:
        options.sessions?.poster ??
        createMcpReplyPoster({
          origin: joined.origin,
          workspaceId: joined.workspaceId,
          ...(options.sessions?.fetch === undefined ? {} : { fetch: options.sessions.fetch }),
        }),
      // #40107: the room read at wake, at the same door with the same fetch seam as the reply post.
      reader: createMcpRoomReader({
        origin: joined.origin,
        workspaceId: joined.workspaceId,
        ...(options.sessions?.fetch === undefined ? {} : { fetch: options.sessions.fetch }),
      }),
      toolsResource: mcpDoorUrl(joined.origin, joined.workspaceId),
      log: linkLog,
      ...(options.link?.timers === undefined ? {} : { timers: options.link.timers }),
      longTurn: (turn, state) => void alerts.emit(longTurnAlert(turn, state, options.alertOwner ?? "@chief")),
    })
    sessions = host
    const withdraw = publishTurnEnder(host)
    host.register(tables)
    // #44621: the relayed list asks (a Tribe host shares no lists).
    registerHostLists(tables, joined.workspaceId)
    for (const register of options.registrations ?? []) register(tables)
    /** The members the last proof aliased, and the differing set already redialed for: one redial per change. */
    let proven: string | undefined
    let redialedFor: string | undefined
    const aliasMembers = () => [...(options.aliasMembers?.() ?? [])]
    const link = startHostLink({
      tables,
      origin: joined.origin,
      workspaceId: joined.workspaceId,
      hostId: joined.hostId,
      secret,
      // Minted on the first initialize that asks, then held: every connect proves with the same key. A file that
      // cannot be read throws by name each time, so the link refuses that initialize and never mints a second key.
      installationKey: () => (installationKey ??= ensureInstallationKey(paths)),
      serverInfo: TRIBE_HOST_SERVER_INFO,
      ...(options.reconcileBindings === undefined ? {} : { reconcileBindings: options.reconcileBindings }),
      agentAliasMembers: () => {
        const members = aliasMembers()
        proven = JSON.stringify(members)
        return members
      },
      onLinkChange: (up) => {
        host.linkChanged(up)
        if (up) {
          alert("AHP_LINK_REVOKED", "resolved", `host ${joined.hostId} is linked`)
          alert("AHP_LINK_REFUSED", "resolved", `host ${joined.hostId} is linked`)
          checkAliases()
        }
        options.onLinkChange?.(up)
      },
      onTerminal: (code, closeCode, reason) => {
        const said = reason === "" ? "" : `: ${reason}`
        alert(
          code,
          "firing",
          `${code}: ${terminalMeaning(closeCode, reason, joined.hostId)} (the Gateway closed host ${joined.hostId} with ${String(closeCode)}${said}); Tribe will not redial`,
        )
      },
      log: linkLog,
      ...(options.link?.timers === undefined ? {} : { timers: options.link.timers }),
      ...(options.link?.jitter === undefined ? {} : { jitter: options.link.jitter }),
      ...(options.link?.dial === undefined ? {} : { dial: options.link.dial }),
    })
    const unwatchAliases = roster?.onChange(() => checkAliases())
    /**
     * Compare the members the seats serve now with the last proof's, while linked. Equal: any stale alert clears. A new
     * set: said once and redialed once. A set already redialed for and still unproven (the redial's initialize asked no
     * proof, or the redial could not start): an alert, never another redial.
     */
    function checkAliases(): void {
      if (proven === undefined || !link.linkUp()) return
      const seen = JSON.stringify(aliasMembers())
      if (seen === proven) {
        // @cto dcca4452: back on the proven set ends the mismatch, so a later move to any set (the one redialed for
        // before included) gets its one fresh redial; the latch only holds within one continuous mismatch.
        redialedFor = undefined
        alert("AHP_ALIASES_STALE", "resolved", `host ${joined.hostId}'s proof aliases the members its seats serve`)
        return
      }
      const stale = `this host's proof aliased members ${proven}, and its seats now serve ${seen} from the seat file`
      const raise = (why: string) =>
        alert(
          "AHP_ALIASES_STALE",
          "firing",
          `AHP_ALIASES_STALE: ${stale}; ${why}, so Hightea reads the computer as incomplete until a connect proves the new set (a Tribe daemon restart reconnects now)`,
        )
      if (seen === redialedFor) {
        raise("the redial for that set did not prove it")
        return
      }
      redialedFor = seen
      linkLog.info(`ahp-host: AHP_ALIASES_STALE: ${stale}; redialing once so the next initialize proves it`)
      try {
        if (!link.redial(`the alias set changed to ${seen}`)) raise("the link could not redial")
      } catch (error) {
        raise(`the redial threw: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // pmr-1211-J MED 1: at start nothing this run knows of is a long turn, so a page a dead run left is cleared here.
    const syncTimers = options.link?.timers ?? realTimers
    let syncTimer: unknown
    const sync = () => {
      syncTimer = undefined
      try {
        syncAlerts()
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error)
        linkLog.error(`ahp-host: AHP_ALERT_SYNC_FAILED: the alert sync row could not be written: ${why}`)
      }
      syncTimer = syncTimers.set(sync, ALERT_SYNC_INTERVAL_MS)
    }
    sync()
    return () => {
      if (syncTimer !== undefined) syncTimers.clear(syncTimer)
      syncTimer = undefined
      unwatchAliases?.()
      withdraw()
      link.stop()
      host.linkChanged(false)
      roster?.close?.()
      sessions = undefined
      unlockHost()
    }
  }
}
