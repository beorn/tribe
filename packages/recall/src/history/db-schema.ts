/* oxlint-disable typescript/no-deprecated */
/**
 * Database schema, migrations, initialization, and path constants.
 */

import { Database } from "bun:sqlite"
import { assertSingleStatement } from "@bearly/sqlite"
import * as path from "path"
import * as os from "os"
import * as fs from "node:fs"

export const CLAUDE_DIR = path.join(os.homedir(), ".claude")
export const DB_PATH = process.env.RECALL_DB_PATH?.trim() || path.join(CLAUDE_DIR, "session-index.db")
export const PROJECTS_DIR = path.join(CLAUDE_DIR, "projects")
export const MAX_CONTENT_SIZE = 1024 * 1024 // 1MB - store content for files smaller than this

// Schema includes:
// 1. Original writes table (backwards compatible)
// 2. New sessions table for session metadata
// 3. New messages table for all message types
// 4. FTS5 virtual table for fast full-text search
/**
 * `duplicate_of` means "this row is a copy of line N in its session". This value is a uuid copy whose line is not known:
 * lines start at 1, so `d.duplicate_of = m.line` never matches it and a flagged row never answers duplicate_line.
 */
export const UUID_COPY_FLAG = 0

/** The one copy rule: of the rows sharing a uuid, the root session's wins, then the lowest id. */
export function uuidWinnerSql(uuid: string): string {
  return `(SELECT m2.id FROM messages m2 JOIN sessions s2 ON m2.session_id = s2.id WHERE m2.uuid = ${uuid}
    ORDER BY CASE WHEN s2.parent_session_id IS NULL THEN 0 ELSE 1 END, m2.id ASC LIMIT 1)`
}

const uuidCopyValueSql = (uuid: string) =>
  `CASE WHEN messages.id = ${uuidWinnerSql(uuid)} THEN NULL ELSE ${UUID_COPY_FLAG} END`
/** Writes only NULL or the flag, only on rows holding one of those, so a Codex line number is never touched. */
const flagUuidCopiesSql = (where: string, uuid: string) => `UPDATE messages SET duplicate_of = ${uuidCopyValueSql(uuid)}
    WHERE ${where}
      AND (messages.duplicate_of IS NULL OR messages.duplicate_of = ${UUID_COPY_FLAG})
      AND messages.duplicate_of IS NOT ${uuidCopyValueSql(uuid)};`
const flagSessionCopiesSql = (session: string) =>
  flagUuidCopiesSql(
    `uuid IN (SELECT uuid FROM messages WHERE session_id = ${session} AND uuid IS NOT NULL)`,
    "messages.uuid",
  )

/** Keeps the flag true on every event that moves the winner. A session row can arrive after its messages (indexer.ts). */
export const UUID_COPY_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS messages_copy_ai AFTER INSERT ON messages WHEN new.uuid IS NOT NULL BEGIN
    ${flagUuidCopiesSql("uuid = new.uuid", "new.uuid")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS messages_copy_ad AFTER DELETE ON messages WHEN old.uuid IS NOT NULL BEGIN
    ${flagUuidCopiesSql("uuid = old.uuid", "old.uuid")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS sessions_copy_ai AFTER INSERT ON sessions BEGIN
    ${flagSessionCopiesSql("new.id")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS sessions_copy_au AFTER UPDATE OF parent_session_id ON sessions WHEN old.parent_session_id IS NOT new.parent_session_id BEGIN
    ${flagSessionCopiesSql("new.id")}
  END`,
]

/** Only the columns the index holds: a flag write costs no FTS delete and insert. */
const MESSAGES_AU_BODY = `AFTER UPDATE OF content, tool_name, file_paths ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content, tool_name, file_paths)
  VALUES ('delete', old.id, old.content, old.tool_name, old.file_paths);
  INSERT INTO messages_fts(rowid, content, tool_name, file_paths)
  VALUES (new.id, new.content, new.tool_name, new.file_paths);
END;`

/** The unified content table, one statement shared by SCHEMA and migration v10 (#41851). */
const CONTENT_TABLE = `
-- Unified content table for searching everything
CREATE TABLE IF NOT EXISTS content (
  id INTEGER PRIMARY KEY,
  content_type TEXT NOT NULL,  -- project knowledge type
  source_id TEXT NOT NULL,     -- source identifier within that type
  project_path TEXT,
  title TEXT,
  content TEXT NOT NULL,
  timestamp INTEGER NOT NULL
);`

export const SCHEMA: readonly string[] = [
  `
-- Original writes table (backwards compatible)
CREATE TABLE IF NOT EXISTS writes (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  session_file TEXT NOT NULL,
  tool_use_id TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  file_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content_size INTEGER NOT NULL,
  content TEXT
);`,
  `
CREATE INDEX IF NOT EXISTS idx_writes_path ON writes(file_path);`,
  `CREATE INDEX IF NOT EXISTS idx_writes_timestamp ON writes(timestamp);`,
  `CREATE INDEX IF NOT EXISTS idx_writes_session ON writes(session_id);`,
  `CREATE INDEX IF NOT EXISTS idx_writes_hash ON writes(content_hash);`,
  `
-- Session metadata
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_path TEXT NOT NULL,
  jsonl_path TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  message_count INTEGER DEFAULT 0,
  title TEXT,
  status TEXT,
  size_bytes INTEGER,
  mtime_ms REAL,
  last_event_at_ms REAL,
  failure_reason TEXT,
  failure_time INTEGER,
  shrink_old_count INTEGER,
  shrink_new_count INTEGER,
  parent_session_id TEXT,
  agent_id TEXT,
  cwd TEXT,
  tail_offset INTEGER DEFAULT 0,
  head_fingerprint TEXT,
  tail_fingerprint TEXT
);`,
  `
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_path);`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);`,
  `
-- All messages (user, assistant, tool_use, tool_result, etc.)
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  uuid TEXT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  type TEXT NOT NULL,
  content TEXT,
  tool_name TEXT,
  file_paths TEXT,
  timestamp INTEGER NOT NULL,
  duplicate_of INTEGER,
  line INTEGER,
  UNIQUE(session_id, uuid)
);`,
  `
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);`,
  `CREATE INDEX IF NOT EXISTS idx_messages_type ON messages(type);`,
  `CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);`,
  `CREATE INDEX IF NOT EXISTS idx_messages_tool ON messages(tool_name);`,
  `CREATE INDEX IF NOT EXISTS idx_messages_uuid ON messages(uuid);`,
  `
-- FTS5 virtual table for fast full-text search
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content,
  tool_name,
  file_paths,
  content='messages',
  content_rowid='id',
  tokenize='porter unicode61'
);`,
  `
-- Triggers to keep FTS in sync
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content, tool_name, file_paths)
  VALUES (new.id, new.content, new.tool_name, new.file_paths);
END;`,
  `
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content, tool_name, file_paths)
  VALUES ('delete', old.id, old.content, old.tool_name, old.file_paths);
END;`,
  `
CREATE TRIGGER IF NOT EXISTS messages_au ${MESSAGES_AU_BODY}`,
  `
-- Metadata table
CREATE TABLE IF NOT EXISTS index_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);`,
  CONTENT_TABLE,
  `
CREATE INDEX IF NOT EXISTS idx_content_type ON content(content_type);`,
  `CREATE INDEX IF NOT EXISTS idx_content_source ON content(source_id);`,
  `CREATE INDEX IF NOT EXISTS idx_content_project ON content(project_path);`,
  `CREATE INDEX IF NOT EXISTS idx_content_timestamp ON content(timestamp);`,
  `
-- Unified FTS5 for searching all content
CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(
  title,
  content,
  content='content',
  content_rowid='id',
  tokenize='porter unicode61'
);`,
  `
-- Triggers for content FTS
CREATE TRIGGER IF NOT EXISTS content_ai AFTER INSERT ON content BEGIN
  INSERT INTO content_fts(rowid, title, content)
  VALUES (new.id, new.title, new.content);
END;`,
  `
CREATE TRIGGER IF NOT EXISTS content_ad AFTER DELETE ON content BEGIN
  INSERT INTO content_fts(content_fts, rowid, title, content)
  VALUES ('delete', old.id, old.title, old.content);
END;`,
  `
-- Unique index for upsert support on content table
CREATE UNIQUE INDEX IF NOT EXISTS idx_content_type_source ON content(content_type, source_id);`,
  `-- Update trigger for content FTS (needed for upsert)
CREATE TRIGGER IF NOT EXISTS content_au AFTER UPDATE ON content BEGIN
  INSERT INTO content_fts(content_fts, rowid, title, content)
  VALUES ('delete', old.id, old.title, old.content);
  INSERT INTO content_fts(rowid, title, content)
  VALUES (new.id, new.title, new.content);
END;`,
  // Vault semantic embeddings (@ag/recall/three-dark-search-paths D1). Additive tables follow the
  // CREATE TABLE IF NOT EXISTS pattern, so user_version is unchanged. A later change to either
  // table's shape needs a versioned MIGRATION_STEPS step.
  `
CREATE TABLE IF NOT EXISTS vault_embed_generation (
  id INTEGER PRIMARY KEY,
  contract_json TEXT NOT NULL,
  gguf_sha256 TEXT NOT NULL,
  gguf_stat TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('building','published','retired'))
);`,
  `
CREATE TABLE IF NOT EXISTS vault_doc_embed (
  generation INTEGER NOT NULL,
  vault_id TEXT NOT NULL,
  fs_path TEXT NOT NULL,
  doc_hash TEXT NOT NULL,
  chunk INTEGER NOT NULL,
  input_key TEXT NOT NULL,
  vec BLOB NOT NULL,
  PRIMARY KEY(generation, vault_id, fs_path, doc_hash, chunk)
);`,
]

export interface MigrationStep {
  version: number
  name: string
  up: (db: Database) => void
}

export const MIGRATION_STEPS: MigrationStep[] = [
  {
    version: 1,
    name: "baseline-columns-and-indexes",
    up: (db: Database) => {
      const getColumns = (table: string): Set<string> => {
        const rows = db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>
        return new Set(rows.map((r) => r.name))
      }

      const sessionCols = getColumns("sessions")
      if (sessionCols.size > 0) {
        if (!sessionCols.has("title")) db.exec("ALTER TABLE sessions ADD COLUMN title TEXT")
        if (!sessionCols.has("status")) db.exec("ALTER TABLE sessions ADD COLUMN status TEXT")
        if (!sessionCols.has("size_bytes")) db.exec("ALTER TABLE sessions ADD COLUMN size_bytes INTEGER")
        if (!sessionCols.has("mtime_ms")) db.exec("ALTER TABLE sessions ADD COLUMN mtime_ms REAL")
        if (!sessionCols.has("last_event_at_ms")) db.exec("ALTER TABLE sessions ADD COLUMN last_event_at_ms REAL")
        if (!sessionCols.has("failure_reason")) db.exec("ALTER TABLE sessions ADD COLUMN failure_reason TEXT")
        if (!sessionCols.has("failure_time")) db.exec("ALTER TABLE sessions ADD COLUMN failure_time INTEGER")
        if (!sessionCols.has("shrink_old_count")) db.exec("ALTER TABLE sessions ADD COLUMN shrink_old_count INTEGER")
        if (!sessionCols.has("shrink_new_count")) db.exec("ALTER TABLE sessions ADD COLUMN shrink_new_count INTEGER")
        if (!sessionCols.has("parent_session_id")) db.exec("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT")
        if (!sessionCols.has("agent_id")) db.exec("ALTER TABLE sessions ADD COLUMN agent_id TEXT")
      }

      const messageCols = getColumns("messages")
      if (messageCols.size > 0) {
        if (!messageCols.has("duplicate_of")) db.exec("ALTER TABLE messages ADD COLUMN duplicate_of INTEGER")
        if (!messageCols.has("line")) db.exec("ALTER TABLE messages ADD COLUMN line INTEGER")
      }

      db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)")
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_content_type_source ON content(content_type, source_id)")
      db.exec(`CREATE TRIGGER IF NOT EXISTS content_au AFTER UPDATE ON content BEGIN
        INSERT INTO content_fts(content_fts, rowid, title, content)
        VALUES ('delete', old.id, old.title, old.content);
        INSERT INTO content_fts(rowid, title, content)
        VALUES (new.id, new.title, new.content);
      END`)
    },
  },
  {
    version: 2,
    name: "subagent-clobber-cleanup",
    up: (db: Database) => {
      const clobbered = db
        .prepare("SELECT id FROM sessions WHERE jsonl_path LIKE '%/subagents/%' AND agent_id IS NULL")
        .all() as { id: string }[]
      if (clobbered.length > 0) {
        const ids = clobbered.map((s) => s.id)
        const placeholders = ids.map(() => "?").join(",")
        const msgDel = db
          .prepare(assertSingleStatement(`DELETE FROM messages WHERE session_id IN (${placeholders})`))
          .run(...ids)
        const wrDel = db
          .prepare(assertSingleStatement(`DELETE FROM writes WHERE session_id IN (${placeholders})`))
          .run(...ids)
        const sessDel = db
          .prepare(assertSingleStatement(`DELETE FROM sessions WHERE id IN (${placeholders})`))
          .run(...ids)
        console.log(
          `[migration] Cleaned ${sessDel.changes} clobbered subagent session(s), ${msgDel.changes} message(s), ${wrDel.changes} write(s); will re-index cleanly.`,
        )
      }
    },
  },
  {
    version: 3,
    name: "message-uuid-scoping-and-dedup",
    up: (db: Database) => {
      // 1. Check if messages table has old uuid UNIQUE constraint (single-column unique on uuid)
      let needsTableRecreation = false
      const indexList = db.prepare("PRAGMA index_list('messages')").all() as Array<{
        name: string
        unique: number
      }>
      for (const idx of indexList) {
        if (idx.unique) {
          const cols = db.prepare(assertSingleStatement(`PRAGMA index_info('${idx.name}')`)).all() as Array<{
            name: string
          }>
          if (cols.length === 1 && cols[0]?.name === "uuid") {
            needsTableRecreation = true
            break
          }
        }
      }

      if (needsTableRecreation) {
        const statements = [
          `
          DROP TRIGGER IF EXISTS messages_ai;`,
          `          DROP TRIGGER IF EXISTS messages_ad;`,
          `          DROP TRIGGER IF EXISTS messages_au;`,
          `          CREATE TABLE messages_new (
            id INTEGER PRIMARY KEY,
            uuid TEXT,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            type TEXT NOT NULL,
            content TEXT,
            tool_name TEXT,
            file_paths TEXT,
            timestamp INTEGER NOT NULL,
            duplicate_of INTEGER,
            line INTEGER,
            UNIQUE(session_id, uuid)
          );`,
          `          INSERT OR IGNORE INTO messages_new (id, uuid, session_id, type, content, tool_name, file_paths, timestamp, duplicate_of, line)
          SELECT id, uuid, session_id, type, content, tool_name, file_paths, timestamp, duplicate_of, line
          FROM messages;`,
          `          DROP TABLE messages;`,
          `          ALTER TABLE messages_new RENAME TO messages;`,
          `          CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);`,
          `          CREATE INDEX IF NOT EXISTS idx_messages_type ON messages(type);`,
          `          CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);`,
          `          CREATE INDEX IF NOT EXISTS idx_messages_tool ON messages(tool_name);`,
          `          CREATE INDEX IF NOT EXISTS idx_messages_uuid ON messages(uuid);`,
          `
          CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, content, tool_name, file_paths)
            VALUES (new.id, new.content, new.tool_name, new.file_paths);
          END;`,
          `          CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, content, tool_name, file_paths)
            VALUES ('delete', old.id, old.content, old.tool_name, old.file_paths);
          END;`,
          `          CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, content, tool_name, file_paths)
            VALUES ('delete', old.id, old.content, old.tool_name, old.file_paths);
            INSERT INTO messages_fts(rowid, content, tool_name, file_paths)
            VALUES (new.id, new.content, new.tool_name, new.file_paths);
          END;`,
        ]
        for (const sql of statements) db.exec(assertSingleStatement(sql))
      } else {
        db.exec("CREATE INDEX IF NOT EXISTS idx_messages_uuid ON messages(uuid)")
      }

      // 2. Convert colon uuid rows: set codex rows to NULL, convert garage sessionId:uuid rows back to raw uuid
      let garageConvertedCount = 0
      let codexConvertedCount = 0
      const unconvertibleRowIds: number[] = []

      // Direct SQL update for codex rows avoids loading millions of rows into JavaScript heap
      const codexCountRes = db.prepare("SELECT COUNT(*) as c FROM messages WHERE uuid LIKE 'codex:%'").get() as {
        c: number
      }
      if (codexCountRes.c > 0) {
        db.exec("UPDATE messages SET uuid = NULL WHERE uuid LIKE 'codex:%'")
        codexConvertedCount = codexCountRes.c
      }

      // Remaining colon rows are garage sessionId:uuid rows
      const garageRows = db.prepare("SELECT id, session_id, uuid FROM messages WHERE uuid LIKE '%:%'").all() as Array<{
        id: number
        session_id: string
        uuid: string
      }>

      if (garageRows.length > 0) {
        const updateStmt = db.prepare("UPDATE OR IGNORE messages SET uuid = ? WHERE id = ?")
        for (const row of garageRows) {
          const rawUuid = row.uuid.slice(row.uuid.lastIndexOf(":") + 1)
          const res = updateStmt.run(rawUuid, row.id)
          if (res.changes > 0) {
            garageConvertedCount++
          } else {
            unconvertibleRowIds.push(row.id)
          }
        }
      }

      // 3. Clear stale-unreadable status of sessions whose recorded error was uuid UNIQUE
      const result = db
        .prepare(
          `UPDATE sessions
           SET status = NULL, failure_reason = NULL, failure_time = NULL
           WHERE status = 'stale-unreadable'
             AND failure_reason = 'UNIQUE constraint failed: messages.uuid'`,
        )
        .run()
      const clearedCount = result.changes

      if (garageConvertedCount > 0 || codexConvertedCount > 0 || clearedCount > 0 || unconvertibleRowIds.length > 0) {
        const parts: string[] = []
        if (garageConvertedCount > 0 || unconvertibleRowIds.length > 0) {
          parts.push(`Converted ${garageConvertedCount} garage sessionId:uuid row(s) back to raw uuid`)
        }
        if (codexConvertedCount > 0) {
          parts.push(`reset ${codexConvertedCount} legacy codex row(s) to NULL uuid`)
        }
        if (clearedCount > 0) {
          parts.push(`cleared ${clearedCount} stale-unreadable session(s)`)
        }
        if (unconvertibleRowIds.length > 0) {
          const sampleIds =
            unconvertibleRowIds.length > 5
              ? `${unconvertibleRowIds.slice(0, 5).join(", ")}...`
              : unconvertibleRowIds.join(", ")
          parts.push(
            `warning: ${unconvertibleRowIds.length} colliding row(s) could not be converted (id: ${sampleIds})`,
          )
        }
        console.log(`[migration] ${parts.join("; ")}.`)
      }
    },
  },
  {
    version: 4,
    name: "session-tail-and-cwd-contract",
    up: (db: Database) => {
      const getColumns = (table: string): Set<string> => {
        const rows = db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>
        return new Set(rows.map((r) => r.name))
      }

      const sessionCols = getColumns("sessions")
      if (sessionCols.size > 0) {
        if (!sessionCols.has("cwd")) db.exec("ALTER TABLE sessions ADD COLUMN cwd TEXT")
        if (!sessionCols.has("tail_offset")) db.exec("ALTER TABLE sessions ADD COLUMN tail_offset INTEGER DEFAULT 0")
        if (!sessionCols.has("head_fingerprint")) db.exec("ALTER TABLE sessions ADD COLUMN head_fingerprint TEXT")
        if (!sessionCols.has("tail_fingerprint")) db.exec("ALTER TABLE sessions ADD COLUMN tail_fingerprint TEXT")
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd)")

      // Backfill cwd on existing sessions by reading head of each jsonl_path
      const unbackfilled = db
        .prepare("SELECT id, jsonl_path FROM sessions WHERE cwd IS NULL AND jsonl_path IS NOT NULL")
        .all() as Array<{ id: string; jsonl_path: string }>

      let backfilledCount = 0
      const updateCwd = db.prepare("UPDATE sessions SET cwd = ? WHERE id = ?")

      for (const sess of unbackfilled) {
        if (!fs.existsSync(sess.jsonl_path)) continue
        try {
          const fd = fs.openSync(sess.jsonl_path, "r")
          const CHUNK_SIZE = 65536
          const buf = Buffer.alloc(CHUNK_SIZE)
          let offset = 0
          let foundCwd: string | null = null
          let remainder = ""

          while (true) {
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset)
            if (bytesRead === 0) break
            offset += bytesRead
            const text = remainder + buf.toString("utf8", 0, bytesRead)
            const lines = text.split("\n")
            remainder = lines.pop() ?? ""
            for (const line of lines) {
              if (!line.trim()) continue
              try {
                const rec = JSON.parse(line) as { cwd?: string; payload?: { cwd?: string } }
                const cwdVal = rec.cwd || rec.payload?.cwd
                if (cwdVal && typeof cwdVal === "string" && cwdVal.trim().length > 0) {
                  foundCwd = cwdVal.trim()
                  break
                }
              } catch {
                // silent-fallback-allow: partial line or unparseable JSON in read buffer during migration
              }
            }
            if (foundCwd) break
          }
          fs.closeSync(fd)

          if (foundCwd) {
            updateCwd.run(foundCwd, sess.id)
            backfilledCount++
          }
        } catch {
          // silent-fallback-allow: unreadable or vanished transcript file during migration
        }
      }

      if (backfilledCount > 0) {
        console.log(`[migration] Backfilled ${backfilledCount} session(s) with exact cwd.`)
      }
    },
  },
  {
    version: 5,
    name: "backfill-sessions-cwd-from-project-path",
    up: (db: Database) => {
      const result = db
        .prepare(
          "UPDATE sessions SET cwd = project_path WHERE cwd IS NULL AND project_path LIKE '/%' AND (id LIKE 'codex:%' OR jsonl_path LIKE '%/.codex/%')",
        )
        .run()
      if (result.changes > 0) {
        console.log(`[migration] Backfilled ${result.changes} session(s) cwd from project_path.`)
      }
    },
  },
  {
    version: 6,
    name: "repair-lossy-subagent-cwd",
    up: (db: Database) => {
      // Repair sessions where cwd was incorrectly populated from lossy project_path
      const rows = db
        .prepare(
          "SELECT id, jsonl_path, cwd FROM sessions WHERE cwd = project_path AND cwd LIKE '/%' AND id NOT LIKE 'codex:%' AND jsonl_path NOT LIKE '%/.codex/%'",
        )
        .all() as Array<{ id: string; jsonl_path: string; cwd: string }>

      const updateCwd = db.prepare("UPDATE sessions SET cwd = ? WHERE id = ?")
      let repairedCount = 0
      let nulledCount = 0

      const CHUNK_SIZE = 65536
      const buf = Buffer.alloc(CHUNK_SIZE)

      for (const sess of rows) {
        if (!fs.existsSync(sess.jsonl_path)) {
          updateCwd.run(null, sess.id)
          nulledCount++
          continue
        }
        try {
          const fd = fs.openSync(sess.jsonl_path, "r")
          let offset = 0
          let foundCwd: string | null = null
          let remainder = ""

          while (true) {
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset)
            if (bytesRead === 0) break
            offset += bytesRead
            const text = remainder + buf.toString("utf8", 0, bytesRead)
            const lines = text.split("\n")
            remainder = lines.pop() ?? ""
            for (const line of lines) {
              if (!line.trim()) continue
              try {
                const rec = JSON.parse(line) as { cwd?: string; payload?: { cwd?: string } }
                const cwdVal = rec.cwd || rec.payload?.cwd
                if (cwdVal && typeof cwdVal === "string" && cwdVal.trim().length > 0) {
                  foundCwd = cwdVal.trim()
                  break
                }
              } catch {
                // silent-fallback-allow: partial line or unparseable JSON in read buffer during migration repair
              }
            }
            if (foundCwd) break
          }
          fs.closeSync(fd)

          if (foundCwd) {
            if (foundCwd !== sess.cwd) {
              updateCwd.run(foundCwd, sess.id)
              repairedCount++
            }
          } else {
            updateCwd.run(null, sess.id)
            nulledCount++
          }
        } catch {
          // silent-fallback-allow: unreadable or vanished transcript file during migration repair falls back to nulling unverified cwd
          updateCwd.run(null, sess.id)
          nulledCount++
        }
      }

      if (repairedCount > 0 || nulledCount > 0) {
        console.log(
          `[migration] Repaired ${repairedCount} session(s) with contradicted cwd, set ${nulledCount} unverified session(s) to NULL.`,
        )
      }
    },
  },
  {
    // Corroboration reads session_id per FTS match through this, not the wide row (CTO 441e80f5). Versioned, never
    // in SCHEMA: SCHEMA runs on every open, so a reader would build it.
    version: 7,
    name: "messages-id-session-timestamp-covering-index",
    up: (db: Database) => {
      db.exec("CREATE INDEX IF NOT EXISTS idx_messages_id_session_ts ON messages(id, session_id, timestamp)")
    },
  },
  {
    // A hit's duplicate_line otherwise walks every row of its session, 1 to 4 s per search (CTO fdd015bd). Partial, so
    // rows without a duplicate add nothing. Versioned, never in SCHEMA, as v7.
    version: 8,
    name: "messages-duplicate-line-covering-index",
    up: (db: Database) => {
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_messages_duplicate ON messages(session_id, duplicate_of, line) WHERE duplicate_of IS NOT NULL",
      )
    },
  },
  {
    // Stored copy flag and the index that reads it (CTO 2de1a8ca): count and phase A stop reading message rows, and the
    // per-hit canonical lookup goes. Triggers, as the FTS ones, so no writer can forget them. Versioned, never in SCHEMA.
    version: 9,
    name: "messages-uuid-copy-flag-and-window-index",
    up: (db: Database) => {
      db.exec("CREATE INDEX IF NOT EXISTS idx_messages_window ON messages(id, timestamp, duplicate_of, tool_name)")
      db.exec("DROP TRIGGER IF EXISTS messages_au")
      db.exec(assertSingleStatement(`CREATE TRIGGER messages_au ${MESSAGES_AU_BODY}`))
      for (const sql of UUID_COPY_TRIGGERS) db.exec(assertSingleStatement(sql))
      db.exec(
        assertSingleStatement(`UPDATE messages SET duplicate_of = ${UUID_COPY_FLAG}
          WHERE uuid IN (SELECT uuid FROM messages WHERE uuid IS NOT NULL GROUP BY uuid HAVING COUNT(*) > 1)
            AND duplicate_of IS NULL
            AND id <> ${uuidWinnerSql("messages.uuid")}`),
      )
    },
  },
  {
    // One project's rows of one type, read from the index alone (#37374): the doc reconciliation after each project's
    // doc walk otherwise reads every doc row of every project (610k rows, ~68 s a root on the live store, 340 roots a
    // run). Versioned, never in SCHEMA, as v7. On an existing store the migrations run before SCHEMA, so a store with
    // no content table yet gets it here, from SCHEMA's own statement, then the index: skipping it would stamp v10 and
    // leave SCHEMA to create the table with no index, never built by a later open (#41851). The table is empty then,
    // so the index costs nothing; SCHEMA adds its other indexes, FTS table and triggers after this step.
    version: 10,
    name: "content-type-project-covering-index",
    up: (db: Database) => {
      db.exec(assertSingleStatement(CONTENT_TABLE))
      db.exec("CREATE INDEX IF NOT EXISTS idx_content_type_project ON content(content_type, project_path, source_id)")
    },
  },
]

export const CURRENT_SCHEMA_VERSION = MIGRATION_STEPS.at(-1)?.version ?? 1

// Backward compatibility export for legacy callers
export const MIGRATIONS: string[] = MIGRATION_STEPS.map((s) => s.name)

export function runMigrations(db: Database): void {
  const initialVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
  const latestVersion = MIGRATION_STEPS.at(-1)?.version ?? 1
  if (initialVersion >= latestVersion) {
    return
  }
  for (const step of MIGRATION_STEPS) {
    if (initialVersion >= step.version) {
      continue
    }
    try {
      db.exec("BEGIN IMMEDIATE")
      const currentVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
      if (currentVersion < step.version) {
        step.up(db)
        db.exec(assertSingleStatement(`PRAGMA user_version = ${step.version}`))
      }
      db.exec("COMMIT")
    } catch (err) {
      try {
        db.exec("ROLLBACK")
      } catch {
        // Ignore if transaction was already aborted/rolled back by SQLite error
      }
      throw new Error(`[migration v${step.version}] ${step.name} failed: ${(err as Error).message}`, {
        cause: err,
      })
    }
  }
}

export interface InitSchemaOptions {
  allowMigration?: boolean
}

export function initSchema(db: Database, options?: InitSchemaOptions): void {
  const versionBefore = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
  const latestVersion = MIGRATION_STEPS.at(-1)?.version ?? 1

  if (versionBefore > 0 && versionBefore < latestVersion) {
    if (!options?.allowMigration) {
      throw new Error(
        `Database schema version ${versionBefore} requires migration to ${latestVersion}. Run 'recall index --migrate' to migrate the database.`,
      )
    }
  }

  if (versionBefore > 0) {
    runMigrations(db)
    for (const sql of SCHEMA) db.exec(assertSingleStatement(sql))
  } else {
    for (const sql of SCHEMA) db.exec(assertSingleStatement(sql))
    runMigrations(db)
  }
}

/**
 * The messages_ad trigger issues the FTS5 `delete` command that keeps the external-content
 * index exact when a row goes away. A schema without it (an index older than the trigger, or a
 * hand-built fixture) would leave stale rows in messages_fts, so the targeted prune refuses
 * before deleting anything rather than paying a whole-index rebuild to repair drift (40965).
 */
export function assertFtsDeleteMaintenance(db: Database): void {
  const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_ad'").get() as
    | { sql: string | null }
    | undefined
  const fts = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'").get() as
    | { sql: string | null }
    | undefined
  const triggerSql = trigger?.sql ?? ""
  if (!trigger || !/messages_fts/.test(triggerSql) || !/'delete'/.test(triggerSql)) {
    throw new Error(
      "recall prune refused: the messages_ad trigger does not maintain messages_fts; drop that trigger, the next recall command puts the right one back",
    )
  }
  if (!fts || !/USING fts5/i.test(fts.sql ?? "")) {
    throw new Error("recall prune refused: messages_fts is not an FTS5 table")
  }
}
