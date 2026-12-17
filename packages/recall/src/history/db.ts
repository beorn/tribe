/**
 * Claude Session database management
 *
 * SQLite database with FTS5 for fast full-text search across Claude Code sessions.
 *
 * Barrel module: re-exports schema and queries. Owns DB lifecycle (open/close).
 */

import { Database, constants } from "bun:sqlite"
import { assertSingleStatement } from "@bearly/sqlite"
import { tryAcquireFlock } from "@bearly/flock"
import * as path from "path"
import * as fs from "fs"
import { pathToFileURL } from "node:url"
import { CURRENT_SCHEMA_VERSION, DB_PATH, initSchema } from "./db-schema.ts"
import { RECALL_INDEX_RUN_TIMEOUT_SEC } from "../lib/staleness.ts"

// Re-export constants from schema
export { CLAUDE_DIR, DB_PATH, PROJECTS_DIR, MAX_CONTENT_SIZE } from "./db-schema.ts"

let dbInstance: Database | null = null
/** The writer admission a migrating getDb took before migrating; this process holds it until closeDb. */
let migrationWriter: Disposable | undefined

function releaseMigrationWriter(): void {
  migrationWriter?.[Symbol.dispose]()
  migrationWriter = undefined
}
let snapshotPath: string | null = null

/** Select the immutable index before CLI dispatch; closing a connection retains this selection. */
export function bindSnapshot(file: string): void {
  const selected = fs.realpathSync(file)
  closeDb()
  snapshotPath = selected
}

export function getSnapshotPath(): string | null {
  return snapshotPath
}

/** How long a statement waits for another connection's SQLite write lock before failing "database is locked". */
export const DB_BUSY_TIMEOUT_MS = 5000

function currentDbPath(): string {
  return process.env.RECALL_DB_PATH?.trim() || DB_PATH
}

function checkPrivateIndex(file: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const name = file + suffix
    const stat = fs.statSync(name, { throwIfNoEntry: false })
    if (!stat) continue
    const mode = stat.mode & 0o777
    if (mode & 0o177) {
      throw new Error(
        `Recall refuses ${name} with mode 0${mode.toString(8).padStart(3, "0")}. Restrict it to 0600 before opening.`,
      )
    }
  }
}

export interface GetDbOptions {
  allowMigration?: boolean
}

export function getDb(options?: GetDbOptions): Database {
  if (dbInstance) return dbInstance

  if (snapshotPath !== null) {
    checkPrivateIndex(snapshotPath)
    for (const suffix of ["-wal", "-journal"]) {
      const sidecar = `${snapshotPath}${suffix}`
      if (fs.existsSync(sidecar)) {
        throw new Error(
          `Recall snapshot ${snapshotPath} has an unfinished transaction sibling: ${sidecar}; checkpoint a separate copy before selecting it`,
        )
      }
    }
    const uri = pathToFileURL(snapshotPath)
    uri.searchParams.set("mode", "ro")
    uri.searchParams.set("immutable", "1")
    const db = new Database(uri.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI)
    try {
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version
      if (version !== CURRENT_SCHEMA_VERSION) {
        throw new Error(
          `Recall snapshot ${snapshotPath} schema version ${version}; expected ${CURRENT_SCHEMA_VERSION}. Snapshot mode never migrates the file`,
        )
      }
    } catch (error) {
      db.close()
      throw error
    }
    dbInstance = db
    return db
  }

  const dbPath = currentDbPath()

  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
    // SQLite derives WAL and SHM permissions from the database. Set its mode at creation,
    // without changing the umask of concurrent work or repairing a pre-existing wide file.
    try {
      fs.closeSync(fs.openSync(dbPath, "wx", 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    checkPrivateIndex(dbPath)
  }

  const db = new Database(dbPath)

  // Enable WAL mode for concurrent access (multiple Claude sessions)
  // WAL allows readers to not block writers and vice versa
  db.run("PRAGMA journal_mode = WAL")
  db.run(assertSingleStatement(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}`))

  try {
    // A migrating open is an index writer: admission first, held until closeDb (CTO 441e80f5).
    if (options?.allowMigration) migrationWriter = acquireIndexWriter(db) ?? undefined
    initSchema(db, { allowMigration: options?.allowMigration })
  } catch (err) {
    releaseMigrationWriter()
    db.close()
    throw err
  }

  dbInstance = db
  return dbInstance
}

/** Internal writer admission shared by the CLI and synchronous compatibility helper. */
export class IndexWriterBusyError extends Error {}

export function acquireIndexWriter(db: Database) {
  if (snapshotPath !== null) {
    throw new Error(`Recall snapshot ${snapshotPath} is immutable; index writes are unavailable`)
  }
  // SQLite's actual file identity includes RECALL_DB_PATH and symlink aliases.
  // In-memory databases cannot be shared by competing CLI processes.
  if (db.filename === ":memory:") return undefined
  if (migrationWriter !== undefined && db === dbInstance) return undefined // held since this connection migrated
  const lockPath = `${fs.realpathSync(db.filename)}.rebuild.lock`
  const lock = tryAcquireFlock(lockPath, { body: JSON.stringify({ startedAt: Date.now() }) })
  if (lock !== null) return lock

  // Read diagnostic age only after the kernel proves another owner. Match
  // the host's run timeout budget so reports cannot hide a stuck lifecycle/manual run.
  let owner: unknown
  try {
    owner = JSON.parse(fs.readFileSync(lockPath, "utf8"))
  } catch (error) {
    throw new Error(`Recall active index writer has unreadable start evidence: ${lockPath}`, { cause: error })
  }
  if (
    typeof owner !== "object" ||
    owner === null ||
    !("startedAt" in owner) ||
    typeof owner.startedAt !== "number" ||
    !Number.isFinite(owner.startedAt)
  ) {
    throw new Error(`Recall active index writer has invalid start evidence: ${lockPath}`)
  }
  const budgetMs = RECALL_INDEX_RUN_TIMEOUT_SEC * 1000
  if (Date.now() - owner.startedAt > budgetMs) {
    throw new Error(
      `Recall index writer exceeded the ${Math.round(RECALL_INDEX_RUN_TIMEOUT_SEC / 60)}m refresh budget for ${db.filename}; inspect the active run before retrying.`,
    )
  }
  throw new IndexWriterBusyError(
    `Recall index already active for ${db.filename}; this request did not rebuild the index. Retry after the active run finishes.`,
  )
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close()
    dbInstance = null
  }
  releaseMigrationWriter()
}

// Re-export schema
export { SCHEMA, MIGRATIONS, runMigrations, initSchema } from "./db-schema.ts"

// Re-export all queries
export {
  // Session operations
  upsertSession,
  updateSessionTitle,
  updateSessionStatus,
  updateSessionTail,
  getSession,
  getSessionByPath,
  // Message operations
  insertMessage,
  // Write operations
  insertWrite,
  // FTS operations
  toFts5Query,
  ftsSearchWithSnippet,
  // Activity queries
  getActiveSessionsInWindow,
  getActivitySummary,
  // Similar query detection
  findSimilarQueries,
  // Index metadata
  setIndexMeta,
  getIndexMeta,
  // Clear tables
  clearTables,
  // Session titles
  findSessionsIndexFiles,
  readSessionTitles,
  getAllSessionTitles,
  refreshSessionTitles,
  getSessionTitle,
  // Unified content
  upsertContent,
  clearContent,
  clearContentByType,
  searchAll,
  // Session context
  getSessionContext,
  containerRootKey,
} from "./db-queries.ts"

// Re-export types
export type {
  MessageSearchOptions,
  ContentSearchOptions,
  MessageSearchHit,
  ContentSearchHit,
  HookMessageSearch,
} from "./db-queries.ts"
