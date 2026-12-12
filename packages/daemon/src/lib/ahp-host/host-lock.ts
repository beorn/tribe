/**
 * #44360: one Tribe per host identity. The host's state folder names the host (its secret, join record and installation
 * key), so two daemons that read the same folder would both dial as that host and replace each other's link (the
 * Gateway closes the older one 4000 "replaced"). The per-socket fence does not cover this: a test daemon on its own
 * socket but the runner's real HOME read the real host files.
 *
 * The lock is one the OS frees when the process dies (@cto/hightea): an SQLite file `host.lock.db` in the state folder,
 * opened with `locking_mode=EXCLUSIVE` and held in an open `BEGIN EXCLUSIVE` for the plugin's life (fcntl locks
 * underneath). A second taker reads SQLITE_BUSY at once (busy timeout 0). Closing the connection releases it; a crash
 * releases it with the process.
 *
 * Who holds it is written beside it in `host.lock.json` (information only, never the lock): the holder's database stays
 * locked, so a refuser could not read it there. A crashed holder's info file stays until the next holder replaces it.
 */
import { Database } from "bun:sqlite"
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface HostLockHolder {
  readonly pid: number
  readonly socket?: string
  readonly startedAt: string
}

export interface HostLock {
  /** Close the connection (the OS lock goes with it) and remove the info file while it still names us. */
  release(): void
}

export type HostLockResult =
  | { readonly ok: true; readonly lock: HostLock }
  | { readonly ok: false; readonly code: "AHP_HOST_HELD" | "AHP_HOST_LOCK_FAILED"; readonly reason: string }

export function hostLockPaths(dir: string): { readonly db: string; readonly info: string } {
  return { db: join(dir, "host.lock.db"), info: join(dir, "host.lock.json") }
}

/** The holder the info file names, or why it names none (missing, unreadable, or not a holder record). */
function readHolder(path: string): HostLockHolder | string {
  let parsed: Partial<HostLockHolder>
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<HostLockHolder>
  } catch (error) {
    return `${path} could not be read (${errorCode(error) ?? (error instanceof Error ? error.message : String(error))})`
  }
  if (typeof parsed.pid !== "number" || typeof parsed.startedAt !== "string") {
    return `${path} does not hold {pid, startedAt, socket?}`
  }
  return {
    pid: parsed.pid,
    startedAt: parsed.startedAt,
    ...(typeof parsed.socket === "string" ? { socket: parsed.socket } : {}),
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined
}

/** One try at the lock: the open connection holding it, or the throw (SQLITE_BUSY when someone holds it). */
function lockOnce(path: string): Database {
  const db = new Database(path, { create: true })
  try {
    db.run("PRAGMA busy_timeout=0")
    db.run("PRAGMA locking_mode=EXCLUSIVE")
    db.run("BEGIN EXCLUSIVE")
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/**
 * Two takers that start together can both read BUSY: each holds SQLite's shared lock for a moment on the way to the
 * exclusive one, and with no busy wait each sees the other's. A holder keeps the lock for its life, so a few short,
 * jittered retries let one of two racers win and delay a true refusal by at most ~0.2s.
 */
const LOCK_TRIES = 5

/**
 * Take the host lock in `dir`, or say by name why not. Nothing else in the folder is read or created first, so a
 * refused daemon never touches the host's secret, join record or installation key.
 */
export function takeHostLock(dir: string, holder: { readonly socket?: string } = {}): HostLockResult {
  const paths = hostLockPaths(dir)
  let db: Database | undefined
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Created 0600 before SQLite opens it, so the lock file never starts wider than the host's other files.
    closeSync(openSync(paths.db, "a", 0o600))
    chmodSync(paths.db, 0o600)
    for (let attempt = 1; db === undefined; attempt++) {
      try {
        db = lockOnce(paths.db)
      } catch (error) {
        if (errorCode(error) !== "SQLITE_BUSY" || attempt >= LOCK_TRIES) throw error
        Bun.sleepSync(10 + Math.floor(Math.random() * 40))
      }
    }
  } catch (error) {
    if (errorCode(error) === "SQLITE_BUSY") {
      const held = readHolder(paths.info)
      const who =
        typeof held === "string"
          ? `holder unknown: ${held}`
          : `pid ${String(held.pid)}, socket ${held.socket ?? "(not named)"}`
      return {
        ok: false,
        code: "AHP_HOST_HELD",
        reason: `AHP_HOST_HELD: another Tribe (${who}) is this host; this daemon serves no Hightea host`,
      }
    }
    const why = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      code: "AHP_HOST_LOCK_FAILED",
      reason: `AHP_HOST_LOCK_FAILED: ${paths.db} could not be locked (${why}); this daemon serves no Hightea host`,
    }
  }
  const mine: HostLockHolder = {
    pid: process.pid,
    ...(holder.socket === undefined ? {} : { socket: holder.socket }),
    startedAt: new Date().toISOString(),
  }
  const temp = `${paths.info}.${String(process.pid)}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(mine)}\n`, { mode: 0o600 })
    renameSync(temp, paths.info)
  } catch (error) {
    db.close()
    const why = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      code: "AHP_HOST_LOCK_FAILED",
      reason: `AHP_HOST_LOCK_FAILED: ${paths.info} could not be written (${why}); this daemon serves no Hightea host`,
    }
  }
  const held = db
  let released = false
  return {
    ok: true,
    lock: {
      release() {
        if (released) return
        released = true
        // Before the close: once the lock is free, the info file may be the next holder's.
        let failure: unknown
        const named = readHolder(paths.info)
        if (typeof named !== "string" && named.pid === process.pid) {
          try {
            unlinkSync(paths.info)
          } catch (error) {
            if (errorCode(error) !== "ENOENT") failure = error
          }
        }
        held.close()
        if (failure !== undefined) throw failure
      },
    },
  }
}
