/**
 * Claude Session indexer
 *
 * Parses JSONL session files and populates the SQLite database.
 */

import { Database } from "bun:sqlite"
import { assertSingleStatement } from "@bearly/sqlite"
import { createHash } from "crypto"
import { Glob } from "bun"
import * as path from "path"
import * as fs from "fs"
import * as os from "os"
import { StringDecoder } from "node:string_decoder"
import { spawnSync } from "node:child_process"
import { gitEnvironmentWithoutRootOverrides } from "removely"
import {
  indexCodexTranscripts,
  excludedTranscriptProviders,
  validateAgReadiness,
  type CodexFailureRecord,
  type CodexCatalog,
} from "./codex-indexer.ts"
import {
  profileRootsFromAg,
  claudeProjectDirs,
  canonicalRootPath,
  readDeclaredSeats,
  checkDeclaredSeats,
  type DeclaredSeatCheck,
  type DeclaredSeatRead,
  type ProfileRoots,
  type SeatWithoutProfile,
} from "./profile-roots.ts"
import { recordLeftOut } from "./left-out.ts"
import type { LeftOut } from "./recall-shared.ts"
import {
  PROJECTS_DIR,
  MAX_CONTENT_SIZE,
  upsertSession,
  updateSessionStatus,
  updateSessionTail,
  getSession,
  insertMessage,
  insertWrite,
  upsertContent,
  getSessionByPath,
  setIndexMeta,
  getIndexMeta,
  containerRootKey,
} from "./db"
import { DOCUMENT_FOLDERS, OPERATOR_ANSWER_FOLDERS } from "./db-queries"
import type { BeadRecord, JsonlRecord, ToolUse, ClaudeFailureRecord } from "./types"
import { formatBead, extractMarkdownTitle } from "./formatters"

export interface IndexProgress {
  filesProcessed: number
  messagesIndexed: number
  writesIndexed: number
  currentFile: string
}

/** Retention cap for session history: older sessions are not indexed, and the store prunes them whole. */
export const SESSION_RETENTION_DAYS = 42
export const INDEX_WINDOW_DAYS = SESSION_RETENTION_DAYS
export const INDEX_WINDOW_MS = INDEX_WINDOW_DAYS * 24 * 60 * 60 * 1000

// .recall-ignore — quarantine list for the session indexer.
//
// File: ~/.claude/.recall-ignore (one entry per line, # comments allowed,
// blank lines ignored). Each entry is a glob matched against the session
// file's absolute path AND its path relative to PROJECTS_DIR. Use `**`
// for recursive globs. Files matched here are skipped by findSessionFiles
// and therefore never enter the FTS5 index, never surface in recall
// results, and never feed cross-session compounding via search hits.
//
// Quarantine is for forensic content (smoking-gun JSONLs, role-prefix
// emission captures, adversarial corpora) whose mere presence in the
// recall index pumps trigger tokens into future sessions. See
// hub/silvercode/design/ambient-context-safety.md §9 (content quarantine).
let _ignoreCache: { path: string; mtime: number; matchers: ((p: string) => boolean)[] } | null = null

function loadRecallIgnore(): ((p: string) => boolean)[] {
  const claudeDir = process.env.CLAUDE_DIR || path.join(os.homedir(), ".claude")
  const ignorePath = path.join(claudeDir, ".recall-ignore")
  let mtime = 0
  try {
    mtime = fs.statSync(ignorePath).mtime.getTime()
  } catch {
    // silent-fallback-allow: missing .recall-ignore means an empty recall ignore list.
    if (_ignoreCache?.path === ignorePath && _ignoreCache.mtime === 0) return _ignoreCache.matchers
    _ignoreCache = { path: ignorePath, mtime: 0, matchers: [] }
    return []
  }
  if (_ignoreCache?.path === ignorePath && _ignoreCache.mtime === mtime) return _ignoreCache.matchers

  const lines = fs
    .readFileSync(ignorePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))

  const matchers = lines.map((pattern) => {
    // Expand ~ to homedir for absolute-path entries.
    const expanded = pattern.startsWith("~/") ? path.join(os.homedir(), pattern.slice(2)) : pattern
    const glob = new Glob(expanded)
    return (filePath: string): boolean => {
      // Match against absolute path AND currentProjectsDir()-relative path so users
      // can write both "foo.jsonl" and full absolute paths in .recall-ignore
      if (glob.match(filePath)) return true
      const rel = path.relative(currentProjectsDir(), filePath)
      if (rel && !rel.startsWith("..") && glob.match(rel)) return true
      return false
    }
  })

  _ignoreCache = { path: ignorePath, mtime, matchers }
  return matchers
}

export function isRecallIgnored(filePath: string): boolean {
  const matchers = loadRecallIgnore()
  for (const m of matchers) if (m(filePath)) return true
  return false
}

/**
 * Maximum fraction of sessions allowed to be pruned in a single incremental pass
 * without explicit override (--allow-large-prune or RECALL_ALLOW_LARGE_PRUNE=1).
 *
 * Belt-and-suspenders guard against cross-profile transcript data loss or
 * accidental wiping when run against an unexpected directory structure.
 */
export const MAX_PRUNE_SHARE = 0.2

export interface IndexOptions {
  incremental?: boolean // Only index new/updated sessions
  messagesOnly?: boolean // Skip writes table (faster)
  projectRoot?: string // Project root for indexing project sources
  full?: boolean
  force?: boolean
  path?: string
  agBin?: string
  /** Prepared profile roots, so a caller (or a test) can supply ag's answer instead of spawning it. */
  profileRoots?: ProfileRoots
  skipCodex?: boolean
  chunkSize?: number // Number of files per commit chunk (default 50)
  allowLargePrune?: boolean
  windowMs?: number
  /** #41637: wall-clock deadline (Date.now() ms) bounding the transcript indexing phase. */
  runDeadlineMs?: number
  /** Read a long provider transcript that grew whole again only when the indexed version is older than this. */
  rereadLongAfterMs?: number
  onProgress?: (progress: IndexProgress) => void
}

export function currentProjectsDir(): string {
  return process.env.CLAUDE_DIR ? path.join(process.env.CLAUDE_DIR, "projects") : PROJECTS_DIR
}

/**
 * Restricts Claude transcript discovery to valid transcript shapes (A4):
 * 1. Root sessions: <project>/<uuid>.jsonl (no subdirectories)
 * 2. Subagents: <project>/<parentSessionId>/subagents/.../agent-*.jsonl
 *
 * This excludes non-transcript files such as <project>/memory/*.jsonl
 */
export function isTranscriptShape(relativePath: string): boolean {
  const norm = relativePath.replace(/\\/g, "/")
  // Root transcript: <proj>/<name>.jsonl (exactly one slash)
  if (/^[^/]+\/[^/]+\.jsonl$/.test(norm)) {
    return true
  }
  // Subagent transcript: <proj>/<parent>/subagents/**/agent-*.jsonl
  if (/^[^/]+\/[^/]+\/subagents\/(?:.+\/)?agent-[^/]+\.jsonl$/.test(norm)) {
    return true
  }
  return false
}

export async function* findSessionFiles(pdir: string = currentProjectsDir()): AsyncGenerator<string> {
  if (!fs.existsSync(pdir)) {
    throw new Error(`Recall session source is missing: ${pdir}`)
  }

  const glob = new Glob("**/*.jsonl")
  for await (const file of glob.scan({ cwd: pdir, absolute: true })) {
    const rel = path.relative(pdir, file)
    if (!isTranscriptShape(rel)) continue
    if (isRecallIgnored(file)) continue
    yield file
  }
}

/**
 * Every transcript under every claude root, each file paired with the projects dir that holds it, so a file's session
 * id is parsed against its own root rather than against the stock home (#38420).
 */
export async function* findSessionFilesAcross(
  dirs: readonly string[],
): AsyncGenerator<{ file: string; projectsDir: string }> {
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    for await (const file of findSessionFiles(dir)) yield { file, projectsDir: dir }
  }
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16)
}

export function projectPathFromRelative(relativePath: string): string {
  // Convert encoded path like "-Users-beorn-Code-pim-km" to "/Users/beorn/Code/pim/km"
  const first = relativePath.split(path.sep)[0] || relativePath
  return first.replace(/-/g, "/").replace(/^\//, "/")
}

export function extractTextContent(record: JsonlRecord): string | null {
  const parts: string[] = []

  // Handle user messages
  if (record.type === "user" && record.message) {
    const content = record.message.content
    if (typeof content === "string") {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const item of content) {
        if (typeof item === "string") {
          parts.push(item)
        } else if (item && typeof item === "object" && "text" in item) {
          parts.push(String((item as { text: unknown }).text))
        }
      }
    }
  }

  // Handle assistant messages
  if (record.type === "assistant" && record.message) {
    const content = record.message.content
    if (typeof content === "string") {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const item of content) {
        if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>
          // Text blocks
          if (obj.type === "text" && typeof obj.text === "string") {
            parts.push(obj.text)
          }
          // Tool use - include the input as searchable text
          if (obj.type === "tool_use" && obj.input) {
            parts.push(JSON.stringify(obj.input))
          }
          // Thinking blocks
          if (obj.type === "thinking" && typeof obj.thinking === "string") {
            parts.push(obj.thinking)
          }
        }
      }
    }
  }

  // Handle tool results
  if (record.type === "tool_result" && record.content) {
    if (typeof record.content === "string") {
      parts.push(record.content)
    } else if (Array.isArray(record.content)) {
      for (const item of record.content) {
        if (typeof item === "string") {
          parts.push(item)
        } else if (item && typeof item === "object" && "text" in item) {
          parts.push(String((item as { text: unknown }).text))
        }
      }
    }
  }

  return parts.length > 0 ? parts.join("\n") : null
}

export function extractToolInfo(record: JsonlRecord): {
  toolName: string | null
  filePaths: string | null
} {
  let toolName: string | null = null
  const filePaths: string[] = []

  if (record.type === "assistant" && record.message?.content) {
    for (const item of record.message.content) {
      if (item && typeof item === "object" && (item as ToolUse).type === "tool_use") {
        const toolUse = item as ToolUse
        toolName = toolUse.name
        if (toolUse.input?.file_path) {
          filePaths.push(toolUse.input.file_path)
        }
      }
    }
  }

  if (record.toolName) {
    toolName = record.toolName
  }

  return {
    toolName,
    filePaths: filePaths.length > 0 ? filePaths.join(",") : null,
  }
}

export function parseSessionPath(
  relativePath: string,
  filePath?: string,
): { id: string; parentSessionId: string | null; agentId: string | null } {
  const normPath = (filePath ?? relativePath).replace(/\\/g, "/")
  const match = normPath.match(/(?:^|\/)([^/]+)\/subagents\/(?:.+\/)?([^/]+)\.jsonl$/)
  if (match && match[1] && match[2]) {
    const parent = match[1]
    const agent = match[2]
    return {
      id: `${parent}:${agent}`,
      parentSessionId: parent,
      agentId: agent,
    }
  }
  const id = path.basename(filePath ?? relativePath, ".jsonl")
  return {
    id,
    parentSessionId: null,
    agentId: null,
  }
}

const TAIL_BLOCK_SIZE = 4096

/**
 * Prefix of every malformed-record finding on a Claude transcript (33868). A completed line that is not JSON is
 * skipped and recorded under this prefix in the session's `failure_reason`, so the valid records around it stay
 * indexed and the saved cursor moves past it. A session whose recorded failure carries this prefix may resume from
 * its verified tail cursor; any other recorded failure is never tail-eligible.
 */
const MALFORMED_CLAUDE_JSON = "Malformed JSON in Claude transcript"

function computeFingerprint(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex")
}

function computeBlockFingerprint(fd: number, start: number, length: number): string {
  if (length <= 0) return ""
  const buf = Buffer.alloc(length)
  const bytesRead = fs.readSync(fd, buf, 0, length, start)
  return computeFingerprint(buf.subarray(0, bytesRead))
}

function findValidEndOffset(fd: number, totalSize: number, searchFrom = 0): number {
  if (totalSize <= searchFrom) return searchFrom
  const lastByte = Buffer.alloc(1)
  fs.readSync(fd, lastByte, 0, 1, totalSize - 1)
  if (lastByte[0] === 0x0a) {
    return totalSize
  }

  const CHUNK_SIZE = 65536
  let currentEnd = totalSize
  while (currentEnd > searchFrom) {
    const chunkLen = Math.min(CHUNK_SIZE, currentEnd - searchFrom)
    const chunkStart = currentEnd - chunkLen
    const buf = Buffer.alloc(chunkLen)
    fs.readSync(fd, buf, 0, chunkLen, chunkStart)
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl !== -1) {
      return chunkStart + lastNl + 1
    }
    currentEnd = chunkStart
  }
  return 0
}

// Node's readline also cuts at U+2028 and U+2029, which a JSON text may hold as they are.
async function* completeLines(bytes: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8")
  let line = ""
  for await (const chunk of bytes) {
    for (const [at, part] of decoder.write(chunk).split("\n").entries()) {
      if (at > 0) {
        yield line
        line = ""
      }
      line += part
    }
  }
}

export async function indexSessionFile(
  db: Database,
  filePath: string,
  options: IndexOptions = {},
  existingStats?: fs.Stats,
): Promise<{ messages: number; writes: number; issue?: string }> {
  const relativePath = path.relative(currentProjectsDir(), filePath)
  const projectPath = projectPathFromRelative(relativePath)
  let stats: fs.Stats
  if (existingStats) {
    stats = existingStats
  } else {
    try {
      stats = fs.statSync(filePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { messages: 0, writes: 0 }
      }
      throw err
    }
  }
  const mtime = stats.mtime.getTime()

  const sessionInfo = parseSessionPath(relativePath, filePath)
  const sessionId = sessionInfo.id
  const parentSessionId = sessionInfo.parentSessionId
  const agentId = sessionInfo.agentId
  const expectedSessionId = parentSessionId ?? sessionId

  const existing = getSessionByPath(db, filePath) ?? getSessionByPath(db, relativePath) ?? getSession(db, sessionId)

  // Check if we can skip (incremental mode with unchanged file)
  if (options.incremental) {
    if (
      existing &&
      (existing.status == null ||
        existing.status === "complete" ||
        existing.status === "stale-unreadable" ||
        existing.status === "unreadable") &&
      existing.mtime_ms != null &&
      existing.size_bytes != null &&
      existing.mtime_ms === mtime &&
      existing.size_bytes === stats.size
    ) {
      return { messages: 0, writes: 0 }
    }
  }

  // Check if candidate for tail indexing (B2). A session refused for a malformed record before 33868 still holds
  // the good generation it had indexed and that generation's cursor and fingerprints, so a verified append resumes
  // from that cursor instead of re-reading the whole file every pass. Any other recorded failure re-reads in full.
  const malformedBefore =
    existing?.status === "stale-unreadable" && (existing.failure_reason?.startsWith(MALFORMED_CLAUDE_JSON) ?? false)
  let canTailIndex = false
  if (
    !options.force &&
    existing &&
    (existing.status == null || existing.status === "complete" || malformedBefore) &&
    typeof existing.tail_offset === "number" &&
    existing.tail_offset > 0 &&
    typeof existing.head_fingerprint === "string" &&
    existing.head_fingerprint.length > 0 &&
    typeof existing.tail_fingerprint === "string" &&
    existing.tail_fingerprint.length > 0 &&
    stats.size >= existing.tail_offset
  ) {
    if (stats.size === existing.tail_offset) {
      // Size-preserving rewrite: mtime changed but size is identical
      canTailIndex = false
    } else {
      let fd: number | null = null
      try {
        fd = fs.openSync(filePath, "r")
        const offset = existing.tail_offset

        // 1. Byte at offset - 1 must be \n (0x0A)
        const lastByte = Buffer.alloc(1)
        fs.readSync(fd, lastByte, 0, 1, offset - 1)
        if (lastByte[0] === 0x0a) {
          // 2. Head fingerprint of first block [0 .. min(4096, offset)]
          const headLen = Math.min(TAIL_BLOCK_SIZE, offset)
          const currentHeadFp = computeBlockFingerprint(fd, 0, headLen)
          if (currentHeadFp === existing.head_fingerprint) {
            // 3. Tail fingerprint of last block [max(0, offset - 4096) .. offset]
            const tailLen = Math.min(TAIL_BLOCK_SIZE, offset)
            const tailStart = offset - tailLen
            const currentTailFp = computeBlockFingerprint(fd, tailStart, tailLen)
            if (currentTailFp === existing.tail_fingerprint) {
              canTailIndex = true
            }
          }
        }
      } catch {
        canTailIndex = false
      } finally {
        if (fd != null) {
          try {
            fs.closeSync(fd)
          } catch {
            // silent-fallback-allow: ignore error closing already-closed fd during contract check
          }
        }
      }
    }
  }

  // Branch 1: Incremental tail indexing
  if (canTailIndex && existing && typeof existing.tail_offset === "number") {
    const offset = existing.tail_offset
    let fd: number | null = null
    try {
      fd = fs.openSync(filePath, "r")
      const newValidEnd = findValidEndOffset(fd, stats.size, offset)
      if (newValidEnd <= offset) {
        // Partial last line without newline is not consumed until it completes
        return { messages: 0, writes: 0 }
      }

      const newTailLen = Math.min(TAIL_BLOCK_SIZE, newValidEnd)
      const newTailStart = newValidEnd - newTailLen
      const newTailFingerprint = computeBlockFingerprint(fd, newTailStart, newTailLen)

      const stream = fs.createReadStream(filePath, { start: offset, end: newValidEnd - 1 })

      let newMessageCount = 0
      let newWriteCount = 0
      let lastTimestamp: number | null = null
      let extractedCwd: string | null = null
      const seenUuids = new Set<string>()
      const seenWriteHashes = new Set<string>()

      const existingWrites = db
        .prepare("SELECT file_path, content_hash FROM writes WHERE session_id = ?")
        .all(sessionId) as Array<{ file_path: string; content_hash: string }>
      for (const w of existingWrites) {
        seenWriteHashes.add(`${w.file_path}:${w.content_hash}`)
      }

      const spId = "sp_claude_tail_" + Date.now() + "_" + Math.random().toString(36).slice(2)
      db.run(assertSingleStatement(`SAVEPOINT ${spId}`))

      try {
        let lineNum = 0
        let skipped = 0
        let firstSkipped = ""
        for await (const line of completeLines(stream)) {
          lineNum++
          if (!line.trim()) continue

          let record: JsonlRecord
          try {
            record = JSON.parse(line) as JsonlRecord
          } catch (parseErr) {
            // A completed line that is not JSON: skip it, keep the records around it (33868).
            skipped++
            if (skipped === 1) firstSkipped = `line ${lineNum} of the append: ${(parseErr as Error).message}`
            continue
          }

          if (!extractedCwd && record.cwd && typeof record.cwd === "string" && record.cwd.trim().length > 0) {
            extractedCwd = record.cwd.trim()
          }

          if (record.timestamp) {
            lastTimestamp = new Date(record.timestamp).getTime()
          }

          if (record.uuid) {
            if (seenUuids.has(record.uuid)) continue
            seenUuids.add(record.uuid)
          }

          const textContent = extractTextContent(record)
          const { toolName, filePaths } = extractToolInfo(record)

          if (textContent || toolName) {
            const msgUuid = record.uuid ?? null
            insertMessage(
              db,
              msgUuid,
              sessionId,
              record.type,
              textContent,
              toolName,
              filePaths,
              lastTimestamp ?? Date.now(),
            )
            newMessageCount++
          }

          if (!options.messagesOnly && record.type === "assistant" && record.message?.content) {
            for (const item of record.message.content) {
              if (
                item &&
                typeof item === "object" &&
                (item as ToolUse).type === "tool_use" &&
                (item as ToolUse).name === "Write" &&
                (item as ToolUse).input?.file_path &&
                (item as ToolUse).input?.content
              ) {
                const toolUse = item as ToolUse
                const content = toolUse.input.content
                const fp = toolUse.input.file_path
                if (!content || !fp) continue
                const hash = hashContent(content)
                const uniqueKey = `${fp}:${hash}`

                if (seenWriteHashes.has(uniqueKey)) continue
                seenWriteHashes.add(uniqueKey)

                const contentSize = Buffer.byteLength(content, "utf8")
                insertWrite(
                  db,
                  sessionId,
                  relativePath,
                  toolUse.id,
                  record.timestamp || new Date().toISOString(),
                  fp,
                  hash,
                  contentSize,
                  contentSize <= MAX_CONTENT_SIZE ? content : null,
                )
                newWriteCount++
              }
            }
          }
        }

        // The cursor moves past skipped lines too. A finding already on the session is kept as is: a clean append
        // is no proof the earlier hole was repaired, so only a full re-read that covers it clears it.
        const issue =
          skipped === 0
            ? undefined
            : `${MALFORMED_CLAUDE_JSON} after byte ${offset}: skipped ${skipped} record(s), first at ${firstSkipped}`
        updateSessionTail(
          db,
          sessionId,
          newValidEnd,
          newTailFingerprint,
          newMessageCount,
          stats.size,
          mtime,
          Math.max(existing.updated_at, lastTimestamp ?? mtime),
          lastTimestamp,
          extractedCwd,
          issue === undefined ? undefined : { failureReason: issue, failureTime: Date.now() },
        )
        db.run(assertSingleStatement(`RELEASE SAVEPOINT ${spId}`))
        return { messages: newMessageCount, writes: newWriteCount, ...(issue === undefined ? {} : { issue }) }
      } catch (err) {
        db.run(assertSingleStatement(`ROLLBACK TO SAVEPOINT ${spId}`))
        db.run(assertSingleStatement(`RELEASE SAVEPOINT ${spId}`))
        throw err
      }
    } finally {
      if (fd != null) {
        try {
          fs.closeSync(fd)
        } catch {
          // silent-fallback-allow: ignore error closing already-closed fd after tail index
        }
      }
    }
  }

  // Branch 2: Full re-indexing (new session, shrink, rewrite, or contract mismatch)
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, "r")
    const validEnd = findValidEndOffset(fd, stats.size, 0)

    if (validEnd === 0) {
      const spId = "sp_claude_empty_" + Date.now() + "_" + Math.random().toString(36).slice(2)
      db.run(assertSingleStatement(`SAVEPOINT ${spId}`))
      try {
        db.prepare("DELETE FROM messages WHERE session_id = ?").run(sessionId)
        db.prepare("DELETE FROM writes WHERE session_id = ?").run(sessionId)
        upsertSession(db, sessionId, projectPath, filePath, mtime, mtime, 0, null, {
          status: "complete",
          sizeBytes: stats.size,
          mtimeMs: mtime,
          lastEventAtMs: null,
          parentSessionId,
          agentId,
          tailOffset: 0,
          headFingerprint: null,
          tailFingerprint: null,
        })
        db.run(assertSingleStatement(`RELEASE SAVEPOINT ${spId}`))
      } catch (err) {
        db.run(assertSingleStatement(`ROLLBACK TO SAVEPOINT ${spId}`))
        db.run(assertSingleStatement(`RELEASE SAVEPOINT ${spId}`))
        throw err
      }
      return { messages: 0, writes: 0 }
    }

    const headLen = Math.min(TAIL_BLOCK_SIZE, validEnd)
    const headFingerprint = computeBlockFingerprint(fd, 0, headLen)

    const tailLen = Math.min(TAIL_BLOCK_SIZE, validEnd)
    const tailStart = validEnd - tailLen
    const tailFingerprint = computeBlockFingerprint(fd, tailStart, tailLen)

    const stream = fs.createReadStream(filePath, { start: 0, end: validEnd - 1 })

    let firstTimestamp: number | null = null
    let lastTimestamp: number | null = null
    let messageCount = 0
    let writeCount = 0
    let extractedCwd: string | null = null
    const seenUuids = new Set<string>()
    const seenWriteHashes = new Set<string>()

    let mismatchedRecords = 0
    let lastMismatchedSessionId: string | null = null

    const spId = "sp_claude_full_" + Date.now() + "_" + Math.random().toString(36).slice(2)
    db.run(assertSingleStatement(`SAVEPOINT ${spId}`))

    try {
      db.prepare("DELETE FROM messages WHERE session_id = ?").run(sessionId)
      db.prepare("DELETE FROM writes WHERE session_id = ?").run(sessionId)

      let lineNum = 0
      let parsed = 0
      let skipped = 0
      let firstSkipped = ""
      let firstSkippedError: unknown = null
      for await (const line of completeLines(stream)) {
        lineNum++
        if (!line.trim()) continue

        let record: JsonlRecord
        try {
          record = JSON.parse(line) as JsonlRecord
        } catch (parseErr) {
          // A completed line that is not JSON: skip it, keep the records around it (33868).
          skipped++
          if (skipped === 1) {
            firstSkipped = `line ${lineNum}: ${(parseErr as Error).message}`
            firstSkippedError = parseErr
          }
          continue
        }
        parsed++

        if (!extractedCwd && record.cwd && typeof record.cwd === "string" && record.cwd.trim().length > 0) {
          extractedCwd = record.cwd.trim()
        }

        if (record.sessionId && record.sessionId !== expectedSessionId) {
          mismatchedRecords++
          lastMismatchedSessionId = record.sessionId
        }

        const hasRecordTimestamp = !!record.timestamp
        const timestamp = record.timestamp ? new Date(record.timestamp).getTime() : Date.now()
        if (hasRecordTimestamp) {
          if (firstTimestamp === null) firstTimestamp = timestamp
          lastTimestamp = timestamp
        }

        if (record.uuid) {
          if (seenUuids.has(record.uuid)) continue
          seenUuids.add(record.uuid)
        }

        const textContent = extractTextContent(record)
        const { toolName, filePaths } = extractToolInfo(record)

        if (textContent || toolName) {
          const msgUuid = record.uuid ?? null
          insertMessage(db, msgUuid, sessionId, record.type, textContent, toolName, filePaths, timestamp)
          messageCount++
        }

        if (!options.messagesOnly && record.type === "assistant" && record.message?.content) {
          for (const item of record.message.content) {
            if (
              item &&
              typeof item === "object" &&
              (item as ToolUse).type === "tool_use" &&
              (item as ToolUse).name === "Write" &&
              (item as ToolUse).input?.file_path &&
              (item as ToolUse).input?.content
            ) {
              const toolUse = item as ToolUse
              const content = toolUse.input.content
              const fp = toolUse.input.file_path
              if (!content || !fp) continue
              const hash = hashContent(content)
              const uniqueKey = `${fp}:${hash}`

              if (seenWriteHashes.has(uniqueKey)) continue
              seenWriteHashes.add(uniqueKey)

              const contentSize = Buffer.byteLength(content, "utf8")

              insertWrite(
                db,
                sessionId,
                relativePath,
                toolUse.id,
                record.timestamp || new Date().toISOString(),
                fp,
                hash,
                contentSize,
                contentSize <= MAX_CONTENT_SIZE ? content : null,
              )
              writeCount++
            }
          }
        }
      }

      if (mismatchedRecords > 0) {
        console.warn(
          `[recall] Warning: ${mismatchedRecords} record(s) in ${relativePath} had mismatched sessionId (last: "${lastMismatchedSessionId}", expected: "${expectedSessionId}"). Ignored.`,
        )
      }

      // Skipped records salvage a source with no clean generation yet. They never replace an index that holds
      // one (rows indexed with no recorded finding): that refusal rolls back and keeps the old rows, as before.
      // A source with no valid record at all is not salvaged either.
      const holdsCleanGeneration =
        existing != null &&
        existing.message_count > 0 &&
        !((existing.status == null || existing.status === "complete") && existing.failure_reason != null)
      if (skipped > 0 && (parsed === 0 || holdsCleanGeneration)) {
        throw new Error(`${MALFORMED_CLAUDE_JSON} at ${firstSkipped}`, { cause: firstSkippedError })
      }
      const issue =
        skipped === 0 ? undefined : `${MALFORMED_CLAUDE_JSON}: skipped ${skipped} record(s), first at ${firstSkipped}`

      const isShrink = existing && existing.tail_offset != null && stats.size < existing.tail_offset
      upsertSession(
        db,
        sessionId,
        projectPath,
        filePath,
        firstTimestamp || mtime,
        lastTimestamp || mtime,
        messageCount,
        null,
        {
          status: "complete",
          sizeBytes: stats.size,
          mtimeMs: mtime,
          lastEventAtMs: lastTimestamp,
          parentSessionId,
          agentId,
          cwd: extractedCwd ?? existing?.cwd ?? null,
          tailOffset: validEnd,
          headFingerprint,
          tailFingerprint,
          shrinkOldCount: isShrink ? (existing?.message_count ?? null) : null,
          shrinkNewCount: isShrink ? messageCount : null,
          // A full re-read covers the whole source, so it records this pass's finding or clears an earlier one.
          failureReason: issue ?? null,
          failureTime: issue === undefined ? null : Date.now(),
        },
      )
      db.run(assertSingleStatement(`RELEASE SAVEPOINT ${spId}`))
      return { messages: messageCount, writes: writeCount, ...(issue === undefined ? {} : { issue }) }
    } catch (err) {
      db.run(assertSingleStatement(`ROLLBACK TO SAVEPOINT ${spId}`))
      db.run(assertSingleStatement(`RELEASE SAVEPOINT ${spId}`))
      throw err
    }
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd)
      } catch {
        // silent-fallback-allow: ignore error closing already-closed fd after full index
      }
    }
  }
}

/** What one claude transcript directory contributed, so "no results" can name the roots it did and did not read. */
export interface ClaudeRootReport {
  root: string
  readable: boolean
  /** Present when the root was not read: missing, or refused by the filesystem. */
  reason?: string
  files: number
  skippedOld: number
  skippedUnchanged: number
  vanished: number
}

export interface IndexResult {
  files: number
  messages: number
  writes: number
  skippedOld: number
  /** Every claude transcript directory this run read (stock home plus each ag profile home), with its own counts. */
  claudeRoots?: ClaudeRootReport[]
  leftOut?: LeftOut
  /** Declared seats checked against ag's profile roots, so a seat whose words cannot be read is named (#38420). */
  seatProfiles?: {
    /** Seats the habitat's published plan declares. */
    declared: number
    /** Of those, the ones whose provider ag gives a profile root, so a profile could be missing. */
    checked: number
    source: string | null
    /** The plan was found and could not be used: the caller says so rather than reporting "no seats". */
    failure?: string
    unreadable: SeatWithoutProfile[]
  }
  beads: number
  sessionMemory: number
  projectMemory: number
  docs: number
  claudeMd: number
  research: number
  /** 45130: doc rows dropped because their project (worktree) path no longer exists, and how many paths. */
  removedProjectDocs: { paths: number; rows: number }
  projectKeys: ProjectKeyMove
  codexSessions?: number
  codexMessages?: number
  codexSkipped?: number
  codexWaiting?: number
  codexUnreadable?: number
  codexErrors?: number
  codexFailures?: CodexFailureRecord[]
  codexReasonCounts?: Record<string, number>
  claudeSkipped?: number
  claudeVanished?: number
  claudeFailures?: ClaudeFailureRecord[]
  pruned?: number
  /** Set when the incremental pass refused to prune because it would exceed the max prune share. */
  pruneRefused?: { count: number; total: number }
  /** #41637: set when transcript indexing stopped cleanly at `runDeadlineMs` so the next run resumes. */
  stoppedAtBudget?: {
    readonly phase: "claude" | "provider"
    readonly filesIndexed: number
    readonly messagesIndexed: number
    readonly filesRemaining: number
  }
}

/**
 * Prune sessions and related data older than the cutoff time
 */
export function pruneOldSessions(
  db: Database,
  cutoffTime: number,
  protectedSessionIds: ReadonlySet<string> = new Set(),
): { sessions: number; messages: number; writes: number } {
  // Get sessions to prune
  const oldSessions = db
    .prepare(`
    SELECT id FROM sessions WHERE updated_at < ?
  `)
    .all(cutoffTime) as { id: string }[]

  if (oldSessions.length === 0) {
    return { sessions: 0, messages: 0, writes: 0 }
  }

  const sessionIds = oldSessions.map((s) => s.id).filter((id) => !protectedSessionIds.has(id))
  if (sessionIds.length === 0) return { sessions: 0, messages: 0, writes: 0 }

  return deleteSessions(db, sessionIds)
}

/**
 * The messages_ad trigger issues the FTS5 `delete` command that keeps the external-content
 * index exact when a row goes away. A schema without it (an index older than the trigger, or a
 * hand-built fixture) would leave stale rows in messages_fts, so the targeted prune refuses
 * before deleting anything rather than paying a whole-index rebuild to repair drift (40965).
 */
function assertFtsDeleteMaintenance(db: Database): void {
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

function deleteSessions(
  db: Database,
  sessionIds: readonly string[],
): { sessions: number; messages: number; writes: number } {
  assertFtsDeleteMaintenance(db)

  const placeholders = sessionIds.map(() => "?").join(",")
  db.run("SAVEPOINT recall_delete_sessions")
  try {
    const messages = db
      .prepare(assertSingleStatement(`DELETE FROM messages WHERE session_id IN (${placeholders})`))
      .run(...sessionIds).changes
    const writes = db
      .prepare(assertSingleStatement(`DELETE FROM writes WHERE session_id IN (${placeholders})`))
      .run(...sessionIds).changes
    db.prepare(assertSingleStatement(`DELETE FROM sessions WHERE id IN (${placeholders})`)).run(...sessionIds)
    db.run("RELEASE recall_delete_sessions")
    return { sessions: sessionIds.length, messages, writes }
  } catch (err) {
    if (db.inTransaction) {
      db.run("ROLLBACK TO recall_delete_sessions")
      db.run("RELEASE recall_delete_sessions")
    }
    throw err
  }
}

/**
 * Prune sessions whose jsonl_path now matches a .recall-ignore entry.
 * Run on every rebuild (full or incremental) so quarantine takes effect
 * the first time the indexer runs after the ignore file is updated.
 *
 * The three deletes are one unit: messages_ad keeps messages_fts exact per row, so no rebuild is
 * needed here, but a failure between deletes must not leave a session half-pruned. SAVEPOINT nests
 * safely when the caller already holds a transaction (40965).
 */
export function pruneIgnoredSessions(
  db: Database,
  protectedSessionIds: ReadonlySet<string> = new Set(),
): { sessions: number; messages: number; writes: number } {
  const allSessions = db.prepare(`SELECT id, jsonl_path FROM sessions`).all() as {
    id: string
    jsonl_path: string
  }[]

  const ignoredIds: string[] = []
  for (const s of allSessions) {
    const abs = path.isAbsolute(s.jsonl_path) ? s.jsonl_path : path.join(currentProjectsDir(), s.jsonl_path)
    if (!protectedSessionIds.has(s.id) && isRecallIgnored(abs)) ignoredIds.push(s.id)
  }

  if (ignoredIds.length === 0) return { sessions: 0, messages: 0, writes: 0 }

  return deleteSessions(db, ignoredIds)
}

/**
 * Read the first line of a file in a bounded memory buffer (default 4KB).
 * Avoids reading multi-gigabyte files into memory.
 */
export function readFirstLineBounded(filePath: string, maxBytes = 4096): string | null {
  const stat = fs.statSync(filePath)
  const len = Math.min(stat.size, maxBytes)
  if (len === 0) return null
  const fd = fs.openSync(filePath, "r")
  try {
    const buf = Buffer.alloc(len)
    const bytesRead = fs.readSync(fd, buf, 0, len, 0)
    if (bytesRead === 0) return null
    const text = buf.toString("utf8", 0, bytesRead)
    const newline = text.indexOf("\n")
    return newline !== -1 ? text.slice(0, newline) : text
  } finally {
    fs.closeSync(fd)
  }
}

function recordClaudeFailure(
  db: Database,
  sessionId: string,
  filePath: string,
  errMsg: string,
  meta?: { parentSessionId?: string | null; agentId?: string | null },
  stats?: fs.Stats,
): void {
  const existing = getSession(db, sessionId)
  const now = Date.now()
  let fileStats = stats
  if (!fileStats) {
    try {
      fileStats = fs.statSync(filePath)
    } catch {
      // ignore
    }
  }
  const mtime = fileStats ? fileStats.mtime.getTime() : now
  const size = fileStats ? fileStats.size : null
  if (existing) {
    updateSessionStatus(db, sessionId, "stale-unreadable", {
      failureReason: errMsg,
      failureTime: now,
      mtimeMs: mtime,
      sizeBytes: size,
    })
  } else {
    const relativePath = path.relative(currentProjectsDir(), filePath)
    const projectPath = projectPathFromRelative(relativePath)
    upsertSession(db, sessionId, projectPath, filePath, mtime, mtime, 0, null, {
      status: "stale-unreadable",
      failureReason: errMsg,
      failureTime: now,
      mtimeMs: mtime,
      sizeBytes: size,
      parentSessionId: meta?.parentSessionId,
      agentId: meta?.agentId,
    })
  }
}

export interface ProjectDiscoveryResult {
  discovered: string[]
  vanished: string[]
}

export function discoverProjectCwds(
  db: Database,
  options: { windowMs?: number; now?: number } = {},
): ProjectDiscoveryResult {
  const windowMs = options.windowMs ?? 7 * 24 * 60 * 60 * 1000 // 7 days default
  const cutoff = (options.now ?? Date.now()) - windowMs

  const rows = db
    .prepare("SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL AND updated_at >= ?")
    .all(cutoff) as Array<{ cwd: string }>

  const discovered: string[] = []
  const vanished: string[] = []

  for (const r of rows) {
    const cwd = r.cwd.trim()
    if (!cwd) continue
    try {
      if (fs.existsSync(cwd) && fs.statSync(cwd).isDirectory()) {
        discovered.push(cwd)
      } else {
        vanished.push(cwd)
      }
    } catch {
      // silent-fallback-allow: stat failure on vanished or inaccessible project cwd directory
      vanished.push(cwd)
    }
  }

  const uniqueDiscovered = [...new Set(discovered)]
  const uniqueVanished = [...new Set(vanished)]

  return { discovered: uniqueDiscovered, vanished: uniqueVanished }
}

export async function rebuildIndex(db: Database, options: IndexOptions = {}): Promise<IndexResult> {
  const startTime = Date.now()
  const cutoffTime = options.full ? undefined : Date.now() - INDEX_WINDOW_MS

  // A7: Configure connection PRAGMAs for index throughput
  db.run("PRAGMA synchronous = NORMAL;")
  db.run("PRAGMA cache_size = -64000;")

  if (options.force && !options.path) {
    throw new Error("--force is only permitted when an explicit --path is specified")
  }

  // B3: last_rebuild is never blanked during runs; run_started_at is set on index run start (25104, 25158 B3)
  if (!options.path) {
    setIndexMeta(db, "run_started_at", new Date(startTime).toISOString())
  }

  if (options.projectRoot && !fs.statSync(options.projectRoot).isDirectory()) {
    throw new Error(`Recall project source is not a directory: ${options.projectRoot}`)
  }

  const excludedProviders = excludedTranscriptProviders(options.skipCodex)
  const seenSessionIds = new Set<string>()
  const protectedProviderSessionIds = new Set<string>()

  let isClaudeTarget = false
  if (options.path) {
    const absPath = path.resolve(options.path)
    if (!fs.existsSync(absPath)) {
      throw new Error(`Specified path does not exist: ${absPath}`)
    }
    if (absPath.startsWith(path.resolve(currentProjectsDir()))) {
      isClaudeTarget = true
    } else {
      try {
        const firstLine = readFirstLineBounded(absPath, 4096)
        if (firstLine) {
          const parsed = JSON.parse(firstLine) as { type?: unknown }
          if (parsed.type === "user" || parsed.type === "assistant") {
            isClaudeTarget = true
          }
        }
      } catch (err) {
        if (err instanceof SyntaxError) {
          // not JSON in first line -> not a Claude transcript
        } else {
          const sessionInfo = parseSessionPath(path.relative(currentProjectsDir(), absPath), absPath)
          const baseSessionId = sessionInfo.id
          const existing = getSession(db, baseSessionId)
          if (existing) {
            updateSessionStatus(db, baseSessionId, "stale-unreadable", {
              failureReason: (err as Error).message,
              failureTime: Date.now(),
            })
            seenSessionIds.add(baseSessionId)
            isClaudeTarget = true
          } else {
            throw new Error(`Failed to read path ${absPath}: ${(err as Error).message}`, { cause: err })
          }
        }
      }
    }
  }

  // Pre-flight ag binary and schema readiness before any index modification (A3: reuse catalog)
  let preloadedCatalog: CodexCatalog | undefined
  if (options.path && !isClaudeTarget && excludedProviders.size === 3) {
    throw new Error(`Provider transcript path ${options.path} is excluded by RECALL_SKIP_PROVIDER_TRANSCRIPTS=1`)
  }
  if ((!options.path || !isClaudeTarget) && excludedProviders.size < 3) {
    preloadedCatalog = await validateAgReadiness(options.agBin)
  }

  let totalFiles = 0
  let totalMessages = 0
  let totalWrites = 0
  let skippedOld = 0
  let claudeSkipped = 0
  let claudeVanished = 0
  let prunedCount = 0
  let pruneRefused: IndexResult["pruneRefused"]
  let stoppedAtBudget: IndexResult["stoppedAtBudget"]
  const claudeFailures: ClaudeFailureRecord[] = []
  /** Every claude root this run considered, and what it gave; the caller prints it so a thin result names its roots. */
  const claudeRootReports = new Map<string, ClaudeRootReport>()
  let profileRoots: ProfileRoots = { roots: [], failures: [] }
  let declaredSeats: DeclaredSeatRead = { seats: [], source: null }
  let seatCheck: DeclaredSeatCheck = { checked: 0, unreadable: [] }

  // Index Claude session files
  if (!options.path) {
    // Migration: Rewrite legacy relative jsonl_path rows to absolute paths when found in currentProjectsDir()
    const relativeRows = db
      .prepare("SELECT id, jsonl_path FROM sessions WHERE jsonl_path IS NOT NULL AND jsonl_path NOT LIKE 'codex:%'")
      .all() as Array<{ id: string; jsonl_path: string }>

    let unresolvedRelativeCount = 0
    const pdir = currentProjectsDir()

    for (const r of relativeRows) {
      if (path.isAbsolute(r.jsonl_path)) continue

      const candidateAbsPath = path.resolve(pdir, r.jsonl_path)
      if (fs.existsSync(candidateAbsPath)) {
        db.prepare("UPDATE sessions SET jsonl_path = ? WHERE id = ?").run(candidateAbsPath, r.id)
      } else {
        unresolvedRelativeCount++
      }
    }

    if (unresolvedRelativeCount > 0) {
      console.warn(
        `[recall] Warning: ${unresolvedRelativeCount} legacy session(s) have relative paths that could not be resolved against ${pdir}. They will remain relative and exempt from incremental pruning. Run with --rebuild or from their original CLAUDE_DIR to resolve.`,
      )
    }

    const existingSessionMap = new Map<
      string,
      { status: string | null; mtime_ms: number | null; size_bytes: number | null }
    >()
    if (options.incremental) {
      const rows = db
        .prepare("SELECT jsonl_path, status, mtime_ms, size_bytes FROM sessions WHERE jsonl_path IS NOT NULL")
        .all() as Array<{
        jsonl_path: string
        status: string | null
        mtime_ms: number | null
        size_bytes: number | null
      }>
      for (const r of rows) {
        existingSessionMap.set(r.jsonl_path, r)
      }
    }

    const chunkSize = options.chunkSize ?? 50
    let inTransaction = false
    let uncommittedFiles = 0

    // #38420: a seat launched through ag runs under a provider profile home, so the stock ~/.claude is only one of
    // the roots to read. ag owns that mapping; we ask it and never write a path of our own.
    profileRoots = options.profileRoots ?? (await profileRootsFromAg(options.agBin))
    // #38420: a seat the habitat declares but whose profile cannot be read is the reason its own words are missing,
    // so name it in the same run instead of returning a thin answer with no explanation.
    declaredSeats = readDeclaredSeats()
    seatCheck = checkDeclaredSeats(declaredSeats.seats, profileRoots)
    // #38420: profile homes link their `projects/` at one store, so dedupe on the canonical path, never the name.
    const claudeRoots = [canonicalRootPath(pdir), ...claudeProjectDirs(profileRoots)].filter(
      (dir, at, all) => all.indexOf(dir) === at,
    )
    for (const root of claudeRoots) {
      let readable = false
      let reason: string | undefined
      try {
        readable = fs.statSync(root).isDirectory()
        if (!readable) reason = "not a directory"
      } catch (err) {
        reason = fs.existsSync(root) ? `unreadable: ${(err as Error).message}` : "missing"
      }
      claudeRootReports.set(root, { root, readable, reason, files: 0, skippedOld: 0, skippedUnchanged: 0, vanished: 0 })
    }
    // A missing stock root is only fatal when nothing else is readable: a hosted seat may never have run a stock
    // claude at all, while a machine with no readable root would publish a fresh empty corpus that reads as
    // "nothing was ever recorded". A missing profile root is named, never fatal (@cto 96afab5d).
    if (![...claudeRootReports.values()].some((report) => report.readable)) {
      throw new Error(`Recall session source is missing: ${pdir}`)
    }
    for (const [root, report] of claudeRootReports) {
      if (report.readable) continue
      console.warn(`[recall] claude root not read: ${root} (${report.reason ?? "unknown"})`)
    }

    const ensureTransaction = () => {
      if (!inTransaction) {
        db.run("BEGIN IMMEDIATE")
        inTransaction = true
        uncommittedFiles = 0
      }
    }

    const commitChunk = () => {
      if (inTransaction) {
        db.run("COMMIT")
        inTransaction = false
        uncommittedFiles = 0
      }
    }

    try {
      const claudeCandidates: Array<{ file: string; projectsDir: string }> = []
      for await (const entry of findSessionFilesAcross(claudeRoots)) {
        claudeCandidates.push(entry)
      }
      for (let candidateIndex = 0; candidateIndex < claudeCandidates.length; candidateIndex++) {
        if (options.runDeadlineMs !== undefined && Date.now() >= options.runDeadlineMs) {
          commitChunk()
          stoppedAtBudget = {
            phase: "claude",
            filesIndexed: totalFiles,
            messagesIndexed: totalMessages,
            filesRemaining: claudeCandidates.length - candidateIndex,
          }
          break
        }
        const { file: sessionFile, projectsDir } = claudeCandidates[candidateIndex]!
        const rootReport = claudeRootReports.get(projectsDir)
        // Skip sessions older than the retention cap
        let stats: fs.Stats
        try {
          stats = fs.statSync(sessionFile)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            claudeVanished++
            if (rootReport !== undefined) rootReport.vanished++
            continue
          }
          throw err
        }
        if (cutoffTime !== undefined && stats.mtime.getTime() < cutoffTime) {
          skippedOld++
          if (rootReport !== undefined) rootReport.skippedOld++
          continue
        }

        totalFiles++
        if (rootReport !== undefined) rootReport.files++
        const relativePath = path.relative(projectsDir, sessionFile)
        const sessionInfo = parseSessionPath(relativePath, sessionFile)
        seenSessionIds.add(sessionInfo.id)

        if (options.incremental) {
          const existing = existingSessionMap.get(sessionFile) ?? existingSessionMap.get(relativePath)
          if (
            existing &&
            (existing.status == null ||
              existing.status === "complete" ||
              existing.status === "stale-unreadable" ||
              existing.status === "unreadable") &&
            existing.mtime_ms != null &&
            existing.size_bytes != null &&
            existing.mtime_ms === stats.mtime.getTime() &&
            existing.size_bytes === stats.size
          ) {
            claudeSkipped++
            if (rootReport !== undefined) rootReport.skippedUnchanged++
            continue
          }
        }

        options.onProgress?.({
          filesProcessed: totalFiles,
          messagesIndexed: totalMessages,
          writesIndexed: totalWrites,
          currentFile: relativePath,
        })

        ensureTransaction()
        try {
          const { messages, writes, issue } = await indexSessionFile(db, sessionFile, options, stats)
          totalMessages += messages
          totalWrites += writes
          if (issue !== undefined) claudeFailures.push({ id: sessionInfo.id, file: relativePath, reason: issue })
        } catch (err) {
          const errMsg = (err as Error).message || String(err)
          recordClaudeFailure(
            db,
            sessionInfo.id,
            sessionFile,
            errMsg,
            {
              parentSessionId: sessionInfo.parentSessionId,
              agentId: sessionInfo.agentId,
            },
            stats,
          )
          seenSessionIds.add(sessionInfo.id)
          claudeFailures.push({
            id: sessionInfo.id,
            file: relativePath,
            reason: errMsg,
          })
        }

        uncommittedFiles++
        if (uncommittedFiles >= chunkSize) {
          commitChunk()
        }
      }

      commitChunk()
    } finally {
      if (inTransaction) {
        try {
          db.run("ROLLBACK")
        } catch {}
        inTransaction = false
      }
    }
  } else if (isClaudeTarget && options.path) {
    totalFiles++
    const absPath = path.resolve(options.path)
    const relativePath = path.relative(currentProjectsDir(), absPath)
    const sessionInfo = parseSessionPath(relativePath, absPath)
    seenSessionIds.add(sessionInfo.id)
    options.onProgress?.({
      filesProcessed: totalFiles,
      messagesIndexed: totalMessages,
      writesIndexed: totalWrites,
      currentFile: relativePath,
    })

    db.run("BEGIN IMMEDIATE")
    try {
      const { messages, writes, issue } = await indexSessionFile(db, absPath, options)
      totalMessages += messages
      totalWrites += writes
      if (issue !== undefined) claudeFailures.push({ id: sessionInfo.id, file: relativePath, reason: issue })
      db.run("COMMIT")
    } catch (err) {
      const errMsg = (err as Error).message || String(err)
      recordClaudeFailure(db, sessionInfo.id, absPath, errMsg, {
        parentSessionId: sessionInfo.parentSessionId,
        agentId: sessionInfo.agentId,
      })
      seenSessionIds.add(sessionInfo.id)
      claudeFailures.push({
        id: sessionInfo.id,
        file: relativePath,
        reason: errMsg,
      })
      db.run("COMMIT")
    }
  }

  // Index Codex transcripts via ag transcript export
  let codexSessions = 0
  let codexMessages = 0
  let codexSkipped = 0
  let codexWaiting = 0
  let codexUnreadable = 0
  let codexErrors = 0
  let codexFailures: CodexFailureRecord[] = []
  let codexReasonCounts: Record<string, number> = {}
  let tooOld: readonly string[] = []

  if (stoppedAtBudget === undefined && (!options.path || !isClaudeTarget)) {
    const codexResult = await indexCodexTranscripts(
      db,
      {
        incremental: options.incremental,
        full: options.full,
        force: options.force,
        path: options.path,
        projectRoot: options.projectRoot,
        agBin: options.agBin,
        catalog: preloadedCatalog,
        skipCodex: options.skipCodex,
        cutoffTime: options.full ? undefined : cutoffTime,
        deadlineMs: options.runDeadlineMs,
        rereadLongAfterMs: options.rereadLongAfterMs,
        onProgress: (p) => {
          options.onProgress?.({
            filesProcessed: totalFiles + p.sessionsProcessed,
            messagesIndexed: totalMessages + p.messagesIndexed,
            writesIndexed: totalWrites,
            currentFile: p.currentSession ?? "",
          })
        },
      },
      excludedProviders,
    )
    codexSessions = codexResult.sessions
    codexMessages = codexResult.rows
    codexSkipped = codexResult.skipped
    codexWaiting = codexResult.waiting.length
    codexUnreadable = codexResult.unreadable
    codexErrors = codexResult.errors
    codexFailures = codexResult.failures
    codexReasonCounts = codexResult.reasonCounts
    tooOld = codexResult.tooOld ?? []
    totalFiles += codexSessions
    totalMessages += codexMessages
    if (codexResult.indexedSessionIds) {
      for (const sid of codexResult.indexedSessionIds) {
        seenSessionIds.add(sid)
      }
    }
    if (codexResult.retainedSessionIds) {
      for (const sid of codexResult.retainedSessionIds) {
        protectedProviderSessionIds.add(sid)
        seenSessionIds.add(sid)
      }
    }
    if (codexResult.stoppedAtBudget !== undefined) {
      stoppedAtBudget = {
        phase: "provider",
        filesIndexed: totalFiles,
        messagesIndexed: totalMessages,
        filesRemaining: codexResult.stoppedAtBudget.sessionsRemaining,
      }
    }
  }

  // Index project sources only during corpus rebuilds.
  const projectSourceResult = {
    beads: 0,
    sessionMemory: 0,
    projectMemory: 0,
    docs: 0,
    claudeMd: 0,
    research: 0,
    removedProjectDocs: { paths: 0, rows: 0 },
    projectKeys: { moved: 0, withoutProject: 0, taken: 0 },
  }

  if (!options.path && stoppedAtBudget === undefined) {
    projectSourceResult.projectKeys = moveRowsToProjectKeys(db)
    // B3: Timer run indexes project sources for every project it discovers under the same writer
    const projectRootsToIndex = new Set<string>()
    if (options.projectRoot) {
      projectRootsToIndex.add(path.resolve(options.projectRoot))
    }

    const { discovered } = discoverProjectCwds(db, {
      windowMs: options.full ? Infinity : options.windowMs,
    })
    for (const root of discovered) {
      projectRootsToIndex.add(path.resolve(root))
    }

    for (const projectPath of projectRootsToIndex) {
      const res = indexProjectSources(db, projectPath)
      projectSourceResult.beads += res.beads
      projectSourceResult.sessionMemory += res.sessionMemory
      projectSourceResult.projectMemory += res.projectMemory
      projectSourceResult.docs += res.docs
      projectSourceResult.claudeMd += res.claudeMd
      projectSourceResult.research += res.research
    }

    // 45130: a removed worktree is never walked again, so indexDocs' per-project reconcile cannot see
    // its rows; drop docs whose project path no longer exists here, once per complete project pass.
    projectSourceResult.removedProjectDocs = pruneRemovedProjectDocs(db)

    // Prune unreferenced sessions after all sources (Claude + Codex) have been indexed
    if (!options.incremental && !options.path) {
      const allDbSessions = db.prepare("SELECT id FROM sessions").all() as { id: string }[]
      let unreferencedIds = allDbSessions.map((s) => s.id).filter((id) => !seenSessionIds.has(id))
      unreferencedIds = unreferencedIds.filter((id) => !excludedProviders.has(id.split(":")[0] ?? ""))
      if (unreferencedIds.length > 0) deleteSessions(db, unreferencedIds)
      pruneIgnoredSessions(db, protectedProviderSessionIds)
    } else if (!options.path) {
      if (cutoffTime !== undefined) {
        pruneOldSessions(db, cutoffTime, protectedProviderSessionIds)
      }
      pruneIgnoredSessions(db, protectedProviderSessionIds)

      // A8: Safe two-miss pruning of vanished files in incremental mode
      if (options.incremental) {
        const dbSessions = db
          .prepare("SELECT id, jsonl_path, status FROM sessions WHERE jsonl_path IS NOT NULL")
          .all() as Array<{ id: string; jsonl_path: string; status: string | null }>

        const toPrune: Array<{ id: string; jsonl_path: string }> = []

        for (const s of dbSessions) {
          if (protectedProviderSessionIds.has(s.id)) continue
          if (seenSessionIds.has(s.id)) {
            if (s.status === "stale-missing") {
              updateSessionStatus(db, s.id, "complete")
            }
            continue
          }
          if (excludedProviders.has(s.id.split(":")[0] ?? "")) {
            continue
          }

          // A8: Rows with relative jsonl_path that could not be resolved are exempt from incremental pruning
          if (!path.isAbsolute(s.jsonl_path)) {
            continue
          }

          if (!fs.existsSync(s.jsonl_path)) {
            if (s.status !== "stale-missing") {
              // Miss 1: mark stale-missing, remains searchable
              updateSessionStatus(db, s.id, "stale-missing")
            } else {
              // Miss 2: candidate for pruning
              toPrune.push(s)
            }
          } else {
            // File exists on disk at its absolute path; un-mark if previously marked stale-missing
            if (s.status === "stale-missing") {
              updateSessionStatus(db, s.id, "complete")
            }
          }
        }

        const totalSessions = dbSessions.length
        const pruneShare = totalSessions > 0 ? toPrune.length / totalSessions : 0
        const allowLarge = options.allowLargePrune || process.env.RECALL_ALLOW_LARGE_PRUNE === "1"

        if (toPrune.length > 1 && pruneShare > MAX_PRUNE_SHARE && !allowLarge) {
          pruneRefused = { count: toPrune.length, total: totalSessions }
          console.warn(
            `[recall] Refusing to prune ${toPrune.length} of ${totalSessions} sessions (${Math.round(pruneShare * 100)}%): would exceed max prune share of ${Math.round(MAX_PRUNE_SHARE * 100)}%. First paths to prune:\n${toPrune
              .slice(0, 5)
              .map((p) => `  ${p.jsonl_path}`)
              .join("\n")}\nPass --allow-large-prune or set RECALL_ALLOW_LARGE_PRUNE=1 to override.`,
          )
        } else {
          for (const s of toPrune) {
            db.prepare("DELETE FROM messages WHERE session_id = ?").run(s.id)
            db.prepare("DELETE FROM writes WHERE session_id = ?").run(s.id)
            db.prepare("DELETE FROM sessions WHERE id = ?").run(s.id)
            prunedCount++
          }
        }

        if (prunedCount > 0) {
          console.log(`pruned: ${prunedCount}`)
        }
      }
    }

    // Store metadata
    const duration = Date.now() - startTime
    setIndexMeta(db, "rebuild_duration_ms", String(duration))
    setIndexMeta(db, "total_files", String(totalFiles))
    setIndexMeta(db, "total_messages", String(totalMessages))
    setIndexMeta(db, "total_beads", String(projectSourceResult.beads))
    setIndexMeta(db, "total_session_memory", String(projectSourceResult.sessionMemory))
    setIndexMeta(db, "total_project_memory", String(projectSourceResult.projectMemory))
    setIndexMeta(db, "total_docs", String(projectSourceResult.docs))
    setIndexMeta(db, "total_claude_md", String(projectSourceResult.claudeMd))
    setIndexMeta(db, "total_research", String(projectSourceResult.research))
    if (prunedCount > 0) {
      setIndexMeta(db, "total_pruned", String(prunedCount))
    }
  }

  const leftOut = options.path
    ? undefined
    : recordLeftOut(
        db,
        [
          ...profileRoots.roots.map((one) => ({ ...one, holdsAccounts: true })),
          { provider: "claude", root: path.dirname(currentProjectsDir()), holdsAccounts: false },
        ],
        {
          since: cutoffTime,
          begun: startTime,
          failures: profileRoots.failures,
          tooOld,
          ignored: isRecallIgnored,
        },
      )
  setIndexMeta(db, "last_codex_failures", JSON.stringify(codexFailures))
  setIndexMeta(db, "last_codex_reason_counts", JSON.stringify(codexReasonCounts))

  // A7: Optimize SQLite query planner stats after indexing completes
  db.run("PRAGMA optimize;")

  // Publish success only after all completion and diagnostic writes have succeeded.
  // #41637: a partial budget-stopped run commits indexed rows so the next run resumes, but never advances last_rebuild.
  if (!options.path && stoppedAtBudget === undefined) setIndexMeta(db, "last_rebuild", new Date().toISOString())

  return {
    files: totalFiles,
    messages: totalMessages,
    writes: totalWrites,
    skippedOld,
    claudeRoots: [...claudeRootReports.values()],
    ...(leftOut === undefined ? {} : { leftOut }),
    seatProfiles: {
      declared: declaredSeats.seats.length,
      checked: seatCheck.checked,
      source: declaredSeats.source,
      ...(declaredSeats.failure === undefined ? {} : { failure: declaredSeats.failure }),
      unreadable: seatCheck.unreadable,
    },
    codexSessions,
    codexMessages,
    codexSkipped,
    codexWaiting,
    codexUnreadable,
    codexErrors,
    codexFailures,
    codexReasonCounts,
    claudeSkipped,
    claudeVanished,
    claudeFailures,
    pruned: prunedCount,
    pruneRefused,
    ...(stoppedAtBudget === undefined ? {} : { stoppedAtBudget }),
    ...projectSourceResult,
  }
}

// ============================================================================
// Project source indexing
// ============================================================================

/**
 * Check if a source file has changed since last indexing.
 * Uses index_meta with a key like "mtime:<type>:<sourceId>".
 */
function hasChanged(db: Database, metaKey: string, currentMtime: number): boolean {
  const stored = getIndexMeta(db, metaKey)
  return !stored || parseInt(stored, 10) < currentMtime
}

function recordMtime(db: Database, metaKey: string, mtime: number): void {
  setIndexMeta(db, metaKey, String(mtime))
}

/**
 * Encode a project path the way Claude Code does: /Users/beorn/Code/pim/km → -Users-beorn-Code-pim-km
 */
function encodeProjectPath(projectRoot: string): string {
  return projectRoot.replace(/\//g, "-")
}

/**
 * Index beads from .beads/issues.jsonl
 */
function indexBeads(db: Database, projectRoot: string, projectPath: string): number {
  const issuesPath = path.join(projectRoot, ".beads", "issues.jsonl")
  if (!fs.existsSync(issuesPath)) return 0

  const stats = fs.statSync(issuesPath)
  const metaKey = `mtime:bead:${projectSourceId("bead:", projectPath, "issues.jsonl")}`
  if (!hasChanged(db, metaKey, stats.mtime.getTime())) return 0

  const content = fs.readFileSync(issuesPath, "utf8")
  const lines = content.split("\n").filter(Boolean)
  let count = 0

  for (const line of lines) {
    try {
      const bead = JSON.parse(line) as BeadRecord
      const { title, content: beadContent } = formatBead(bead)
      const timestamp = bead.updated_at
        ? new Date(bead.updated_at).getTime()
        : bead.created_at
          ? new Date(bead.created_at).getTime()
          : Date.now()

      const sourceId = projectSourceId("bead:", projectPath, bead.id)
      upsertContent(db, "bead", sourceId, projectPath, title, beadContent, timestamp)
      count++
    } catch {
      // Skip malformed lines
    }
  }

  recordMtime(db, metaKey, stats.mtime.getTime())
  return count
}

function indexNotes(
  db: Database,
  kind: "session_memory" | "project_memory" | "llm_research",
  projectPath: string,
  folder: string,
  titleOf: (content: string, name: string) => string,
): number {
  let count = 0
  const dropRow = db.prepare("DELETE FROM content WHERE content_type = ? AND source_id = ?")
  const dropMtime = db.prepare("DELETE FROM index_meta WHERE key = ?")
  const entries = fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue
    const filePath = path.join(folder, entry.name)
    const sourceId = projectSourceId(`${kind}:`, projectPath, entry.name)
    const metaKey = `mtime:${kind}:${sourceId}`
    if (isRecallIgnored(filePath)) {
      dropRow.run(kind, sourceId)
      dropMtime.run(metaKey)
      continue
    }
    try {
      const mtime = fs.statSync(filePath).mtime.getTime()
      if (!hasChanged(db, metaKey, mtime)) continue
      const content = fs.readFileSync(filePath, "utf8")
      if (!content.trim()) continue
      upsertContent(db, kind, sourceId, projectPath, titleOf(content, entry.name.replace(/\.md$/, "")), content, mtime)
      recordMtime(db, metaKey, mtime)
      count++
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw new Error(`recall notes index: cannot read or index ${filePath}`, { cause: error })
    }
  }
  return count
}

function claudeMemoryDir(projectRoot: string): string {
  return path.join(currentProjectsDir(), encodeProjectPath(projectRoot), "memory")
}

function sessionMemoryDir(projectRoot: string): string {
  const own = path.join(claudeMemoryDir(projectRoot), "sessions")
  return fs.existsSync(own) ? own : path.join(projectRoot, "memory", "sessions")
}

interface ProjectDocumentationRoot {
  readonly root: string
  readonly sourcePrefix:
    | "doc:"
    | "doc:container:"
    | "doc:hub:"
    | "doc:arch-decisions:"
    | "doc:standing:"
    | "doc:operator-answers:"
    | "doc:operator-telegram:"
  readonly displayPrefix: string
  /** Single files under `root`, when the source is a list of documents instead of a tree. */
  readonly files?: readonly string[]
  /** The project whose scope owns these rows; absent means the project being indexed. */
  readonly scopeRoot?: string
}

function projectSourceId(prefix: string, projectPath: string, name: string): string {
  const projectScope = createHash("sha256").update(path.resolve(projectPath)).digest("hex")
  return `${prefix}${projectScope}:${name}`
}

const PREFIX_WITHOUT_PROJECT = {
  bead: "",
  session_memory: "session-memory:",
  project_memory: "project-memory:",
  llm_research: "llm-research:",
  claude_md: "claude-md:",
} as const

export interface ProjectKeyMove {
  moved: number
  /** Kept the old key: the row names no absolute project path. */
  withoutProject: number
  /** Kept the old key: another row holds the new one. */
  taken: number
}

/**
 * Gives rows written before the project was part of the key their new key, in place: until then two projects with a
 * file of the same name shared one row. The project is the path the row itself carries. All rows or none are moved;
 * nothing is deleted or overwritten, since the index may hold the only copy of a note whose file is gone. Issues and
 * instruction files keep no read mark, so that the next pass reads them from the main checkout.
 */
function moveRowsToProjectKeys(db: Database): ProjectKeyMove {
  const result: ProjectKeyMove = { moved: 0, withoutProject: 0, taken: 0 }
  const keysOf = db.prepare("SELECT id, source_id FROM content WHERE content_type = ?")
  const projectOf = db.prepare("SELECT project_path FROM content WHERE id = ?")
  const holder = db.prepare("SELECT 1 AS one FROM content WHERE content_type = ? AND source_id = ?")
  const rename = db.prepare("UPDATE content SET source_id = ? WHERE id = ?")
  const renameMtime = db.prepare("UPDATE OR REPLACE index_meta SET key = ? WHERE key = ?")
  const checkouts = new Map<string, string>()
  const move = db.transaction(() => {
    for (const [kind, oldPrefix] of Object.entries(PREFIX_WITHOUT_PROJECT)) {
      const hasProject = new RegExp(`^${kind}:[0-9a-f]{64}:`)
      for (const { id, source_id: oldId } of keysOf.all(kind) as Array<{ id: number; source_id: string }>) {
        if (hasProject.test(oldId)) continue
        const { project_path: projectPath } = projectOf.get(id) as { project_path: string | null }
        if (projectPath === null || !path.isAbsolute(projectPath)) {
          result.withoutProject++
          continue
        }
        const perRepository = kind === "bead" || kind === "claude_md"
        if (perRepository && !checkouts.has(projectPath)) checkouts.set(projectPath, inMainCheckout(projectPath))
        const folder = (perRepository && checkouts.get(projectPath)) || projectPath
        const name = oldId.startsWith(oldPrefix) ? oldId.slice(oldPrefix.length) : oldId
        const newId = projectSourceId(`${kind}:`, folder, name)
        if (holder.get(kind, newId) !== null) {
          result.taken++
          continue
        }
        rename.run(newId, id)
        if (!perRepository) renameMtime.run(`mtime:${kind}:${newId}`, `mtime:${kind}:${oldId}`)
        result.moved++
      }
    }
  })
  move.immediate()
  return result
}

// `doc:` is a textual prefix of `doc:hub:` and the other named kinds, so a reconcile classifies.
const NAMED_DOC_PREFIXES = new Set([
  "container",
  "hub",
  "arch-decisions",
  "standing",
  "operator-answers",
  "operator-telegram",
])
const RETIRED_DOC_PREFIXES = ["doc:container:"] as const
function docSourcePrefix(sourceId: string): ProjectDocumentationRoot["sourcePrefix"] {
  const named = /^doc:([^:]+):/.exec(sourceId)?.[1]
  return named !== undefined && NAMED_DOC_PREFIXES.has(named)
    ? (`doc:${named}:` as ProjectDocumentationRoot["sourcePrefix"])
    : "doc:"
}

// Every linked worktree carries its own copy of the repository's issues and instruction files.
function inMainCheckout(folder: string): string {
  const paths = gitAbsolutePath(folder, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])
  const [top, store] = paths?.split("\n") ?? []
  if (top === undefined || store === undefined || path.basename(store) !== ".git") return folder
  const main = path.join(path.dirname(store), path.relative(top, fs.realpathSync(folder)))
  return fs.existsSync(main) ? main : folder
}

function gitAbsolutePath(directory: string, args: readonly string[]): string | null {
  const result = spawnSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    env: gitEnvironmentWithoutRootOverrides(),
  })
  if (result.status !== 0) return null
  const output = (result.stdout ?? "").trim()
  return output === "" ? null : output
}

/**
 * Discover documentation owned by this project and by an enclosing container
 * repository. The latter is the general nested-repository shape used by hh:
 * a code Git worktree lives below a separate Git repository that owns agent
 * documentation. Requiring both Git identities prevents an arbitrary ancestor
 * `docs/` directory from entering Recall.
 */
function projectDocumentationRoots(projectRoot: string): {
  readonly roots: readonly ProjectDocumentationRoot[]
  readonly containerRoot: string | null
} {
  const roots: ProjectDocumentationRoot[] = []
  const projectDocs = path.join(projectRoot, "docs")
  if (fs.existsSync(projectDocs)) roots.push({ root: projectDocs, sourcePrefix: "doc:", displayPrefix: "" })

  const commonDir = gitAbsolutePath(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (commonDir === null) {
    if (fs.existsSync(path.join(projectRoot, ".git"))) {
      throw new Error(`recall docs index: cannot resolve Git common directory for project ${projectRoot}`)
    }
    return { roots, containerRoot: null }
  }
  const codeMainRoot = path.dirname(commonDir)
  const containerRoot = path.dirname(codeMainRoot)
  if (containerRoot === codeMainRoot) return { roots, containerRoot: null }
  const containerGitRoot = gitAbsolutePath(containerRoot, ["rev-parse", "--show-toplevel"])
  const containerDocs = path.join(containerRoot, "docs")
  if (fs.existsSync(containerDocs) && fs.existsSync(path.join(containerRoot, ".git")) && containerGitRoot === null) {
    throw new Error(`recall docs index: cannot resolve enclosing container Git root at ${containerRoot}`)
  }
  if (containerGitRoot === null || path.resolve(containerGitRoot) !== path.resolve(containerRoot)) {
    return { roots, containerRoot: null }
  }
  roots.push(...containerProseRoots(containerRoot))
  return { roots, containerRoot }
}

/** The container's hub, .claude/arch-decisions, standing documents and operator answers; read only at a Git root. */
function containerProseRoots(containerRoot: string): readonly ProjectDocumentationRoot[] {
  const roots: ProjectDocumentationRoot[] = []
  const tree = (relative: string, sourcePrefix: ProjectDocumentationRoot["sourcePrefix"]): void => {
    const root = path.join(containerRoot, relative)
    if (fs.existsSync(root)) {
      roots.push({ root, sourcePrefix, displayPrefix: `${relative}:`, scopeRoot: containerRoot })
    }
  }
  tree(DOCUMENT_FOLDERS.hub, "doc:hub:")
  tree(DOCUMENT_FOLDERS["arch-decisions"], "doc:arch-decisions:")
  const files = ["GLOSSARY.md", "laser/principles.md"].filter((file) => fs.existsSync(path.join(containerRoot, file)))
  if (files.length > 0) {
    roots.push({
      root: containerRoot,
      sourcePrefix: "doc:standing:",
      displayPrefix: "",
      files,
      scopeRoot: containerRoot,
    })
  }
  for (const [file, dir] of Object.entries(OPERATOR_ANSWER_FOLDERS)) {
    const root = path.join(containerRoot, dir)
    if (fs.existsSync(path.join(root, file))) {
      roots.push({
        root,
        sourcePrefix: "doc:operator-answers:",
        displayPrefix: `${dir}:`,
        files: [file],
        scopeRoot: containerRoot,
      })
    }
  }
  return roots
}

/** Index code-owned and enclosing-container documentation without source-id collisions. */
function indexDocs(db: Database, projectRoot: string, projectPath: string): number {
  let count = 0
  const walked = new Map<string, { active: Set<string>; prefixes: Set<string>; shared: Set<string> }>()
  const docRowExists = db.prepare("SELECT 1 AS one FROM content WHERE content_type = 'doc' AND source_id = ?")

  function track(source: ProjectDocumentationRoot, sourceId: string, scope: string): void {
    let entry = walked.get(scope)
    if (entry === undefined) {
      entry = { active: new Set<string>(), prefixes: new Set<string>(), shared: new Set<string>() }
      walked.set(scope, entry)
    }
    entry.active.add(sourceId)
    entry.prefixes.add(source.sourcePrefix)
    if (source.scopeRoot !== undefined) entry.shared.add(source.sourcePrefix)
  }

  function indexOne(source: ProjectDocumentationRoot, filePath: string, relPath: string): void {
    const stats = fs.statSync(filePath)
    // The content table's identity is globally unique on
    // (content_type, source_id), while project_path is only searchable
    // metadata. Scope every doc identity (and therefore its mtime key) to the
    // project that owns it so two worktrees/projects that share one
    // container docs tree cannot steal each other's rows.
    const scope = source.scopeRoot ?? projectPath
    const sourceId = projectSourceId(source.sourcePrefix, scope, relPath)
    const metaKey = `mtime:doc:${sourceId}`
    track(source, sourceId, scope)

    if (!hasChanged(db, metaKey, stats.mtime.getTime()) && docRowExists.get(sourceId) !== null) return

    try {
      const content = fs.readFileSync(filePath, "utf8")
      if (!content.trim()) return

      const title = extractMarkdownTitle(content, `${source.displayPrefix}${relPath}`)
      upsertContent(db, "doc", sourceId, scope, title, content, stats.mtime.getTime())
      recordMtime(db, metaKey, stats.mtime.getTime())
      count++
    } catch (error) {
      throw new Error(`recall docs index: cannot read or index ${filePath}`, { cause: error })
    }
  }

  function indexOperatorTelegram(containerRoot: string): void {
    const file = path.join(containerRoot, "main.hab/channels/telegram/inbound.jsonl")
    if (!fs.existsSync(file)) return
    const mtime = fs.statSync(file).mtime.getTime()
    const held = db
      .prepare(
        "SELECT 1 AS one FROM content WHERE content_type = 'doc' AND source_id LIKE 'doc:operator-telegram:%' LIMIT 1",
      )
      .get()
    if (!hasChanged(db, `mtime:doc:operator-telegram:${file}`, mtime) && held !== null) return
    const source: ProjectDocumentationRoot = {
      root: path.dirname(file),
      sourcePrefix: "doc:operator-telegram:",
      displayPrefix: "",
      scopeRoot: containerRoot,
    }
    const lines = fs.readFileSync(file, "utf8").split("\n")
    lines.forEach((line, index) => {
      if (line.trim() === "") return
      let message:
        | {
            message_id: number
            date: number
            text?: string
            caption?: string
            from?: { is_bot?: boolean }
            chat?: { id?: number }
          }
        | undefined
      try {
        message = (JSON.parse(line) as { update?: { message?: typeof message } }).update?.message
      } catch (error) {
        if (index === lines.length - 1) return
        throw new Error(`recall docs index: ${file}:${index + 1} is not JSON`, { cause: error })
      }
      const text = message?.text ?? message?.caption
      if (message === undefined || message.from?.is_bot !== false || text === undefined || text.trim() === "") return
      const sourceId = projectSourceId(
        source.sourcePrefix,
        containerRoot,
        `telegram/${message.chat?.id ?? "unknown"}/${message.message_id}`,
      )
      track(source, sourceId, containerRoot)
      if (docRowExists.get(sourceId) !== null) return
      const day = new Date(message.date * 1000).toISOString().slice(0, 10)
      upsertContent(
        db,
        "doc",
        sourceId,
        containerRoot,
        `Operator Telegram ${message.message_id} · ${day}`,
        text,
        message.date * 1000,
      )
      count++
    })
    recordMtime(db, `mtime:doc:operator-telegram:${file}`, mtime)
  }

  function indexDir(source: ProjectDocumentationRoot, dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        indexDir(source, path.join(dir, entry.name))
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue

      const filePath = path.join(dir, entry.name)
      indexOne(source, filePath, `docs/${path.relative(source.root, filePath)}`)
    }
  }

  const discovered = projectDocumentationRoots(projectRoot)
  for (const source of discovered.roots) {
    if (source.files === undefined) {
      indexDir(source, source.root)
      continue
    }
    for (const file of source.files) indexOne(source, path.join(source.root, file), `docs/${file}`)
  }
  if (discovered.containerRoot !== null) indexOperatorTelegram(discovered.containerRoot)

  // Incremental indexing used to leave deleted/moved docs searchable forever.
  // Reconcile only the scopes and prefixes this walk actually covered, after a complete walk.
  const remove = db.prepare("DELETE FROM content WHERE content_type = 'doc' AND source_id = ? AND project_path = ?")
  const removeAnywhere = db.prepare("DELETE FROM content WHERE content_type = 'doc' AND source_id = ?")
  const forgetMtime = db.prepare("DELETE FROM index_meta WHERE key = ?")
  for (const [scope, { active, prefixes, shared }] of walked) {
    const existing = db
      .query("SELECT source_id FROM content WHERE content_type = 'doc' AND project_path = ?")
      .all(scope) as Array<{ source_id: string }>
    for (const { source_id: sourceId } of existing) {
      if (!prefixes.has(docSourcePrefix(sourceId))) continue
      if (active.has(sourceId)) continue
      remove.run(sourceId, scope)
      forgetMtime.run(`mtime:doc:${sourceId}`)
    }
    for (const prefix of shared) {
      const stray = db
        .query("SELECT source_id FROM content WHERE content_type = 'doc' AND project_path <> ? AND source_id LIKE ?")
        .all(scope, `${prefix}%`) as Array<{ source_id: string }>
      for (const { source_id: sourceId } of stray) {
        if (active.has(sourceId)) continue
        removeAnywhere.run(sourceId)
        forgetMtime.run(`mtime:doc:${sourceId}`)
      }
    }
  }
  for (const prefix of RETIRED_DOC_PREFIXES) {
    const retired = db
      .query("SELECT source_id FROM content WHERE content_type = 'doc' AND source_id LIKE ?")
      .all(`${prefix}%`) as Array<{ source_id: string }>
    for (const { source_id: sourceId } of retired) {
      removeAnywhere.run(sourceId)
      forgetMtime.run(`mtime:doc:${sourceId}`)
    }
  }
  if (discovered.containerRoot === null) {
    db.prepare("DELETE FROM index_meta WHERE key = ?").run(containerRootKey(projectPath))
  } else {
    setIndexMeta(db, containerRootKey(projectPath), discovered.containerRoot)
  }
  return count
}

/** False only when the path is definitely gone; an unreadable path keeps its rows and fails loudly. */
function projectPathExists(projectPath: string): boolean {
  try {
    fs.statSync(projectPath)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return false
    throw new Error(`recall docs prune: cannot tell whether project ${projectPath} exists`, { cause: error })
  }
}

/**
 * Drop doc rows whose project path no longer exists (#45130).
 *
 * Doc rows are keyed to the project path they were read from, and indexDocs reconciles only the
 * projects a run walks. A deleted worktree is never walked again, so its rows used to stay
 * searchable forever — one README per historical worktree. A complete project-source pass now
 * removes them with their mtime keys. New rows always carry an absolute resolved path, so a
 * relative one cannot be re-walked either and is removed with the missing paths.
 */
export function pruneRemovedProjectDocs(db: Database): { paths: number; rows: number } {
  const projects = db
    .prepare(
      "SELECT DISTINCT project_path FROM content WHERE content_type IN ('doc', 'claude_md') AND project_path IS NOT NULL",
    )
    .all() as Array<{ project_path: string }>
  const countRows = db.prepare(
    "SELECT COUNT(*) AS n FROM content WHERE content_type IN ('doc', 'claude_md') AND project_path = ?",
  )
  const removeMeta = db.prepare(
    "DELETE FROM index_meta WHERE key IN (SELECT 'mtime:' || content_type || ':' || source_id FROM content WHERE content_type IN ('doc', 'claude_md') AND project_path = ?)",
  )
  const removeContainerKey = db.prepare("DELETE FROM index_meta WHERE key = ?")
  const removeRows = db.prepare("DELETE FROM content WHERE content_type IN ('doc', 'claude_md') AND project_path = ?")

  let paths = 0
  let rows = 0
  for (const { project_path: projectPath } of projects) {
    if (path.isAbsolute(projectPath) && projectPathExists(projectPath)) continue
    const { n } = countRows.get(projectPath) as { n: number }
    removeMeta.run(projectPath)
    removeContainerKey.run(containerRootKey(projectPath))
    removeRows.run(projectPath)
    paths++
    rows += n
  }
  return { paths, rows }
}

/** A folder's agent instruction file: AGENTS.md, or a CLAUDE.md where one remains (hh 26133). */
const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const

/**
 * Index agent instruction files (AGENTS.md, and any remaining CLAUDE.md) at the root and in vendor/*
 */
function indexClaudeMd(db: Database, projectRoot: string, projectPath: string): number {
  let count = 0

  const folders: string[] = [projectRoot]
  const vendorDir = path.join(projectRoot, "vendor")
  if (fs.existsSync(vendorDir)) {
    for (const entry of fs.readdirSync(vendorDir, { withFileTypes: true })) {
      if (entry.isDirectory()) folders.push(path.join(vendorDir, entry.name))
    }
  }
  const candidates = folders.flatMap((folder) => INSTRUCTION_FILE_NAMES.map((name) => path.join(folder, name)))

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue

    const relPath = path.relative(projectRoot, filePath)
    const stats = fs.statSync(filePath)
    const sourceId = projectSourceId("claude_md:", projectPath, relPath)
    const metaKey = `mtime:claude_md:${sourceId}`

    if (!hasChanged(db, metaKey, stats.mtime.getTime())) continue

    try {
      const content = fs.readFileSync(filePath, "utf8")
      if (!content.trim()) continue

      const title = extractMarkdownTitle(content, relPath)
      upsertContent(db, "claude_md", sourceId, projectPath, title, content, stats.mtime.getTime())
      recordMtime(db, metaKey, stats.mtime.getTime())
      count++
    } catch {
      // Skip unreadable files
    }
  }
  return count
}

/**
 * Index all project sources (beads, memory, docs, CLAUDE.md).
 * Uses mtime checks for incremental updates — fast when nothing changed.
 */
export function indexProjectSources(
  db: Database,
  projectRoot: string,
): {
  beads: number
  sessionMemory: number
  projectMemory: number
  docs: number
  claudeMd: number
  research: number
} {
  const projectPath = projectRoot
  const mainCheckout = inMainCheckout(projectRoot)

  return {
    beads: indexBeads(db, mainCheckout, mainCheckout),
    sessionMemory: indexNotes(
      db,
      "session_memory",
      projectPath,
      sessionMemoryDir(projectRoot),
      (_, name) => `Session memory: ${name}`,
    ),
    projectMemory: indexNotes(db, "project_memory", projectPath, claudeMemoryDir(projectRoot), (content, name) =>
      extractMarkdownTitle(content, `Project memory: ${name}`),
    ),
    docs: indexDocs(db, projectRoot, projectPath),
    claudeMd: indexClaudeMd(db, mainCheckout, mainCheckout),
    research: indexNotes(
      db,
      "llm_research",
      projectPath,
      path.join(claudeMemoryDir(projectRoot), "research"),
      (content, name) => extractMarkdownTitle(content, `LLM research: ${name}`),
    ),
  }
}
