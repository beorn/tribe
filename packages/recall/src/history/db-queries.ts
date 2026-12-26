/**
 * Database query functions — prepared statement wrappers, getters, setters, search.
 */

import { createHash } from "node:crypto"
import { Database } from "bun:sqlite"
import { assertSingleStatement } from "@bearly/sqlite"
import * as path from "path"
import * as fs from "fs"
import type { SessionRecord, MessageRecord, ContentType, ContentRecord, SessionIndexEntry } from "./types.ts"
import { PROJECTS_DIR } from "./db-schema.ts"
import { HOOK_CANDIDATE_LIMIT, MESSAGE_RANK_CANDIDATE_LIMIT } from "./recall-budget.ts"
import { hideKeys } from "../lib/keys.ts"
import {
  isStopword,
  type CollapsedCopyLocation,
  type HookSearchSummary,
  type RecallSkip,
  type SearchMode,
} from "./recall-shared.ts"
export type { CollapsedCopyLocation }

// Assistant rows containing tool_use blocks mix prose with serialized tool
// inputs. Keep them searchable for --tool and forensic lookup, but prevent a
// repetitive command payload from outranking an actual explanation.
const MESSAGE_BM25_SQL = "bm25(messages_fts, 10.0, 1.0, 2.0)"
const MESSAGE_TOOL_FACTOR_SQL = "CASE WHEN m.tool_name IS NULL THEN 1.0 ELSE 0.001 END"
const MESSAGE_RANK_SQL = `${MESSAGE_BM25_SQL} * ${MESSAGE_TOOL_FACTOR_SQL}`

// ============================================================================
// Session operations
// ============================================================================

export function upsertSession(
  db: Database,
  id: string,
  projectPath: string,
  jsonlPath: string,
  createdAt: number,
  updatedAt: number,
  messageCount: number,
  title?: string | null,
  meta?: {
    status?: string | null
    sizeBytes?: number | null
    mtimeMs?: number | null
    lastEventAtMs?: number | null
    failureReason?: string | null
    failureTime?: number | null
    shrinkOldCount?: number | null
    shrinkNewCount?: number | null
    parentSessionId?: string | null
    agentId?: string | null
    cwd?: string | null
    tailOffset?: number | null
    headFingerprint?: string | null
    tailFingerprint?: string | null
  },
): void {
  db.prepare(`
    INSERT INTO sessions (id, project_path, jsonl_path, created_at, updated_at, message_count, title, status, size_bytes, mtime_ms, last_event_at_ms, failure_reason, failure_time, shrink_old_count, shrink_new_count, parent_session_id, agent_id, cwd, tail_offset, head_fingerprint, tail_fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      jsonl_path = excluded.jsonl_path,
      updated_at = excluded.updated_at,
      message_count = excluded.message_count,
      title = COALESCE(excluded.title, sessions.title),
      status = COALESCE(excluded.status, sessions.status),
      size_bytes = COALESCE(excluded.size_bytes, sessions.size_bytes),
      mtime_ms = COALESCE(excluded.mtime_ms, sessions.mtime_ms),
      last_event_at_ms = COALESCE(excluded.last_event_at_ms, sessions.last_event_at_ms),
      failure_reason = excluded.failure_reason,
      failure_time = excluded.failure_time,
      shrink_old_count = excluded.shrink_old_count,
      shrink_new_count = excluded.shrink_new_count,
      parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
      agent_id = COALESCE(excluded.agent_id, sessions.agent_id),
      cwd = COALESCE(excluded.cwd, sessions.cwd),
      tail_offset = COALESCE(excluded.tail_offset, sessions.tail_offset),
      head_fingerprint = COALESCE(excluded.head_fingerprint, sessions.head_fingerprint),
      tail_fingerprint = COALESCE(excluded.tail_fingerprint, sessions.tail_fingerprint)
  `).run(
    id,
    projectPath,
    jsonlPath,
    createdAt,
    updatedAt,
    messageCount,
    title ? hideKeys(title) : null,
    meta?.status ?? null,
    meta?.sizeBytes ?? null,
    meta?.mtimeMs ?? null,
    meta?.lastEventAtMs ?? null,
    meta?.failureReason ? hideKeys(meta.failureReason) : null,
    meta?.failureTime ?? null,
    meta?.shrinkOldCount ?? null,
    meta?.shrinkNewCount ?? null,
    meta?.parentSessionId ?? null,
    meta?.agentId ?? null,
    meta?.cwd ?? null,
    meta?.tailOffset ?? null,
    meta?.headFingerprint ?? null,
    meta?.tailFingerprint ?? null,
  )
}

export function updateSessionStatus(
  db: Database,
  id: string,
  status: string,
  details?: {
    failureReason?: string | null
    failureTime?: number | null
    shrinkOldCount?: number | null
    shrinkNewCount?: number | null
    sizeBytes?: number | null
    mtimeMs?: number | null
    lastEventAtMs?: number | null
    jsonlPath?: string | null
    cwd?: string | null
    tailOffset?: number | null
    headFingerprint?: string | null
    tailFingerprint?: string | null
  },
): void {
  db.prepare(`
    UPDATE sessions
    SET status = ?,
        failure_reason = ?,
        failure_time = ?,
        shrink_old_count = ?,
        shrink_new_count = ?,
        size_bytes = COALESCE(?, size_bytes),
        mtime_ms = COALESCE(?, mtime_ms),
        last_event_at_ms = COALESCE(?, last_event_at_ms),
        jsonl_path = COALESCE(?, jsonl_path),
        cwd = COALESCE(?, cwd),
        tail_offset = COALESCE(?, tail_offset),
        head_fingerprint = COALESCE(?, head_fingerprint),
        tail_fingerprint = COALESCE(?, tail_fingerprint)
    WHERE id = ?
  `).run(
    status,
    details?.failureReason ? hideKeys(details.failureReason) : null,
    details?.failureTime ?? null,
    details?.shrinkOldCount ?? null,
    details?.shrinkNewCount ?? null,
    details?.sizeBytes ?? null,
    details?.mtimeMs ?? null,
    details?.lastEventAtMs ?? null,
    details?.jsonlPath ?? null,
    details?.cwd ?? null,
    details?.tailOffset ?? null,
    details?.headFingerprint ?? null,
    details?.tailFingerprint ?? null,
    id,
  )
}

export function updateSessionTail(
  db: Database,
  id: string,
  tailOffset: number,
  tailFingerprint: string,
  newMessagesCount: number,
  sizeBytes: number,
  mtimeMs: number,
  updatedAt: number,
  lastEventAtMs: number | null,
  cwd?: string | null,
  skipped?: { failureReason: string; failureTime: number },
): void {
  // A recorded failure survives a tail append: an earlier finding is never cleared here, and a new one is
  // recorded only when the session has none (33868).
  db.prepare(`
    UPDATE sessions SET
      tail_offset = ?,
      tail_fingerprint = ?,
      message_count = message_count + ?,
      size_bytes = ?,
      mtime_ms = ?,
      updated_at = MAX(updated_at, ?),
      last_event_at_ms = COALESCE(?, last_event_at_ms),
      cwd = COALESCE(?, cwd),
      failure_time = CASE WHEN failure_reason IS NULL THEN ? ELSE failure_time END,
      failure_reason = COALESCE(failure_reason, ?),
      status = 'complete'
    WHERE id = ?
  `).run(
    tailOffset,
    tailFingerprint,
    newMessagesCount,
    sizeBytes,
    mtimeMs,
    updatedAt,
    lastEventAtMs,
    cwd ?? null,
    skipped?.failureTime ?? null,
    skipped ? hideKeys(skipped.failureReason) : null,
    id,
  )
}

export function updateSessionTitle(db: Database, id: string, title: string | null): void {
  db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title && hideKeys(title), id)
}

export function getSession(db: Database, id: string): SessionRecord | undefined {
  return db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRecord | undefined
}

export function getSessionByPath(db: Database, jsonlPath: string): SessionRecord | undefined {
  return db.prepare("SELECT * FROM sessions WHERE jsonl_path = ?").get(jsonlPath) as SessionRecord | undefined
}

// ============================================================================
// Statement caching (A7: hoisted / cached statements)
// ============================================================================

const statementCache = new WeakMap<Database, Map<string, ReturnType<Database["prepare"]>>>()

export function getCachedStatement(db: Database, sql: string) {
  let map = statementCache.get(db)
  if (!map) {
    map = new Map()
    statementCache.set(db, map)
  }
  let stmt = map.get(sql)
  if (!stmt) {
    stmt = db.prepare(assertSingleStatement(sql))
    map.set(sql, stmt)
  }
  return stmt
}

const INSERT_MESSAGE_SQL = `
    INSERT INTO messages (uuid, session_id, type, content, tool_name, file_paths, timestamp, duplicate_of, line)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, uuid) DO UPDATE SET
      type = excluded.type,
      content = excluded.content,
      tool_name = excluded.tool_name,
      file_paths = excluded.file_paths,
      timestamp = excluded.timestamp,
      line = excluded.line
`

export function insertMessage(
  db: Database,
  uuid: string | null,
  sessionId: string,
  type: string,
  content: string | null,
  toolName: string | null,
  filePaths: string | null,
  timestamp: number,
  duplicateOf?: number | null,
  line?: number | null,
): number {
  const result = getCachedStatement(db, INSERT_MESSAGE_SQL).run(
    uuid,
    sessionId,
    type,
    content && hideKeys(content),
    toolName,
    filePaths && hideKeys(filePaths),
    timestamp,
    duplicateOf ?? null,
    line ?? null,
  )
  return Number(result.lastInsertRowid)
}

// ============================================================================
// Write operations (backwards compatible)
// ============================================================================

const INSERT_WRITE_SQL = `
    INSERT INTO writes (session_id, session_file, tool_use_id, timestamp, file_path, content_hash, content_size, content)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`

export function insertWrite(
  db: Database,
  sessionId: string,
  sessionFile: string,
  toolUseId: string,
  timestamp: string,
  filePath: string,
  contentHash: string,
  contentSize: number,
  content: string | null,
): void {
  getCachedStatement(db, INSERT_WRITE_SQL).run(
    sessionId,
    sessionFile,
    toolUseId,
    timestamp,
    filePath,
    contentHash,
    contentSize,
    content && hideKeys(content),
  )
}

// ============================================================================
// FTS operations
// ============================================================================

/**
 * One token as an FTS5 exact phrase: quoted, so no character in it is FTS syntax (`.` would select a column), with
 * trailing punctuation dropped and internal double quotes doubled. Never a prefix term: FTS5 reads `"tok"*` only
 * outside quotes, and every token is quoted.
 */
export function ftsPhrase(token: string): string {
  const cleaned = token.replace(/[?!.,;]+$/, "")
  // A plain word needs no quotes, and a bare term costs far less to match than a quoted one: on the live index the
  // same six-term OR cost 7.2 s of CPU quoted and 1.4-2.0 s bare (@ag/recall/29622, @cto 2026-11-30). Identical
  // results hold only for letters and digits with no FTS5 operator in them, so everything else stays quoted.
  if (PLAIN_FTS_TERM.test(cleaned) && !FTS5_KEYWORDS.has(cleaned.toLowerCase())) return cleaned
  return `"${cleaned.replace(/"/g, '""')}"`
}

/** Letters and digits only: no FTS5 syntax character can appear, so quoting adds cost without changing the match. */
const PLAIN_FTS_TERM = /^[A-Za-z0-9]+$/
/** FTS5 reads these bare as operators, so they must stay quoted to keep their literal meaning. */
const FTS5_KEYWORDS = new Set(["and", "or", "not", "near"])

/**
 * A query as FTS5 syntax: each non-stopword positive token an exact phrase, a `"quoted phrase"` kept whole,
 * `-term` a NOT, and punctuation-only tokens kept as `""`; all AND-joined by space. When stopword filtering leaves
 * no positive content term and no quoted phrase, falls back to the literal query (`rawParts.join(" ")`).
 */
export function toFts5Query(query: string): string {
  // Handle quoted phrases
  const phrases: string[] = []
  const remaining = query.replace(/"([^"]+)"/g, (_: string, phrase: string) => {
    phrases.push(phrase)
    return `__PHRASE_${phrases.length - 1}__`
  })

  // Split into tokens
  const tokens = remaining.split(/\s+/).filter(Boolean)
  const rawParts: string[] = []
  const parts: string[] = []
  const leadingNegs: string[] = []
  let keptPositive = 0

  for (const token of tokens) {
    const phraseMatch = token.match(/^__PHRASE_(\d+)__$/)
    if (phraseMatch?.[1] !== undefined) {
      const idx = parseInt(phraseMatch[1], 10)
      const phrase = phrases[idx]
      if (phrase !== undefined) {
        // FTS5 phrase syntax: "word1 word2 word3"
        const formatted = `"${phrase}"`
        rawParts.push(formatted)
        parts.push(formatted)
        keptPositive++
      }
    } else if (token.startsWith("-")) {
      const neg = `NOT ${ftsPhrase(token.slice(1))}`
      rawParts.push(neg)
      if (keptPositive === 0) leadingNegs.push(neg)
      else parts.push(neg)
    } else {
      const formatted = ftsPhrase(token)
      rawParts.push(formatted)
      const cleaned = token.replace(/[?!.,;]+$/, "")
      if (cleaned === "") {
        parts.push(formatted)
      } else if (!isStopword(cleaned)) {
        parts.push(formatted)
        keptPositive++
      }
    }
  }

  return (keptPositive > 0 ? [...parts, ...leadingNegs] : rawParts).join(" ")
}

export interface MessageSearchOptions {
  limit?: number
  offset?: number
  projectFilter?: string
  projectGlob?: string // Glob pattern for project matching
  sinceTime?: number // Filter messages after this timestamp
  untilTime?: number // Inclusive upper bound, before ranking or candidate limits
  messageType?: "user" | "assistant" // Filter by message type
  toolName?: string // Filter by tool name
  /** A session identity always names whether its direct children belong in the search. */
  session?: { id: string; scope: "exact" | "family" }
  snippetTokens?: number // Snippet window size (default 64)
  /**
   * "exact" (the default) ranks and counts every match in the window. "hook" selects at most
   * HOOK_CANDIDATE_LIMIT eligible IDs before ranking and counts nothing (@ag/recall/29482).
   */
  mode?: SearchMode
  /** Hook mode only: count the total too (default false). Exact mode always counts. */
  withTotal?: boolean
  /**
   * Synonym variants folded into one MATCH as OR terms, so a query's expansion costs no extra pass (@ag/recall/29622,
   * @cto 2026-11-30). Each variant is its own FTS5 expression; hook mode never passes one.
   */
  variants?: string[]
}

export type MessageSearchHit = MessageRecord & {
  snippet: string
  project_path: string
  cwd?: string | null
  rank: number
  /** uuid-NULL collapse group size under the current key; uuid-bearing rows omit it (no count on the SQL uuid collapse). Derived as locations.length. */
  collapsedCopyCount?: number
  /** uuid-NULL copies this survivor stands for, survivor first then rank order (29981). */
  collapsedCopyLocations?: CollapsedCopyLocation[]
}

/** Hook mode's account of its candidate search (@ag/tribe/25071 row 2). */
export interface HookMessageSearch extends HookSearchSummary {
  /** Present when the cap cut the window: the line the hook says. */
  capped?: RecallSkip
}

/**
 * The conditions a message must meet besides MATCH: not a duplicate or uuid copy, and the caller's window, project,
 * type, tool and session. Both modes use this one statement of them. `countFrom` is the join count and phase A read:
 * with no project, session or type asked, the window index answers them and no message row or session is read. No
 * message lacks a session (0 orphans, 2026-11-06, and every delete removes messages first), so the join drops nothing.
 */
function messageFilterSql(options: MessageSearchOptions): {
  sql: string
  params: (string | number)[]
  countFrom: string
} {
  const { projectFilter, sinceTime, untilTime, messageType, toolName, session } = options
  if (untilTime !== undefined && !Number.isSafeInteger(untilTime)) {
    throw new Error(`Invalid --until timestamp ${String(untilTime)}; expected integer milliseconds`)
  }
  if (sinceTime !== undefined && untilTime !== undefined && sinceTime > untilTime) {
    throw new Error("--since is after --until")
  }
  const clauses = ["m.duplicate_of IS NULL"]
  const params: (string | number)[] = []
  if (projectFilter) {
    clauses.push("s.cwd LIKE ?")
    params.push(`%${projectFilter}%`)
  }
  if (sinceTime !== undefined) {
    // Superset FTS cursor bound: in-window ids are ≥ the window's MIN(id), so lower matches skip every row read; old
    // timestamps at high ids still meet the next clause (CTO e6b99892). INDEXED BY: unforced, MIN(id) walks the table.
    clauses.push(
      "f.rowid >= (SELECT MIN(id) FROM messages INDEXED BY idx_messages_timestamp WHERE timestamp >= ?)",
      "m.timestamp >= ?",
    )
    params.push(sinceTime, sinceTime)
  }
  if (untilTime !== undefined) {
    clauses.push("m.timestamp <= ?")
    params.push(untilTime)
  }
  if (messageType) {
    clauses.push("m.type = ?")
    params.push(messageType)
  }
  if (toolName) {
    clauses.push("m.tool_name = ?")
    params.push(toolName)
  }
  if (session !== undefined) {
    if (session.scope === "exact") {
      clauses.push("m.session_id = ?")
      params.push(session.id)
    } else {
      clauses.push("(m.session_id = ? OR m.session_id IN (SELECT id FROM sessions WHERE parent_session_id = ?))")
      params.push(session.id, session.id)
    }
  }
  const narrow = !projectFilter && !messageType && session === undefined
  return { sql: clauses.join(" AND "), params, countFrom: narrow ? MESSAGE_WINDOW_FROM_SQL : MESSAGE_SESSION_FROM_SQL }
}

const MESSAGE_SESSION_FROM_SQL = `FROM messages_fts f
    JOIN messages m ON f.rowid = m.id
    JOIN sessions s ON m.session_id = s.id`
const MESSAGE_WINDOW_FROM_SQL = `FROM messages_fts f
    JOIN messages m INDEXED BY idx_messages_window ON f.rowid = m.id`

/** The columns a hit carries beside its snippet and rank, for `m` joined to its session `s`. */
const MESSAGE_HIT_COLUMNS_SQL = `m.*, s.project_path, s.cwd, s.parent_session_id, s.agent_id,
           (SELECT d.line FROM messages d WHERE d.session_id = m.session_id AND d.duplicate_of = m.line LIMIT 1) as duplicate_line`

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex")
}

/** Keep the first ranked uuid-NULL row per content hash; uuid-bearing rows already collapsed in SQL (29964 C2). Locations are rank order, survivor first; count is length (29981). */
function collapseNullUuidCopies<
  T extends { uuid?: string | null; content?: string | null; session_id?: string; line?: number | null },
>(rows: readonly T[]): (T & { collapsedCopyCount?: number; collapsedCopyLocations?: CollapsedCopyLocation[] })[] {
  const groups = new Map<string, CollapsedCopyLocation[]>()
  for (const row of rows) {
    if (row.uuid != null) continue
    const key = sha256Hex(row.content ?? "")
    const loc: CollapsedCopyLocation = { session_id: row.session_id ?? "", line: row.line ?? null }
    const list = groups.get(key)
    if (list) list.push(loc)
    else groups.set(key, [loc])
  }
  const seen = new Set<string>()
  const out: (T & { collapsedCopyCount?: number; collapsedCopyLocations?: CollapsedCopyLocation[] })[] = []
  for (const row of rows) {
    if (row.uuid != null) {
      out.push(row)
      continue
    }
    const key = sha256Hex(row.content ?? "")
    if (seen.has(key)) continue
    seen.add(key)
    const locations = groups.get(key) ?? []
    out.push({ ...row, collapsedCopyLocations: locations, collapsedCopyCount: locations.length })
  }
  return out
}

/** Ranked rows from OFFSET 0 so uuid-NULL copies collapse before the page slice (29964). No hook 1000 clamp. */
const EXACT_NULL_UUID_OVERFETCH_K = 4

/**
 * The one MATCH expression a query and its synonym variants share: each variant is its own FTS5 expression, OR'd with
 * the anchor, so expansion costs the same single pass the anchor costs (@ag/recall/29622, @cto 2026-11-30).
 */
function foldedFtsQuery(query: string, variants: string[] | undefined): string {
  if (variants === undefined || variants.length === 0) return toFts5Query(query)
  return [query, ...variants].map((term) => `(${toFts5Query(term)})`).join(" OR ")
}

/**
 * Only SQLite rejecting the match expression is a fold problem worth retrying the anchor for. A database failure
 * (a missing table, a lock, a disk error) is the caller's to see, not something a retry may paper over.
 */
function isFtsQueryRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /fts5|malformed match|syntax error|unterminated string|no such column/i.test(message)
}

function exactCopyOverFetch(limit: number, offset: number): number {
  return Math.max(1, offset + limit) * EXACT_NULL_UUID_OVERFETCH_K
}

/** The eligible ids held before scoring, and whether the cap cut the window (@ag/recall/29622). */
interface HeldMessageCandidates {
  held: { id: number; session_id: string }[]
  proseHeld: number
  toolsHeld: number
  /** True when at least one further eligible match exists beyond the cap. */
  overflow: boolean
}

/**
 * Hold eligible message ids before per-document scoring: one unranked, index-driven pass over the caller's existing
 * filters (project, window, type, tool, session), newest first, capped. Exact mode and hook mode share this single
 * statement of the bound (@ag/recall/29622, @cto 2026-11-30); only their caps differ.
 */
function holdMessageCandidates(
  db: Database,
  ftsQuery: string,
  filter: { sql: string; params: (string | number)[] },
  options: { toolName?: string; candidateLimit: number },
): HeldMessageCandidates {
  const { candidateLimit } = options
  const selectCandidates = (toolFilter: string, take: number): { id: number; session_id: string }[] =>
    db
      .prepare(
        assertSingleStatement(`SELECT m.id AS id, m.session_id AS session_id
       FROM messages_fts f
       JOIN messages m ON f.rowid = m.id
       JOIN sessions s ON m.session_id = s.id
       WHERE messages_fts MATCH ? AND ${filter.sql} ${toolFilter}
       ORDER BY f.rowid DESC LIMIT ?`),
      )
      .all(ftsQuery, ...filter.params, take) as { id: number; session_id: string }[]
  // The extra eligible ID witnesses overflow without COUNT or ranking it. An explicit tool
  // lookup must not spend its candidate capacity on prose.
  const prose = options.toolName ? [] : selectCandidates("AND m.tool_name IS NULL", candidateLimit + 1)
  const tools =
    prose.length > candidateLimit
      ? []
      : selectCandidates(options.toolName ? "" : "AND m.tool_name IS NOT NULL", candidateLimit + 1 - prose.length)
  const candidates = [...prose, ...tools]
  const held = candidates.slice(0, candidateLimit)
  const proseHeld = Math.min(prose.length, held.length)
  return {
    held,
    proseHeld,
    toolsHeld: held.length - proseHeld,
    overflow: candidates.length > candidateLimit,
  }
}

export function ftsSearchWithSnippet(
  db: Database,
  query: string,
  options: MessageSearchOptions & { mode: "hook" },
): { results: MessageSearchHit[]; total: number | null; hook: HookMessageSearch }
export function ftsSearchWithSnippet(
  db: Database,
  query: string,
  options?: MessageSearchOptions & { mode?: "exact" },
): { results: MessageSearchHit[]; total: number; countedBounded?: boolean; capped?: RecallSkip }
export function ftsSearchWithSnippet(
  db: Database,
  query: string,
  options: MessageSearchOptions,
): {
  results: MessageSearchHit[]
  total: number | null
  hook?: HookMessageSearch
  capped?: RecallSkip
}
export function ftsSearchWithSnippet(
  db: Database,
  query: string,
  options: MessageSearchOptions = {},
): {
  results: MessageSearchHit[]
  total: number | null
  countedBounded?: boolean
  hook?: HookMessageSearch
  capped?: RecallSkip
} {
  if (options.mode === "hook") return hookMessageSearch(db, query, options)
  try {
    return exactMessageSearch(db, query, options)
  } catch (error) {
    if (options.variants === undefined || options.variants.length === 0 || !isFtsQueryRejection(error)) throw error
    // A folded synonym expression SQLite rejects must not take the anchor down with it: the anchor is searched alone
    // and the receipt names the variants that were dropped (@ag/recall/29622). One pass in the normal case.
    const { variants, ...anchor } = options
    const fallback = exactMessageSearch(db, query, anchor)
    return {
      ...fallback,
      capped: {
        kind: "query-rejected",
        phase: "synonym_messages",
        anchor: variants.join(" | "),
        message:
          `recall messages: the folded synonym expression was rejected (` +
          `${error instanceof Error ? error.message : String(error)}); the anchor was searched alone, ` +
          `so synonym matches are missing`,
      } satisfies RecallSkip,
    }
  }
}

/** Exact mode itself: hold the candidates, then rank exactly the held ids (see ftsSearchWithSnippet). */
function exactMessageSearch(
  db: Database,
  query: string,
  options: MessageSearchOptions,
): {
  results: MessageSearchHit[]
  total: number
  countedBounded?: boolean
  capped?: RecallSkip
} {
  const { limit = 50, offset = 0, snippetTokens = 64 } = options
  const ftsQuery = foldedFtsQuery(query, options.variants)
  const filter = messageFilterSql(options)
  const where = `WHERE messages_fts MATCH ? AND ${filter.sql}`
  const overFetch = exactCopyOverFetch(limit, offset)
  const pageNeed = offset + limit
  const candidateLimit = Math.max(MESSAGE_RANK_CANDIDATE_LIMIT, overFetch)

  // Two phases (CTO 1cfcaba5; D7/D8: one SELECT building every match's hit columns was p95 2.6 s, ids alone 169 ms).
  // Phase A ranks exactly the held ids: an unranked, index-driven pass holds them first, so bm25 never scores the whole
  // match set and the page stays exact whenever every match was held (@ag/recall/29622, @cto 2026-11-30). Phase B
  // builds hit columns for exactly those ids, so bm25 scores and order are unchanged. One read transaction holds both;
  // a phase B that differs is a named error.
  const fromWhere = `
    ${MESSAGE_SESSION_FROM_SQL}
    ${where}`
  const idsQuery = `
    SELECT m.id AS id, ${MESSAGE_RANK_SQL} as rank
    ${filter.countFrom}
    ${where}
      AND +f.rowid IN (SELECT value FROM json_each(?))
    ORDER BY rank, m.id ASC LIMIT ? OFFSET 0
  `
  // Unary + keeps one MATCH cursor (as hookMessageSearch): a bare rowid IN would re-run the MATCH per id.
  const hitsQuery = `
    SELECT ${MESSAGE_HIT_COLUMNS_SQL},
           snippet(messages_fts, 0, '>>>', '<<<', '...', ${snippetTokens}) as snippet,
           ${MESSAGE_RANK_SQL} as rank${fromWhere}
      AND +f.rowid IN (SELECT value FROM json_each(?))
    ORDER BY rank, m.id ASC
  `
  const params = [ftsQuery, ...filter.params]
  const { total, countedBounded, ranked, overflow } = db.transaction(() => {
    // The hold, the count and both ranked reads share one transaction, so the page is ranked against one snapshot.
    const held = holdMessageCandidates(db, ftsQuery, filter, { toolName: options.toolName, candidateLimit })
    const counted = countMessages(db, ftsQuery, filter)
    const ids =
      held.held.length === 0
        ? []
        : (
            db
              .prepare(assertSingleStatement(idsQuery))
              .all(...params, JSON.stringify(held.held.map((row) => row.id)), overFetch) as { id: number }[]
          ).map((row) => row.id)
    const hits =
      ids.length === 0
        ? []
        : (db.prepare(assertSingleStatement(hitsQuery)).all(...params, JSON.stringify(ids)) as MessageSearchHit[])
    const got = hits.map((hit) => hit.id)
    const differs = got.findIndex((id, i) => id !== ids[i])
    if (got.length !== ids.length || differs !== -1) {
      throw new Error(
        `recall messages: the hit read (phase B) returned ${String(got.length)} rows for the ${String(ids.length)} ` +
          `ranked ids (phase A) of "${query}", first differing at position ` +
          `${String(differs === -1 ? Math.min(got.length, ids.length) : differs)}; both phases share one read ` +
          `transaction, so this is a defect, not a race`,
      )
    }
    return { total: counted.total, countedBounded: counted.bounded, ranked: hits, overflow: held.overflow }
  })()
  const distinct = collapseNullUuidCopies(ranked)
  const results = distinct.slice(offset, offset + limit)
  const capped: RecallSkip | undefined = overflow
    ? {
        kind: "candidate-cap",
        phase: "messages",
        anchor: query,
        message:
          `recall messages ranked the newest ${String(candidateLimit)} of ` +
          (countedBounded ? `more than ${String(total)}` : String(total)) +
          ` matches: ` +
          `results are approximate (29622); narrow with --since/--until, --session, --tool or --project ` +
          `to rank and count every match`,
      }
    : ranked.length === overFetch && distinct.length < pageNeed
      ? {
          kind: "candidate-cap",
          phase: "messages",
          anchor: query,
          message:
            `recall messages capped after null-uuid copy collapse at ${String(overFetch)} ranked rows ` +
            `(${String(EXACT_NULL_UUID_OVERFETCH_K)}× page need ${String(pageNeed)}): ` +
            `${String(distinct.length)} distinct in window, offset ${String(offset)} limit ${String(limit)}; page is approximate (29964)`,
        }
      : undefined

  return { results, total, countedBounded, ...(capped ? { capped } : {}) }
}

/** Every match that meets the filter, counted: exact mode's total, and hook mode's only when asked for. */
function countMessages(
  db: Database,
  ftsQuery: string,
  filter: { sql: string; params: (string | number)[]; countFrom: string },
  limit: number = MESSAGE_RANK_CANDIDATE_LIMIT,
): { total: number; bounded: boolean } {
  // Counting every match of a broad query cost 7.2 s of CPU on the live index (925,046 matches), so the count is
  // held to the same bound as the page and says so above it: exact below the bound, "more than <bound>" above
  // (@ag/recall/29622, @cto 2026-11-30). A guessed total is never printed.
  const row = db
    .prepare(
      assertSingleStatement(`SELECT COUNT(*) as total FROM (
         SELECT 1 ${filter.countFrom}
         WHERE messages_fts MATCH ? AND ${filter.sql} LIMIT ?)`),
    )
    .get(ftsQuery, ...filter.params, limit + 1) as { total: number }
  return row.total > limit ? { total: limit, bounded: true } : { total: row.total, bounded: false }
}

/**
 * Select eligible matching IDs before scoring: a ranked LIMIT still scored every match (29482 measured
 * 1.3–3.5 s on broad single terms). Apply the existing window/filters first, then hold newest prose before tools
 * under the existing cap. Under the cap the set and rank are exact; above it the receipt names the approximation.
 * BM25 still prepares global phrase frequencies, so this bounds per-document scoring, not the whole query wall.
 */
function hookMessageSearch(
  db: Database,
  query: string,
  options: MessageSearchOptions,
): { results: MessageSearchHit[]; total: number | null; hook: HookMessageSearch } {
  const { limit = 50, offset = 0, snippetTokens = 64, withTotal = false } = options
  const ftsQuery = toFts5Query(query)
  const filter = messageFilterSql(options)
  type Candidate = {
    id: number
    session_id: string
    uuid?: string | null
    line?: number | null
    content?: string | null
  }
  const { held, proseHeld, toolsHeld, overflow } = holdMessageCandidates(db, ftsQuery, filter, {
    toolName: options.toolName,
    candidateLimit: HOOK_CANDIDATE_LIMIT,
  })
  // Keep one MATCH cursor: a bare rowid IN becomes one xFilter per held ID,
  // discarding BM25's cached global phrase frequencies each time. Unary +
  // leaves integer membership intact but keeps it outside FTS's constraints.
  const survivors =
    held.length === 0
      ? []
      : (db
          .prepare(
            assertSingleStatement(`SELECT m.id AS id, m.session_id AS session_id, m.uuid AS uuid, m.line AS line,
         m.content AS content, ${MESSAGE_RANK_SQL} AS rank
       FROM messages_fts f
       JOIN messages m ON f.rowid = m.id
       JOIN sessions s ON m.session_id = s.id
       WHERE messages_fts MATCH ? AND ${filter.sql}
         AND +f.rowid IN (SELECT value FROM json_each(?))
       ORDER BY rank, m.id ASC`),
          )
          .all(ftsQuery, ...filter.params, JSON.stringify(held.map((row) => row.id))) as (Candidate & {
          rank: number
        })[])
  const collapsed = collapseNullUuidCopies(survivors)
  const anchor = query

  const hook: HookMessageSearch = {
    candidateLimit: HOOK_CANDIDATE_LIMIT,
    survivors: collapsed.length,
    // Loud, because a cut window is the one case where hook can differ from exact (@cto 4b15f0bc).
    ...(overflow
      ? {
          capped: {
            kind: "candidate-cap",
            phase: "messages",
            anchor,
            message:
              `recall messages capped before ranking at ${String(HOOK_CANDIDATE_LIMIT)} eligible matches: ` +
              `prose held ${String(proseHeld)}, tools held ${String(toolsHeld)}; overflow at least 1 ` +
              `for anchor "${anchor}"; results are approximate (29482)`,
          },
        }
      : {}),
  }
  const total = withTotal ? countMessages(db, ftsQuery, filter).total : null

  const top = collapsed.slice(offset, offset + limit)
  if (top.length === 0) return { results: [], total, hook }
  const rows = db
    .prepare(
      assertSingleStatement(`SELECT ${MESSAGE_HIT_COLUMNS_SQL}
       FROM messages m JOIN sessions s ON m.session_id = s.id
       WHERE m.id IN (${top.map(() => "?").join(",")})`),
    )
    .all(...top.map((t) => t.id)) as (MessageRecord & { project_path: string })[]
  const byId = new Map(rows.map((row) => [row.id, row]))
  const results: MessageSearchHit[] = []
  for (const t of top) {
    const row = byId.get(t.id)
    if (row) {
      results.push({
        ...row,
        rank: t.rank,
        snippet: contentSnippet(row.content ?? "", query, snippetTokens),
        collapsedCopyCount: t.collapsedCopyCount,
        collapsedCopyLocations: t.collapsedCopyLocations,
      })
    }
  }
  return { results, total, hook }
}

/**
 * The passage of a text that holds the most different words of the query, marked like FTS5's snippet(). That one
 * re-reads a common term's whole doclist for each row, about 50 ms (snippet-in-list-cost.txt), and its time grows with
 * the square of the hits: 11.7 s for one document of 1.4 million characters and a question of 67 words (#45128).
 */
export function contentSnippet(content: string, query: string, tokens: number): string {
  const terms = (query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((t) => !/^(and|or|not|near)$/.test(t))
  const words = content.split(/\s+/).filter(Boolean)
  const whole = "(?![\\p{L}\\p{N}_])"
  const anyTerm = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${terms.map((t) => (t.length > 3 ? t : t + whole)).join("|")})`,
    "u",
  )
  const hits = words.flatMap((word, at) => {
    const term = anyTerm.exec(word.toLowerCase())?.[0]
    return term ? [{ at, term }] : []
  })
  const held = new Map<string, number>()
  let passage = { from: 0, to: 0, distinct: 0 }
  let first = 0
  for (const { at, term } of hits) {
    held.set(term, (held.get(term) ?? 0) + 1)
    for (; hits[first]!.at <= at - tokens; first++) {
      const left = hits[first]!.term
      const others = held.get(left)! - 1
      if (others === 0) held.delete(left)
      else held.set(left, others)
    }
    if (held.size > passage.distinct) passage = { from: hits[first]!.at, to: at, distinct: held.size }
  }
  const start = Math.max(0, passage.from - Math.floor((tokens - (passage.to - passage.from + 1)) / 2))
  const marked = new Set(hits.map(({ at }) => at))
  const window = words.slice(start, start + tokens).map((word, i) => {
    const w = word.length > 80 ? `${word.slice(0, 80)}...` : word
    return marked.has(start + i) ? `>>>${w}<<<` : w
  })
  return `${start > 0 ? "..." : ""}${window.join(" ")}${start + tokens < words.length ? "..." : ""}`
}

// ============================================================================
// Activity queries
// ============================================================================

export function getActiveSessionsInWindow(
  db: Database,
  windowMs: number,
): {
  project_path: string
  session_id: string
  last_activity: number
  message_count: number
}[] {
  const cutoff = Date.now() - windowMs
  return db
    .prepare(`
    SELECT s.project_path, m.session_id, MAX(m.timestamp) as last_activity, COUNT(*) as message_count
    FROM messages m
    JOIN sessions s ON m.session_id = s.id
    WHERE m.timestamp > ?
    GROUP BY s.project_path, m.session_id
    ORDER BY last_activity DESC
  `)
    .all(cutoff) as {
    project_path: string
    session_id: string
    last_activity: number
    message_count: number
  }[]
}

export function getActivitySummary(
  db: Database,
  windowMs: number,
): {
  project_path: string
  message_count: number
  session_count: number
  last_activity: number
}[] {
  const cutoff = Date.now() - windowMs
  return db
    .prepare(`
    SELECT s.project_path,
           COUNT(*) as message_count,
           COUNT(DISTINCT m.session_id) as session_count,
           MAX(m.timestamp) as last_activity
    FROM messages m
    JOIN sessions s ON m.session_id = s.id
    WHERE m.timestamp > ?
    GROUP BY s.project_path
    ORDER BY message_count DESC
  `)
    .all(cutoff) as {
    project_path: string
    message_count: number
    session_count: number
    last_activity: number
  }[]
}

// ============================================================================
// Similar query detection
// ============================================================================

export function findSimilarQueries(
  db: Database,
  query: string,
  options: { limit?: number } = {},
): {
  user_content: string
  assistant_content: string
  session_id: string
  project_path: string
  timestamp: number
  rank: number
}[] {
  const { limit = 5 } = options
  const ftsQuery = toFts5Query(query)

  // Find user messages that match, then get their corresponding assistant responses
  return db
    .prepare(`
    SELECT
      m1.content as user_content,
      m2.content as assistant_content,
      m1.session_id,
      s.project_path,
      m1.timestamp,
      bm25(messages_fts, 10.0, 1.0, 2.0) as rank
    FROM messages_fts f
    JOIN messages m1 ON f.rowid = m1.id
    JOIN sessions s ON m1.session_id = s.id
    LEFT JOIN messages m2 ON m2.session_id = m1.session_id
      AND m2.type = 'assistant'
      AND m2.timestamp > m1.timestamp
      AND m2.id = (
        SELECT MIN(id) FROM messages
        WHERE session_id = m1.session_id
        AND type = 'assistant'
        AND timestamp > m1.timestamp
      )
    WHERE messages_fts MATCH ?
      AND m1.type = 'user'
    ORDER BY rank
    LIMIT ?
  `)
    .all(ftsQuery, limit) as {
    user_content: string
    assistant_content: string
    session_id: string
    project_path: string
    timestamp: number
    rank: number
  }[]
}

// ============================================================================
// Index metadata
// ============================================================================

export function setIndexMeta(db: Database, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)").run(key, value)
}

export function getIndexMeta(db: Database, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM index_meta WHERE key = ?").get(key) as { value: string } | undefined
  return row?.value
}

/** The index_meta key recording the container root a project's doc pass saw. */
export function containerRootKey(projectPath: string): string {
  return `container-root:${projectPath}`
}

// ============================================================================
// Clear tables for rebuild
// ============================================================================

export function clearTables(db: Database, tables: ("writes" | "sessions" | "messages")[]): void {
  for (const table of tables) {
    db.prepare(assertSingleStatement(`DELETE FROM ${table}`)).run()
  }
  if (tables.includes("messages")) {
    // Rebuild FTS index
    db.prepare("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')").run()
  }
}

// ============================================================================
// Session titles from sessions-index.json
// ============================================================================

interface SessionsIndexFile {
  version?: number
  entries?: SessionIndexEntry[]
  originalPath?: string
}

// Cache for sessions-index.json file mtimes and content
const sessionsIndexCache = new Map<string, { mtime: number; titles: Map<string, string> }>()

/**
 * Find all sessions-index.json files in the projects directory
 */
export function findSessionsIndexFiles(): string[] {
  if (!fs.existsSync(PROJECTS_DIR)) return []

  const files: string[] = []
  try {
    for (const entry of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const indexPath = path.join(PROJECTS_DIR, entry.name, "sessions-index.json")
        if (fs.existsSync(indexPath)) {
          files.push(indexPath)
        }
      }
    }
  } catch {
    // Ignore errors reading directory
  }
  return files
}

/**
 * Read session titles from a sessions-index.json file
 */
export function readSessionTitles(indexPath: string): Map<string, string> {
  const titles = new Map<string, string>()

  try {
    const stats = fs.statSync(indexPath)
    const mtime = stats.mtime.getTime()

    // Check cache
    const cached = sessionsIndexCache.get(indexPath)
    if (cached && cached.mtime >= mtime) {
      return cached.titles
    }

    const content = fs.readFileSync(indexPath, "utf8")
    const data = JSON.parse(content) as SessionsIndexFile

    if (data.entries) {
      for (const entry of data.entries) {
        if (entry.sessionId && entry.customTitle) {
          titles.set(entry.sessionId, entry.customTitle)
        }
      }
    }

    // Update cache
    sessionsIndexCache.set(indexPath, { mtime, titles })
  } catch {
    // Ignore errors reading file
  }

  return titles
}

/**
 * Get all session titles from all projects (cached)
 */
export function getAllSessionTitles(): Map<string, string> {
  const allTitles = new Map<string, string>()

  for (const indexPath of findSessionsIndexFiles()) {
    const titles = readSessionTitles(indexPath)
    for (const [sessionId, title] of titles) {
      allTitles.set(sessionId, title)
    }
  }

  return allTitles
}

/**
 * Refresh session titles in the database from sessions-index.json files
 * Returns the number of titles updated
 */
export function refreshSessionTitles(db: Database): number {
  const titles = getAllSessionTitles()
  let updated = 0

  // Get all sessions that need title updates
  const sessions = db
    .prepare(`
    SELECT id, title FROM sessions
  `)
    .all() as { id: string; title: string | null }[]

  for (const session of sessions) {
    const newTitle = titles.get(session.id)
    if (newTitle && newTitle !== session.title) {
      updateSessionTitle(db, session.id, newTitle)
      updated++
    }
  }

  return updated
}

/**
 * Get session title (from cache, falls back to DB)
 */
export function getSessionTitle(db: Database, sessionId: string): string | null {
  // First check the live sessions-index.json files (cached)
  const titles = getAllSessionTitles()
  const liveTitle = titles.get(sessionId)
  if (liveTitle) return liveTitle

  // Fall back to database
  const session = getSession(db, sessionId)
  return session?.title ?? null
}

// ============================================================================
// Unified content table operations
// ============================================================================

/**
 * Upsert content into the unified content table.
 * Uses ON CONFLICT on (content_type, source_id) unique index.
 */
export function upsertContent(
  db: Database,
  contentType: ContentType,
  sourceId: string,
  projectPath: string | null,
  title: string | null,
  content: string,
  timestamp: number,
): void {
  db.prepare(`
    INSERT INTO content (content_type, source_id, project_path, title, content, timestamp)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(content_type, source_id) DO UPDATE SET
      title = excluded.title,
      content = excluded.content,
      timestamp = excluded.timestamp,
      project_path = excluded.project_path
  `).run(contentType, sourceId, projectPath, title && hideKeys(title), hideKeys(content), timestamp)
}

/**
 * Clear content table (for rebuild)
 */
export function clearContent(db: Database): void {
  db.prepare("DELETE FROM content").run()
  db.prepare("INSERT INTO content_fts(content_fts) VALUES('rebuild')").run()
}

/**
 * Clear content by type (for selective rebuild)
 */
export function clearContentByType(db: Database, contentType: ContentType): void {
  db.prepare("DELETE FROM content WHERE content_type = ?").run(contentType)
}

export interface ContentSearchOptions {
  limit?: number
  offset?: number
  types?: ContentType[]
  projectFilter?: string
  sinceTime?: number // Filter content after this timestamp
  untilTime?: number // Inclusive upper bound before count and ranking
  snippetTokens?: number // Snippet window size (default 64)
  /** "hook" counts nothing (@ag/tribe/25071 row 2); "exact", the default, also counts the total. */
  mode?: SearchMode
  /** Synonym variants folded into one MATCH as OR terms (@ag/recall/29622); see MessageSearchOptions.variants. */
  variants?: string[]
}

export type ContentSearchHit = ContentRecord & { snippet: string; rank: number }

/**
 * Unified search across all content types
 */
export function searchAll(
  db: Database,
  query: string,
  options: ContentSearchOptions & { mode: "hook" },
): { results: ContentSearchHit[]; total: null }
export function searchAll(
  db: Database,
  query: string,
  options?: ContentSearchOptions & { mode?: "exact" },
): { results: ContentSearchHit[]; total: number }
export function searchAll(
  db: Database,
  query: string,
  options: ContentSearchOptions,
): { results: ContentSearchHit[]; total: number | null }
export function searchAll(
  db: Database,
  query: string,
  options: ContentSearchOptions = {},
): { results: ContentSearchHit[]; total: number | null; skipped?: RecallSkip[] } {
  try {
    return contentSearch(db, query, options)
  } catch (error) {
    if (options.variants === undefined || options.variants.length === 0 || !isFtsQueryRejection(error)) throw error
    // Same isolation as the messages leg: the anchor is searched alone and the receipt names the dropped variants
    // (@ag/recall/29622). One pass in the normal case.
    const { variants, ...anchor } = options
    return {
      ...contentSearch(db, query, anchor),
      skipped: [
        {
          kind: "query-rejected",
          phase: "synonym_project_content",
          anchor: variants.join(" | "),
          message:
            `recall project content: the folded synonym expression was rejected (` +
            `${error instanceof Error ? error.message : String(error)}); the anchor was searched alone, ` +
            `so synonym matches are missing`,
        } satisfies RecallSkip,
      ],
    }
  }
}

export interface DocumentHit {
  /** Absent for a Telegram line: it is no file, and its title names its number and day. */
  path?: string
  title: string
  /** Set when the document says it no longer holds, in its own words: "superseded by ADR-012". */
  state?: string
  /** The date the document names itself. Its time on disk only says when somebody last wrote the folder. */
  changed?: string
  snippet: string
  rank: number
}

const CHECKOUTS_HOLDING_ONE_DOCUMENT = 120

/** Where each named kind of document lies below its project. The index keys them all `docs/<file>` (#45128). */
export const DOCUMENT_FOLDERS = { hub: "hub", "arch-decisions": ".claude/arch-decisions", standing: "." } as const
export const OPERATOR_ANSWER_FOLDERS = {
  "telegram-decisions.jsonl": "main.hab/channels/telegram",
  "agreed-with-operator.md": "var/@chief",
} as const

/**
 * The best documents for an FTS5 expression, a word in the title counting ten times one in the text (#45128). A
 * document that several checkouts hold is named once, by the shortest project path.
 */
export function documentSearch(db: Database, match: string, limit: number): DocumentHit[] {
  type Row = { id: number; rank: number; project: string; source: string; title: string | null }
  const rows = db
    .prepare(`
      SELECT c.id, ranked.rank, COALESCE(c.project_path, '') AS project, c.source_id AS source, c.title
      FROM (
        SELECT f.rowid AS id, bm25(content_fts, 10.0, 1.0) AS rank
        FROM content_fts f
        WHERE content_fts MATCH ?
          AND EXISTS (SELECT 1 FROM content c WHERE c.id >= f.rowid AND c.id <= f.rowid AND c.content_type = 'doc')
        ORDER BY rank LIMIT ?
      ) ranked JOIN content c ON c.id = ranked.id
      ORDER BY ranked.rank
    `)
    .all(match, limit * CHECKOUTS_HOLDING_ONE_DOCUMENT) as Row[]
  const byFile = new Map<string, Row & ReturnType<typeof documentPlace>>()
  for (const row of rows) {
    const place = documentPlace(row.source)
    const name = `${place.file ?? place.key}\n${row.title}`
    const held = byFile.get(name)
    if (held === undefined) byFile.set(name, { ...row, ...place })
    else if (row.project.length < held.project.length) byFile.set(name, { ...row, ...place, rank: held.rank })
  }
  const text = db.prepare("SELECT content FROM content WHERE id = ?")
  return [...byFile.values()].slice(0, limit).map(({ id, rank, project, key, file, title }) => {
    const { content } = text.get(id) as { content: string }
    const top = content.slice(0, 2000)
    const described = title?.endsWith(key) ? /^description:\s*"?(.+?)"?\s*$/m.exec(top)?.[1] : undefined
    return {
      path: file === undefined ? undefined : path.join(project, file),
      title: described?.replaceAll('\\"', '"') ?? title ?? key,
      state: supersededInItsOwnWords(top),
      changed: dateNamedBy(key, top),
      snippet: contentSnippet(content, match, 24),
      rank,
    }
  })
}

function documentPlace(source: string): { key: string; file?: string } {
  const [, kind, key = source] = /^doc:(?:([a-z-]+):)?[^:]+:(.+)$/.exec(source) ?? []
  if (kind === "operator-telegram") return { key }
  const name = key.replace(/^docs\//, "")
  const folders: Record<string, string | undefined> = DOCUMENT_FOLDERS
  const answers: Record<string, string | undefined> = OPERATOR_ANSWER_FOLDERS
  const folder = kind === "operator-answers" ? answers[name] : folders[kind ?? ""]
  return { key, file: folder === undefined ? key : path.join(folder, name) }
}

function supersededInItsOwnWords(top: string): string | undefined {
  const lines = top.split("\n").map((line) => line.replace(/^[\s>*_-]+/, ""))
  const said = lines.filter((line, i) => {
    const opensParagraph = !lines[i - 1]
    return /^(?:status\W+superseded|superseded[-_]by)\b/i.test(line) || (opensParagraph && /^superseded\b/i.test(line))
  })
  const words = said.map((line) => line.replace(/^status\W+/i, "").replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, "$1 ($2)"))
  return words.join(" · ").replace(/[*`"]+/g, "").slice(0, 160).trim() || undefined
}

function dateNamedBy(file: string, top: string): string | undefined {
  const fields = top.matchAll(/^\s*(?:modified|updated|verified|checked|date)::?\s*"?(\d{4}-\d{2}-\d{2})/gm)
  const newest = [...fields].map((field) => field[1]!).sort()
  return newest.at(-1) ?? file.match(/\d{4}-\d{2}-\d{2}/)?.[0]
}

function contentSearch(
  db: Database,
  query: string,
  options: ContentSearchOptions,
): { results: ContentSearchHit[]; total: number | null } {
  const {
    limit = 50,
    offset = 0,
    types,
    projectFilter,
    sinceTime,
    untilTime,
    snippetTokens = 64,
    mode = "exact",
  } = options
  if (untilTime !== undefined && !Number.isSafeInteger(untilTime)) {
    throw new Error(`Invalid --until timestamp ${String(untilTime)}; expected integer milliseconds`)
  }
  if (sinceTime !== undefined && untilTime !== undefined && sinceTime > untilTime) {
    throw new Error("--since is after --until")
  }
  const ftsQuery = foldedFtsQuery(query, options.variants)

  const params: (string | number)[] = [ftsQuery]
  let typeClause = ""
  let availabilityClause = ""
  let projectClause = ""
  let timeClause = ""

  if (types && types.length > 0) {
    const placeholders = types.map(() => "?").join(",")
    // SQLite 3.53.4's ranked SELECT validates MATCH, then checks this index once before wide
    // content reads. The gain holds only while all requested types are absent;
    // the first such row restores the original path. General-case cure is open.
    // Frozen-corpus proof SHA256: 44129b1e152eb0d30d5c298c434bb1e709eed4bee9573e5c4f6f196fe6834106.
    availabilityClause = ` AND EXISTS (SELECT 1 FROM content available_type WHERE available_type.content_type IN (${placeholders}))`
    typeClause = ` AND c.content_type IN (${placeholders})`
    params.push(...types)
  }

  if (projectFilter) {
    const containerRoot = getIndexMeta(db, containerRootKey(projectFilter))
    projectClause =
      containerRoot === undefined
        ? ` AND c.project_path LIKE ?`
        : ` AND (c.project_path LIKE ? OR c.project_path = ?)`
    params.push(`%${projectFilter}%`, ...(containerRoot === undefined ? [] : [containerRoot]))
  }

  if (sinceTime !== undefined) {
    timeClause = ` AND c.timestamp >= ?`
    params.push(sinceTime)
  }
  if (untilTime !== undefined) {
    timeClause += ` AND c.timestamp <= ?`
    params.push(untilTime)
  }

  // No availabilityClause: SQLite's rewrite can skip an invalid MATCH instead of raising (29482, type-single-vm-0804).
  // The id-range probe counts the join's rows without a wide content seek per match (CTO ee7e8bdd C3).
  const countQuery = `
    SELECT COUNT(*) as total
    FROM content_fts f
    WHERE content_fts MATCH ?
      AND EXISTS (SELECT 1 FROM content c WHERE c.id >= f.rowid AND c.id <= f.rowid${typeClause}${projectClause}${timeClause})
  `

  const searchQuery = `
    SELECT f.rowid as id, bm25(content_fts, 2.0, 10.0) as rank
    FROM content_fts f
    WHERE content_fts MATCH ?${availabilityClause}
      AND EXISTS (
        SELECT 1 FROM content c
        WHERE c.id >= f.rowid AND c.id <= f.rowid${typeClause}${projectClause}${timeClause}
      )
    ORDER BY rank
    LIMIT ? OFFSET ?
  `
  // The id range equals rowid equality but lets SQLite use the covering type index, not wide record seeks (cold reads
  // 1.088 GB → 20 MB); contract: "type-filtered ranking avoids wide records" in fanout.test.ts.

  const searchParams = types?.length ? [ftsQuery, ...types, ...params.slice(1)] : params
  const results = db.transaction(() => {
    const selected = db.prepare(assertSingleStatement(searchQuery)).all(...searchParams, limit, offset) as {
      id: number
      rank: number
    }[]
    if (selected.length === 0) return []
    const payloadQuery = `
      SELECT c.*, snippet(content_fts, 1, '>>>', '<<<', '...', ${snippetTokens}) as snippet
      FROM content_fts f
      JOIN content c ON f.rowid = c.id
      WHERE content_fts MATCH ? AND f.rowid IN (SELECT value FROM json_each(?))
    `
    const payloads = db
      .prepare(assertSingleStatement(payloadQuery))
      .all(ftsQuery, JSON.stringify(selected.map((row) => row.id))) as Omit<ContentSearchHit, "rank">[]
    const byId = new Map(payloads.map((row) => [row.id, row]))
    const ordered: ContentSearchHit[] = []
    const missing: number[] = []
    for (const row of selected) {
      const payload = byId.get(row.id)
      if (payload) ordered.push({ ...payload, rank: row.rank })
      else missing.push(row.id)
    }
    if (missing.length > 0) {
      throw new Error(`Recall content payload for query "${query}" is missing selected IDs: ${missing.join(", ")}`)
    }
    return ordered
  })()
  if (mode === "hook") return { results, total: null }
  const totalRow = db.prepare(assertSingleStatement(countQuery)).get(...params) as { total: number }
  return { results, total: totalRow.total }
}

// ============================================================================
// Session context
// ============================================================================

/**
 * Get messages from the same session near a given timestamp.
 * Returns messages within +/-radius rows of the closest message to the timestamp.
 */
export function getSessionContext(
  db: Database,
  sessionId: string,
  messageId: number,
  radius: number = 5,
): MessageRecord[] {
  return db
    .prepare(`
    SELECT * FROM messages
    WHERE session_id = ? AND id >= ? AND id <= ?
    ORDER BY id
  `)
    .all(sessionId, messageId - radius, messageId + radius) as MessageRecord[]
}
