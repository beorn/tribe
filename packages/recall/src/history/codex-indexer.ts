/**
 * codex-indexer.ts - Ingests provider transcripts exported via `ag transcript export`
 *
 * Adheres strictly to CTO Correction 1-4 rulings on `ag transcript list` and `ag transcript export`.
 */

import { Database } from "bun:sqlite"
import { assertSingleStatement } from "@bearly/sqlite"
import { createHash } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath } from "node:url"
import * as path from "path"
import * as fs from "fs"
import { hideKeys } from "../lib/keys.ts"
import { getCachedStatement, getSession, insertMessage, updateSessionStatus, upsertSession } from "./db-queries.ts"
import { keepOnlyWhatWasSaid, SAID_ONLY } from "./said.ts"
import type { SessionRecord } from "./types.ts"

const HEAD_SCAN_MAX_BYTES = 256 * 1024

export function computeTranscriptHeadFingerprint(filePath: string): string | null {
  if (!filePath) return null
  let fd: number
  try {
    fd = fs.openSync(filePath, "r")
  } catch {
    // silent-fallback-allow: missing or unreadable transcript has no head fingerprint
    return null
  }
  try {
    const st = fs.fstatSync(fd)
    const readLen = Math.min(st.size, HEAD_SCAN_MAX_BYTES)
    if (readLen <= 0) return null
    const buf = Buffer.allocUnsafe(readLen)
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0)
    if (bytesRead <= 0) return null
    const text = buf.subarray(0, bytesRead).toString("utf8")
    const lines = text.split("\n").filter((l) => l.trim().length > 0)
    if (lines.length === 0) return null
    const isGrok = (lines[0] ?? "").includes('"role":"system"')
    const targetLines = isGrok ? 4 : 2
    const headSlice = lines.slice(0, Math.min(lines.length, targetLines)).join("\n")
    return createHash("sha256").update(headSlice, "utf8").digest("hex").slice(0, 32)
  } catch {
    // silent-fallback-allow: unreadable file descriptor has no head fingerprint
    return null
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // silent-fallback-allow: best-effort descriptor close
    }
  }
}

function hasCompactionHeadMarker(filePath: string): boolean {
  if (!filePath) return false
  let fd: number
  try {
    fd = fs.openSync(filePath, "r")
  } catch {
    // silent-fallback-allow: missing or unreadable transcript has no compaction marker
    return false
  }
  try {
    const st = fs.fstatSync(fd)
    const readLen = Math.min(st.size, HEAD_SCAN_MAX_BYTES)
    if (readLen <= 0) return false
    const buf = Buffer.allocUnsafe(readLen)
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0)
    if (bytesRead <= 0) return false
    const headLines = buf.subarray(0, bytesRead).toString("utf8").split("\n").slice(0, 10)
    return headLines.some(
      (line) =>
        line.includes('"type":"compacted"') ||
        line.includes("This session is being continued from a previous conversation"),
    )
  } catch {
    // silent-fallback-allow: unreadable file descriptor has no compaction marker
    return false
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // silent-fallback-allow: best-effort descriptor close
    }
  }
}

export function safeRollback(db: Database): void {
  try {
    db.run("ROLLBACK")
  } catch (rollbackErr) {
    throw new Error(`CRITICAL: Database transaction rollback failed: ${(rollbackErr as Error).message}`, {
      cause: rollbackErr,
    })
  }
}

/**
 * Delete old messages and session rows for explicit session keys (A1: fully indexed).
 * Uses covering indexes (idx_messages_session and PRIMARY KEY on sessions) without scanning.
 */
export function buildDeleteCodexMessagesSql(keys: string[]): string {
  const uniqueKeys = Array.from(new Set(keys))
  const placeholders = uniqueKeys.map(() => "?").join(",")
  return `DELETE FROM messages WHERE session_id IN (${placeholders})`
}

export function buildDeleteCodexSessionsSql(keys: string[]): string {
  const uniqueKeys = Array.from(new Set(keys))
  const placeholders = uniqueKeys.map(() => "?").join(",")
  return `DELETE FROM sessions WHERE id IN (${placeholders})`
}

export function deleteCodexSessionKeys(db: Database, keys: string[]): { messages: number; sessions: number } {
  if (keys.length === 0) return { messages: 0, sessions: 0 }
  const uniqueKeys = Array.from(new Set(keys))
  const msgRes = db.prepare(assertSingleStatement(buildDeleteCodexMessagesSql(uniqueKeys))).run(...uniqueKeys)
  const sessRes = db.prepare(assertSingleStatement(buildDeleteCodexSessionsSql(uniqueKeys))).run(...uniqueKeys)
  return { messages: msgRes.changes, sessions: sessRes.changes }
}

export interface CodexCatalog {
  sessions: TranscriptCatalogSession[]
  discovered: number
  canonical: number
  ambiguous: number
  stale: number
  invalid: number
  failures: CodexFailureRecord[]
  failedProviders?: ("codex" | "grok" | "agy")[]
}

export interface CodexIndexOptions {
  incremental?: boolean
  full?: boolean
  force?: boolean
  path?: string
  projectRoot?: string
  agBin?: string
  catalog?: CodexCatalog
  signal?: AbortSignal
  /** #41637: wall-clock deadline (Date.now() ms); stop cleanly between export batches once reached. */
  deadlineMs?: number
  skipCodex?: boolean
  cutoffTime?: number
  /**
   * Read a long transcript that only grew whole again when its version in the index was written longer ago than this.
   * One that got shorter, was ever rewritten or could not be read last time never waits: its words may be gone from the file later.
   * Infinity leaves every long one the index already holds, and every long whole copy laid aside, to another run.
   */
  rereadLongAfterMs?: number
  onProgress?: (progress: { sessionsProcessed: number; messagesIndexed: number; currentSession?: string }) => void
}

function leavesLongOneForLater(
  stored: SessionRecord | null | undefined,
  sizeBytes: number,
  wholeCopies: TranscriptCatalogSession["copies"],
  rereadLongAfterMs: number | undefined,
): boolean {
  const longCopy = wholeCopies.some((copy) => copy.sizeBytes > LONG_TRANSCRIPT_BYTES)
  if (rereadLongAfterMs === undefined || (!longCopy && sizeBytes <= LONG_TRANSCRIPT_BYTES)) return false
  if (longCopy && rereadLongAfterMs === Number.POSITIVE_INFINITY) return true
  if (stored?.status !== "complete" && stored?.status !== "incomplete-tail" && stored?.status !== SAID_ONLY)
    return false
  if (rereadLongAfterMs === Number.POSITIVE_INFINITY) return true
  const everRewritten = stored.tail_fingerprint != null
  if (everRewritten || stored.size_bytes == null || sizeBytes <= stored.size_bytes) return false
  return stored.mtime_ms != null && Date.now() - stored.mtime_ms < rereadLongAfterMs
}

function isUnchangedStoredCopy(
  stored: SessionRecord | null | undefined,
  path: string,
  c: { sizeBytes: number; mtimeMs: number; lastEventAtMs: number | null },
): boolean {
  if (!stored) return false
  const skippable =
    stored.status === "complete" ||
    stored.status === "incomplete-tail" ||
    stored.status === SAID_ONLY ||
    stored.status === "bad-header" ||
    stored.status === "unreadable" ||
    stored.status === "stale-bad-header" ||
    stored.status === "stale-unreadable" ||
    (stored.status === "shrunk" &&
      stored.head_fingerprint != null &&
      stored.head_fingerprint === computeTranscriptHeadFingerprint(path))
  if (!skippable) return false
  if (stored.jsonl_path !== path) return false
  if (stored.size_bytes !== c.sizeBytes) return false
  if (stored.mtime_ms == null || Math.abs(stored.mtime_ms - c.mtimeMs) >= 1) return false
  if (c.lastEventAtMs != null && stored.last_event_at_ms != null && stored.last_event_at_ms !== c.lastEventAtMs) {
    return false
  }
  return true
}

function keyOf(session: TranscriptCatalogSession): string {
  return session.key ?? session.sessionKey ?? `${session.provider}:${session.nativeId}`
}

/** The files laid aside of each conversation ag ever shortened, by the conversation's key. */
export function wholeCopiesByKey(sessions: readonly TranscriptCatalogSession[]): Map<string, string[]> {
  const byKey = new Map<string, string[]>()
  for (const session of sessions) {
    const laidAside = wholeCopiesSince(undefined, session.copies)
    if (laidAside.length > 0) {
      byKey.set(
        keyOf(session),
        laidAside.map((copy) => copy.path),
      )
    }
  }
  return byKey
}

// Before ag shortens a transcript it lays the whole file beside it: `archive-rollout-….jsonl`, dated then.
function wholeCopiesSince(
  stored: SessionRecord | null | undefined,
  copies: TranscriptCatalogSession["copies"],
): TranscriptCatalogSession["copies"] {
  // Once only what was said is left of it, a conversation that goes on needs all its files again.
  const last = stored?.status === SAID_ONLY ? undefined : stored
  return copies
    .filter((copy) => copy.kind === "archived-prefix" && copy.sizeBytes !== last?.size_bytes)
    .filter((copy) => last?.mtime_ms == null || copy.mtimeMs > last.mtime_ms)
    .toSorted((a, b) => a.mtimeMs - b.mtimeMs)
}

function signatureAsStored(type: string, toolName: string | null, timestamp: number, text: string | null): string {
  return createHash("sha256")
    .update(`${type}\0${toolName ?? ""}\0${timestamp}\0${hideKeys(text ?? "")}`)
    .digest("base64")
}

type RowsNotSeen = Map<string, number[]>

function rowsAsStored(db: Database, key: string): RowsNotSeen {
  const rows = db
    .prepare(
      "SELECT id, type, tool_name, content, file_paths, timestamp FROM messages WHERE session_id = ? ORDER BY id",
    )
    .iterate(key) as Iterable<{
    id: number
    type: string
    tool_name: string | null
    content: string | null
    file_paths: string | null
    timestamp: number
  }>
  const notSeen: RowsNotSeen = new Map()
  for (const { id, type, tool_name, content, file_paths, timestamp } of rows) {
    // A masking rule younger than the row reaches it here.
    const text = content && hideKeys(content)
    const paths = file_paths && hideKeys(file_paths)
    if (text !== content || paths !== file_paths) {
      getCachedStatement(db, "UPDATE messages SET content = ?, file_paths = ? WHERE id = ?").run(text, paths, id)
    }
    const sig = signatureAsStored(type, tool_name, timestamp, text)
    const ids = notSeen.get(sig)
    if (ids) ids.push(id)
    else notSeen.set(sig, [id])
  }
  return notSeen
}

/** One source policy shared by the provider consumer and rebuild/prune owner. */
export function excludedTranscriptProviders(skipCodex = false): ReadonlySet<string> {
  if (process.env.RECALL_SKIP_PROVIDER_TRANSCRIPTS === "1") return new Set(["codex", "grok", "agy"])
  return new Set(skipCodex || process.env.RECALL_SKIP_CODEX === "1" ? ["codex"] : [])
}

export interface CodexFailureRecord {
  kind: "unreadable" | "skipped" | "error"
  path?: string
  nativeId?: string
  reason: string
  timestamp: number
  oldRowCount?: number
  newRowCount?: number
  line?: number
}

// Read whole, 50 MB take two to three seconds; shorter ones are cheap enough for every run.
const LONG_TRANSCRIPT_BYTES = 50_000_000

export interface CodexIndexResult {
  discovered: number
  canonical: number
  ambiguous: number
  sessions: number
  rows: number
  tools: number
  skipped: number
  /** Keys of the long transcripts that only grew and wait for `rereadLongAfterMs`: the index keeps the version it has. */
  waiting: string[]
  unreadable: number
  errors: number
  failures: CodexFailureRecord[]
  reasonCounts: Record<string, number>
  indexedSessionIds: string[]
  retainedSessionIds?: string[]
  /** Native ids the list names and the window leaves out, by their last event. */
  tooOld?: string[]
  /** #41637: set when provider transcript indexing stopped cleanly at `deadlineMs`. */
  stoppedAtBudget?: { readonly sessionsRemaining: number }
}

interface TranscriptCatalogSession {
  kind: "session"
  provider: "codex" | "grok" | "agy"
  nativeId: string
  canonicalPath: string | null
  copies: Array<{
    path: string
    home?: string
    account: string | null
    sizeBytes: number
    mtimeMs: number
    lastEventAtMs: number | null
    decision: "canonical" | "ambiguous" | "stale" | "invalid"
    key: string
    kind?: "rollout" | "archived-prefix"
  }>
  status: "canonical" | "ambiguous" | "stale" | "invalid"
  key: string | null
  sessionKey?: string | null
}

interface TranscriptExportSessionRecord {
  kind: "session"
  provider: "codex" | "grok" | "agy"
  nativeId: string
  sessionKey: string | null
  key: string | null
  path: string
  home: string
  account: string | null
  cwd: string | null
  createdAt: string | null
  sizeBytes: number
  mtimeMs: number | null
  lastEventAtMs: number | null
  keys: string[]
  copies: Array<{
    path: string
    home?: string
    account?: string | null
    sizeBytes: number
    mtimeMs?: number
    lastEventAtMs?: number | null
    decision: "canonical" | "stale" | "invalid" | "ambiguous"
    key: string
  }>
}

interface TranscriptExportRowRecord {
  kind: "row"
  sessionKey: string
  line: number
  role: "user" | "assistant"
  text: string
  timestamp: string | null
  recordKind: "event_msg" | "response_item"
  duplicateOf: number | null
}

/**
 * A tool event on the export wire (ag schema version 2). `text` is the call's
 * arguments for a call and the output for an output; an output carries the name
 * of the call it answers.
 */
interface TranscriptExportToolRecord {
  kind: "tool"
  sessionKey: string
  line: number
  phase: "call" | "output"
  toolName: string | null
  toolCallId: string | null
  text: string
  timestamp: string | null
  recordKind: "event_msg" | "response_item"
  duplicateOf: number | null
}

interface TranscriptExportEndRecord {
  kind: "end"
  nativeId: string
  keys: string[]
  rows: number
  tools?: number
  skipped: number
  status: "complete" | "incomplete-tail" | "bad-header" | "unreadable"
}

/**
 * File paths for a codex tool call come only from a structured argument field.
 * A shell command string is never parsed; when the arguments are not JSON, or
 * carry no `file_path`, the tool row keeps its text and stores no file path.
 */
function extractToolFilePathsFromArguments(argumentsText: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsText)
  } catch {
    // silent-fallback-allow: the tool row keeps its full text; only the structured
    // file_path is absent when the call's arguments are not JSON.
    return null
  }
  if (parsed === null || typeof parsed !== "object") return null
  const filePath = (parsed as { file_path?: unknown }).file_path
  return typeof filePath === "string" && filePath.length > 0 ? filePath : null
}

export function resolveAgBin(explicitBin?: string): string {
  if (explicitBin) {
    if (fs.existsSync(explicitBin)) {
      return explicitBin
    }
    throw new Error(`Specified ag binary does not exist: ${explicitBin}`)
  }
  if (process.env.AG_BIN && process.env.AG_BIN.trim().length > 0) {
    const envBin = process.env.AG_BIN.trim()
    if (fs.existsSync(envBin)) {
      return envBin
    }
    throw new Error(`Configured AG_BIN does not exist: ${envBin}`)
  }
  // Try locating ag by searching upwards for node_modules/.bin/ag from cwd
  let cur = process.cwd()
  while (cur !== "/" && cur !== ".") {
    const candidate = path.join(cur, "node_modules/.bin/ag")
    if (fs.existsSync(candidate)) {
      return candidate
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  // Search relative to this file's worktree location
  try {
    const thisFile = fileURLToPath(import.meta.url)
    const wtRoot = path.resolve(path.dirname(thisFile), "../../../../../../")
    const wtBin = path.join(wtRoot, "node_modules/.bin/ag")
    if (fs.existsSync(wtBin)) {
      return wtBin
    }
    const wtTs = path.join(wtRoot, "ag/packages/ag-cli/src/bin/ag.ts")
    if (fs.existsSync(wtTs)) {
      return wtTs
    }
  } catch {
    // silent-fallback-allow: import.meta.url resolution can fail in non-file or bundler environments; fall through to PATH lookup.
  }
  // Check system PATH
  const whichResult = spawnSync("which", ["ag"], { encoding: "utf8" })
  if (whichResult.status === 0 && whichResult.stdout.trim()) {
    return whichResult.stdout.trim()
  }
  throw new Error("Ag binary is not available on PATH and AG_BIN is not set; cannot export provider transcripts.")
}

/**
 * Fetch the provider catalog using `ag transcript list --provider all --json`.
 */
export async function fetchCodexCatalog(
  agBin: string,
  options: { changedSince?: string; signal?: AbortSignal } = {},
): Promise<CodexCatalog> {
  options.signal?.throwIfAborted()
  const args = ["transcript", "list", "--provider", "all", "--json"]
  if (options.changedSince !== undefined) args.push("--changed-since", options.changedSince)
  return new Promise((resolve, reject) => {
    const child = spawn(agBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal: options.signal,
      killSignal: "SIGKILL",
    })

    const sessions: TranscriptCatalogSession[] = []
    const failures: CodexFailureRecord[] = []
    let doneRecord: Record<string, unknown> | null = null
    let scopeFailures: ("codex" | "grok" | "agy")[] | undefined
    let isFirstLine = true
    let stderr = ""

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })

    child.on("error", (err) => {
      reject(new Error(`Failed to spawn ag: ${err.message}`))
    })

    let buffer = ""
    const handleLine = (line: string): boolean => {
      const trimmed = line.trim()
      if (!trimmed) return true

      let record: Record<string, unknown>
      try {
        record = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        reject(new Error(`Malformed JSON from ag transcript list: ${trimmed}`))
        child.kill()
        return false
      }

      if (isFirstLine) {
        isFirstLine = false
        if (record.kind !== "schema" || record.version !== 1) {
          reject(new Error(`Unsupported ag transcript schema version: expected 1, got ${record.version ?? "unknown"}`))
          child.kill()
          return false
        }
        return true
      }

      if (record.kind === "session") {
        sessions.push(record as unknown as TranscriptCatalogSession)
      } else if (record.kind === "unreadable" || record.kind === "skipped" || record.kind === "error") {
        failures.push({
          kind: record.kind as "unreadable" | "skipped" | "error",
          path: typeof record.path === "string" ? record.path : undefined,
          nativeId: typeof record.nativeId === "string" ? record.nativeId : undefined,
          reason: typeof record.reason === "string" ? record.reason : "unknown",
          timestamp: Date.now(),
        })
      } else if (record.kind === "done") {
        if (record.providerScopes !== undefined) {
          if (!Array.isArray(record.providerScopes)) {
            reject(new Error("Malformed ag catalog providerScopes: expected array"))
            child.kill()
            return false
          }
          scopeFailures = []
          for (const value of record.providerScopes as unknown[]) {
            if (
              value === null ||
              typeof value !== "object" ||
              !("provider" in value) ||
              !("status" in value) ||
              (value.provider !== "codex" && value.provider !== "grok" && value.provider !== "agy") ||
              (value.status !== "complete" && value.status !== "incomplete")
            ) {
              reject(new Error(`Malformed ag catalog provider scope: ${JSON.stringify(value)}`))
              child.kill()
              return false
            }
            if (value.status === "incomplete") scopeFailures.push(value.provider)
          }
        }
        doneRecord = record
      }
      return true
    }

    const decoder = new StringDecoder("utf8")
    child.stdout.on("data", (chunk: Buffer) => {
      if (options.signal?.aborted) return
      buffer += decoder.write(chunk)
      let idx: number
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (!handleLine(line)) return
      }
    })

    child.on("close", (code) => {
      if (options.signal?.aborted) {
        reject(options.signal.reason)
        return
      }
      buffer += decoder.end()
      if (buffer.trim()) {
        if (!handleLine(buffer)) return
      }
      if (!doneRecord) {
        const failureDetails =
          failures.length > 0
            ? ` (recorded ${failures.length} catalog failures: ${failures.map((f) => `${f.kind}:${f.reason}${f.path ? ` [${f.path}]` : ""}${f.timestamp ? ` (at ${new Date(f.timestamp).toISOString()})` : ""}`).join(", ")})`
            : ""
        const err = new Error(
          `ag transcript list ${code !== 0 ? `exited with code ${code}: ` : "stream ended without done record"}${stderr.trim()}${failureDetails}`,
        )
        ;(err as any).failures = failures
        reject(err)
        return
      }
      const hasCatalogIssues =
        failures.length > 0 || Number(doneRecord.unreadable ?? 0) > 0 || Number(doneRecord.errors ?? 0) > 0
      if (code !== 0 && !(code === 1 && hasCatalogIssues)) {
        const failureDetails =
          failures.length > 0
            ? ` (recorded ${failures.length} catalog failures: ${failures.map((f) => `${f.kind}:${f.reason}${f.path ? ` [${f.path}]` : ""}${f.timestamp ? ` (at ${new Date(f.timestamp).toISOString()})` : ""}`).join(", ")})`
            : ""
        const err = new Error(`ag transcript list exited with code ${code}: ${stderr.trim()}${failureDetails}`)
        ;(err as any).failures = failures
        reject(err)
        return
      }
      resolve({
        sessions,
        discovered: Number(doneRecord.discovered ?? sessions.length),
        canonical: Number(doneRecord.canonical ?? 0),
        ambiguous: Number(doneRecord.ambiguous ?? 0),
        stale: Number(doneRecord.stale ?? 0),
        invalid: Number(doneRecord.invalid ?? 0),
        failures,
        failedProviders: scopeFailures ?? (hasCatalogIssues ? ["codex", "grok", "agy"] : []),
      })
    })
  })
}

/**
 * Preflight validation of Ag readiness before any index modification.
 * Ensures Ag binary exists, is executable, emits schema version 1, and can read transcripts.
 * Returns the catalog so subsequent indexing does not invoke ag transcript list a second time.
 */
export async function validateAgReadiness(agBin?: string): Promise<CodexCatalog> {
  const bin = resolveAgBin(agBin)
  return fetchCodexCatalog(bin)
}

/**
 * Ingest provider transcripts into SQLite database using `ag transcript export`.
 */
export async function indexCodexTranscripts(
  db: Database,
  options: CodexIndexOptions = {},
  // Internal propagation from rebuildIndex: resolve policy once per pipeline.
  excludedProviders: ReadonlySet<string> = excludedTranscriptProviders(options.skipCodex),
): Promise<CodexIndexResult> {
  if (excludedProviders.size === 3) {
    if (options.path) {
      throw new Error(`Provider transcript path ${options.path} is excluded by RECALL_SKIP_PROVIDER_TRANSCRIPTS=1`)
    }
    const retained = db
      .prepare("SELECT id FROM sessions WHERE id LIKE 'codex:%' OR id LIKE 'grok:%' OR id LIKE 'agy:%'")
      .all() as { id: string }[]
    const reason =
      "RECALL_SKIP_PROVIDER_TRANSCRIPTS=1: excluded codex, grok, agy catalog/export; existing provider rows retained"
    return {
      discovered: 0,
      canonical: 0,
      ambiguous: 0,
      sessions: 0,
      rows: 0,
      tools: 0,
      skipped: 0,
      waiting: [],
      unreadable: 0,
      errors: 0,
      failures: [{ kind: "skipped", reason, timestamp: Date.now() }],
      reasonCounts: { [reason]: 1 },
      indexedSessionIds: [],
      retainedSessionIds: retained.map((row) => row.id),
    }
  }
  const agBin = resolveAgBin(options.agBin)

  let catalogSessions: TranscriptCatalogSession[] = []
  let byLiveFile = new Map<string | null | undefined, TranscriptCatalogSession>()
  let discovered = 0
  let canonical = 0
  let ambiguous = 0
  const failures: CodexFailureRecord[] = []
  const reasonCounts: Record<string, number> = {}
  let skippedRecordCount = 0
  let failedProviders: ("codex" | "grok" | "agy")[] = []

  {
    const catalog = options.catalog ?? (await fetchCodexCatalog(agBin))
    catalogSessions = catalog.sessions.filter((session) => !excludedProviders.has(session.provider))
    byLiveFile = new Map(catalogSessions.map((session) => [session.canonicalPath, session]))
    failedProviders = catalog.failedProviders ?? (catalog.failures.length ? ["codex", "grok", "agy"] : [])
    discovered = catalog.discovered
    canonical = catalog.canonical
    ambiguous = catalog.ambiguous
    if (catalog.failures.length > 0) {
      failures.push(...catalog.failures)
      for (const f of catalog.failures) {
        reasonCounts[f.reason] = (reasonCounts[f.reason] ?? 0) + 1
      }
    }
  }

  // A failed catalog scope is not an empty provider. Preserve its indexed identities during pruning.
  const protectedSessionIds = (
    db.prepare("SELECT id FROM sessions WHERE id LIKE 'codex:%' OR id LIKE 'grok:%' OR id LIKE 'agy:%'").all() as {
      id: string
    }[]
  )
    .filter(
      (row) =>
        failedProviders.some((provider) => row.id.startsWith(`${provider}:`)) ||
        Array.from(excludedProviders).some((provider) => row.id.startsWith(`${provider}:`)),
    )
    .map((row) => row.id)

  // Filter which transcripts need export
  const pathsToExport: string[][] = []
  // Ag gives one conversation once per call: named together, its live file hides the whole copies.
  const inLaterCall = new Set<string[]>()
  const exportInOrder = (wholeCopies: TranscriptCatalogSession["copies"], live: string[]) => {
    const groups = [...wholeCopies.map((copy) => [copy.path]), live]
    for (const group of groups.slice(1)) inLaterCall.add(group)
    pathsToExport.push(...groups)
  }
  const skippedSessionIds: string[] = []
  const tooOld: string[] = []
  let skipped = 0
  const waiting: string[] = []

  if (options.path) {
    if (failedProviders.length > 0) {
      throw new Error(
        `Cannot resolve transcript copy group from incomplete ag catalog: ${failures.map((failure) => failure.reason).join("; ") || failedProviders.join(", ")}`,
      )
    }
    const selectedPath = path.resolve(options.path)
    const group = catalogSessions.find((session) =>
      session.copies.some((copy) => path.resolve(copy.path) === selectedPath),
    )
    // Strict exporters only know the supplied set: retain the catalog's copy identity.
    pathsToExport.push(group ? group.copies.map((copy) => copy.path) : [options.path])
  } else {
    const storedCodexMap = new Map<string, SessionRecord>()
    if (options.incremental) {
      const codexRows = db
        .prepare("SELECT * FROM sessions WHERE id LIKE 'codex:%' OR id LIKE 'grok:%' OR id LIKE 'agy:%'")
        .all() as SessionRecord[]
      for (const row of codexRows) {
        storedCodexMap.set(row.id, row)
      }
    }

    for (const session of catalogSessions) {
      if (options.full) {
        const paths: string[] = []
        if (session.status === "ambiguous") {
          for (const copy of session.copies) {
            if (copy.path) paths.push(copy.path)
          }
        } else if (session.canonicalPath) {
          const stored = getSession(db, keyOf(session))
          const live = session.copies.find((one) => one.path === session.canonicalPath)
          // Reading all its files again, up to 34 of them, would leave the same rows.
          if (stored?.status === SAID_ONLY && live !== undefined && isUnchangedStoredCopy(stored, live.path, live)) {
            skipped++
            skippedSessionIds.push(stored.id)
            continue
          }
          exportInOrder(wholeCopiesSince(stored, session.copies), [session.canonicalPath])
        } else if (session.copies[0]?.path) {
          paths.push(session.copies[0].path)
        }
        if (paths.length) pathsToExport.push(paths)
        continue
      }

      // Check time window: sessions older than cutoffTime are skipped if specified
      const copy =
        (session.canonicalPath ? session.copies.find((c) => c.path === session.canonicalPath) : null) ??
        session.copies[0]
      if (!copy || !copy.path) {
        failures.push({
          kind: "unreadable",
          nativeId: session.nativeId,
          reason: "missing-path",
          timestamp: Date.now(),
        })
        reasonCounts["missing-path"] = (reasonCounts["missing-path"] ?? 0) + 1
        continue
      }

      if (options.cutoffTime !== undefined) {
        const eventTime = copy.lastEventAtMs ?? copy.mtimeMs
        if (eventTime && eventTime < options.cutoffTime) {
          skipped++
          tooOld.push(session.nativeId)
          continue
        }
      }

      // Check skip key using real copy metadata and copy keys
      if (session.status === "ambiguous") {
        let allCopiesSkipped = true
        const paths: string[] = []
        for (const c of session.copies) {
          if (!c.path) continue
          paths.push(c.path)
          const copyKey = c.key ?? `${session.provider}:${session.nativeId}`
          const stored = options.incremental ? storedCodexMap.get(copyKey) : getSession(db, copyKey)
          if (!isUnchangedStoredCopy(stored, c.path, c)) {
            allCopiesSkipped = false
          }
        }
        if (allCopiesSkipped) {
          skipped++
          skippedSessionIds.push(...session.copies.filter((copy) => copy.path).map((copy) => copy.key))
        } else {
          pathsToExport.push(paths)
        }
      } else {
        const targetPath = session.canonicalPath ?? copy.path
        const copyKey = keyOf(session)
        const stored = options.incremental ? storedCodexMap.get(copyKey) : getSession(db, copyKey)
        if (targetPath && isUnchangedStoredCopy(stored, targetPath, copy)) {
          skipped++
          skippedSessionIds.push(copyKey)
          continue
        }
        const wholeCopies = wholeCopiesSince(stored, session.copies)
        if (leavesLongOneForLater(stored, copy.sizeBytes, wholeCopies, options.rereadLongAfterMs)) {
          waiting.push(copyKey)
          skippedSessionIds.push(copyKey)
          continue
        }
        if (targetPath) exportInOrder(wholeCopies, [targetPath])
      }
    }
  }

  if (pathsToExport.length === 0) {
    return {
      discovered,
      canonical,
      ambiguous,
      sessions: 0,
      rows: 0,
      tools: 0,
      skipped,
      waiting,
      unreadable: failures.filter((failure) => failure.kind === "unreadable").length,
      errors: failures.filter((failure) => failure.kind === "error").length,
      retainedSessionIds: protectedSessionIds,
      tooOld,
      failures,
      reasonCounts,
      indexedSessionIds: skippedSessionIds,
    }
  }

  // Group scheduled calls toward 64 KiB (CTO 2026-11-05); a session's copies must stay together.
  // An oversized session goes alone, retaining the existing loud OS spawn limit.
  // Count UTF-8 arguments and NULs, leaving ample kernel/environment headroom.
  const argvBudget = 64 * 1024
  const maxGroupsPerBatch = options.deadlineMs !== undefined ? 16 : Infinity
  const fixedArgs = ["transcript", "export", "--provider", "all", "--json"]
  const fixedBytes = [agBin, ...fixedArgs].reduce((bytes, arg) => bytes + Buffer.byteLength(arg) + 1, 0)
  const exportBatches: Array<{ args: string[]; groupCount: number }> = []
  let exportArgs = [...fixedArgs]
  let exportGroupCount = 0
  let argvBytes = fixedBytes
  for (const group of pathsToExport) {
    const groupBytes = group.reduce((bytes, p) => bytes + Buffer.byteLength(p) + 1 + 7, 0)
    // The first one, which a search may have asked for by name, is in before Ag opens the others.
    const firstStaysAlone = options.signal !== undefined && exportBatches.length === 0
    if (
      exportArgs.length > fixedArgs.length &&
      (firstStaysAlone ||
        inLaterCall.has(group) ||
        exportGroupCount >= maxGroupsPerBatch ||
        argvBytes + groupBytes > argvBudget)
    ) {
      exportBatches.push({ args: exportArgs, groupCount: exportGroupCount })
      exportArgs = [...fixedArgs]
      exportGroupCount = 0
      argvBytes = fixedBytes
    }
    for (const p of group) exportArgs.push("--path", p)
    exportGroupCount++
    argvBytes += groupBytes
  }
  exportBatches.push({ args: exportArgs, groupCount: exportGroupCount })

  const batchResult = {
    sessions: 0,
    rows: 0,
    tools: 0,
    unreadable: 0,
    errors: 0,
    failures,
    reasonCounts,
    indexedSessionIds: [] as string[],
    retainedSessionIds: [] as string[],
  }

  const exportBatch = (exportArgs: string[]) =>
    new Promise<{
      sessions: number
      rows: number
      tools: number
      unreadable: number
      errors: number
      failures: CodexFailureRecord[]
      reasonCounts: Record<string, number>
      indexedSessionIds: string[]
      retainedSessionIds: string[]
    }>((resolve, reject) => {
      const child = spawn(agBin, exportArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        signal: options.signal,
        killSignal: "SIGKILL",
      })

      const batchIndexedSessionIds: string[] = []
      const batchRetainedSessionIds: string[] = []
      let currentSession: TranscriptExportSessionRecord | null = null
      const currentExistingCounts = new Map<string, number>()
      const currentBaselineCounts = new Map<string, number>()
      const currentHeadChanged = new Map<string, boolean>()
      const currentHeadFingerprints = new Map<string, string | null>()
      const currentKeepExisting = new Map<string, boolean>()
      const currentShortened = new Map<string, boolean>()
      const rowsNotSeen = new Map<string, RowsNotSeen>()
      const differsFromHere = new Set<string>()
      const isStored = (key: string, type: string, toolName: string | null, timestamp: number, text: string | null) => {
        const notSeen = rowsNotSeen.get(key)
        if (!notSeen || differsFromHere.has(key)) return false
        if (notSeen.get(signatureAsStored(type, toolName, timestamp, text))?.shift() !== undefined) return true
        // A search takes a row's number for its age, so in a whole file everything behind a new row is stored anew.
        if (!currentShortened.get(key)) differsFromHere.add(key)
        return false
      }
      const currentRowCounts = new Map<string, number>()
      let totalRowsThisSession = 0
      let totalToolsThisSession = 0
      let inTx = false
      let isFirstLine = true
      let doneRecord: Record<string, unknown> | null = null
      let stderr = ""
      let batchSessionCount = 0
      let batchRowCount = 0
      let batchToolCount = 0
      let batchUnreadableCount = 0
      let batchErrorCount = 0

      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8")
      })

      child.on("error", (err) => {
        if (inTx) {
          safeRollback(db)
          inTx = false
        }
        reject(new Error(`Failed to spawn ag transcript export: ${err.message}`))
      })

      let buffer = ""
      const handleLine = (line: string): boolean => {
        const trimmed = line.trim()
        if (!trimmed) return true

        let record: Record<string, unknown>
        try {
          record = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          if (inTx) {
            safeRollback(db)
            inTx = false
          }
          reject(new Error(`Malformed JSON from ag transcript export: ${trimmed}`))
          child.kill()
          return false
        }

        if (isFirstLine) {
          isFirstLine = false
          if (record.kind !== "schema" || (record.version !== 1 && record.version !== 2)) {
            reject(
              new Error(
                `Unsupported ag transcript schema version: expected 1 or 2, got ${record.version ?? "unknown"}`,
              ),
            )
            child.kill()
            return false
          }
          return true
        }

        if (record.kind === "session") {
          if (inTx) {
            safeRollback(db)
            inTx = false
            reject(
              new Error(
                `Protocol error: received session record for ${record.nativeId} while previous session was active`,
              ),
            )
            child.kill()
            return false
          }
          currentSession = record as unknown as TranscriptExportSessionRecord
          const nativeId = currentSession.nativeId
          const keys =
            currentSession.keys && currentSession.keys.length > 0
              ? currentSession.keys
              : currentSession.sessionKey
                ? [currentSession.sessionKey]
                : [`${currentSession.provider ?? "codex"}:${nativeId}`]

          currentExistingCounts.clear()
          currentBaselineCounts.clear()
          currentHeadChanged.clear()
          currentHeadFingerprints.clear()
          currentKeepExisting.clear()
          currentShortened.clear()
          rowsNotSeen.clear()
          differsFromHere.clear()

          for (const key of keys) {
            const matchedCopy =
              keys.length > 1
                ? currentSession.copies?.find((c) => c.key === key)
                : currentSession.copies?.find((c) => c.path === currentSession?.path)
            const copyPath = matchedCopy?.path ?? currentSession.path ?? ""
            const headFp = computeTranscriptHeadFingerprint(copyPath)
            currentHeadFingerprints.set(key, headFp)

            const existing = getSession(db, key)
            if (existing) {
              currentExistingCounts.set(key, existing.message_count)
              const priorCompacted =
                typeof existing.tail_fingerprint === "string" && existing.tail_fingerprint.startsWith("compacted:")
                  ? Number.parseInt(existing.tail_fingerprint.slice("compacted:".length), 10)
                  : Number.NaN
              const hasPriorCompacted = Number.isFinite(priorCompacted)
              const baselineCount = hasPriorCompacted ? priorCompacted : existing.message_count
              // Once thinned it is read from its first copy laid aside on; the live file's count says nothing about that.
              const startsOver = hasPriorCompacted && existing.status === SAID_ONLY
              currentBaselineCounts.set(key, startsOver ? 0 : baselineCount)
              const headChanged =
                existing.head_fingerprint != null
                  ? headFp !== null && headFp !== existing.head_fingerprint
                  : hasCompactionHeadMarker(copyPath)
              currentHeadChanged.set(key, headChanged)
              const shortened = headChanged || hasPriorCompacted
              const keepExisting = !options.force && existing.message_count > 0
              currentKeepExisting.set(key, keepExisting)
              currentShortened.set(key, keepExisting && shortened)
            } else {
              currentBaselineCounts.set(key, 0)
              currentHeadChanged.set(key, false)
              currentKeepExisting.set(key, false)
            }
          }

          try {
            // Retained sessions read signatures before inserting new rows. Reserve the writer now so a concurrent
            // metadata commit cannot leave that read snapshot unable to upgrade (SQLITE_BUSY_SNAPSHOT).
            db.run("BEGIN IMMEDIATE")
            inTx = true
          } catch (e) {
            reject(e)
            child.kill()
            return false
          }

          try {
            const defaultKey = `${currentSession.provider ?? "codex"}:${nativeId}`
            const keysToDelete = keys.filter((k) => !currentKeepExisting.get(k))
            if (keysToDelete.length > 0) {
              const deleteList = currentKeepExisting.get(defaultKey) ? keysToDelete : [defaultKey, ...keysToDelete]
              // Delete old rows for this native id inside the transaction by explicit keys list (A1: fully indexed)
              deleteCodexSessionKeys(db, deleteList)
            }
            for (const key of keys) {
              if (currentKeepExisting.get(key)) rowsNotSeen.set(key, rowsAsStored(db, key))
            }
          } catch (err) {
            safeRollback(db)
            inTx = false
            reject(err)
            child.kill()
            return false
          }

          currentRowCounts.clear()
          totalRowsThisSession = 0
          totalToolsThisSession = 0
        } else if (record.kind === "row") {
          if (!currentSession || !inTx) {
            if (inTx) safeRollback(db)
            inTx = false
            reject(new Error(`Protocol error: received row record without active session transaction`))
            child.kill()
            return false
          }
          const row = record as unknown as TranscriptExportRowRecord
          const key = row.sessionKey
          const createdAtMs = currentSession.createdAt ? new Date(currentSession.createdAt).getTime() : Date.now()
          const rowTimestamp = row.timestamp ? new Date(row.timestamp).getTime() : createdAtMs

          if (!isStored(key, row.role, null, rowTimestamp, row.text)) {
            try {
              insertMessage(
                db,
                null,
                key,
                row.role,
                row.text,
                null,
                null,
                rowTimestamp,
                row.duplicateOf ?? null,
                row.line ?? null,
              )
            } catch (err) {
              safeRollback(db)
              inTx = false
              reject(err)
              child.kill()
              return false
            }
          }

          currentRowCounts.set(key, (currentRowCounts.get(key) ?? 0) + 1)
          totalRowsThisSession++
        } else if (record.kind === "tool") {
          if (!currentSession || !inTx) {
            if (inTx) safeRollback(db)
            inTx = false
            reject(new Error(`Protocol error: received tool record without active session transaction`))
            child.kill()
            return false
          }
          const tool = record as unknown as TranscriptExportToolRecord
          const key = tool.sessionKey
          const createdAtMs = currentSession.createdAt ? new Date(currentSession.createdAt).getTime() : Date.now()
          const toolTimestamp = tool.timestamp ? new Date(tool.timestamp).getTime() : createdAtMs
          const toolType = tool.phase === "call" ? "tool_use" : "tool_result"
          const filePaths = tool.phase === "call" ? extractToolFilePathsFromArguments(tool.text) : null

          if (!isStored(key, toolType, tool.toolName ?? null, toolTimestamp, tool.text)) {
            try {
              insertMessage(
                db,
                null,
                key,
                toolType,
                tool.text,
                tool.toolName ?? null,
                filePaths,
                toolTimestamp,
                tool.duplicateOf ?? null,
                tool.line ?? null,
              )
            } catch (err) {
              safeRollback(db)
              inTx = false
              reject(err)
              child.kill()
              return false
            }
          }

          // A stored tool event is a message; message_count is the count of stored
          // messages for the session, and the wire's narration-only `rows` stays separate.
          currentRowCounts.set(key, (currentRowCounts.get(key) ?? 0) + 1)
          totalRowsThisSession++
          totalToolsThisSession++
        } else if (record.kind === "skipped") {
          const reason = String(record.reason ?? "unknown-skip")
          reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1
          skippedRecordCount++
        } else if (record.kind === "unreadable") {
          const reason = String(record.reason ?? "unknown-unreadable")
          reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1
          failures.push({
            kind: "unreadable",
            path: (record.path as string) || (currentSession?.path ?? ""),
            reason,
            timestamp: Date.now(),
          })
          batchUnreadableCount++
        } else if (record.kind === "error") {
          const reason = String(record.reason ?? record.message ?? "unknown-error")
          reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1
          failures.push({
            kind: "error",
            path: (record.path as string) || (currentSession?.path ?? ""),
            reason,
            timestamp: Date.now(),
          })
          batchErrorCount++
        } else if (record.kind === "end") {
          if (!currentSession || !inTx) {
            if (inTx) safeRollback(db)
            inTx = false
            reject(new Error(`Protocol error: received end record without active session`))
            child.kill()
            return false
          }

          const endRecord = record as unknown as TranscriptExportEndRecord
          if (!endRecord.status) {
            if (inTx) safeRollback(db)
            inTx = false
            reject(
              new Error(
                `Protocol error: received end record without status for session ${currentSession.nativeId || currentSession.path}`,
              ),
            )
            child.kill()
            return false
          }

          const status = endRecord.status
          const nativeId = endRecord.nativeId
          const keys =
            currentSession.keys && currentSession.keys.length > 0
              ? currentSession.keys
              : currentSession.sessionKey
                ? [currentSession.sessionKey]
                : [`${currentSession.provider ?? "codex"}:${nativeId}`]
          const createdAtMs = currentSession.createdAt ? new Date(currentSession.createdAt).getTime() : Date.now()

          if (status === "bad-header" || status === "unreadable") {
            safeRollback(db)
            inTx = false
            batchUnreadableCount++
            const reason = status
            reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1
            const now = Date.now()
            failures.push({
              kind: "unreadable",
              path: currentSession.path,
              nativeId: currentSession.nativeId,
              reason,
              timestamp: now,
            })

            const session = currentSession
            for (const key of keys) {
              // Stated rule: for ambiguous copies (multiple keys), the copy matching key; for single key, the copy matching session.path
              const matchedCopy =
                keys.length > 1
                  ? session.copies?.find((c) => c.key === key)
                  : session.copies?.find((c) => c.path === session.path)
              const copyPath = matchedCopy?.path ?? session.path
              let copySize = matchedCopy?.sizeBytes ?? (copyPath === session.path ? session.sizeBytes : null)
              let copyMtime = matchedCopy?.mtimeMs ?? (copyPath === session.path ? session.mtimeMs : null)
              const copyLastEvent = matchedCopy?.lastEventAtMs ?? session.lastEventAtMs

              if (copySize == null || copyMtime == null) {
                try {
                  const st = fs.statSync(copyPath)
                  if (copySize == null) copySize = st.size
                  if (copyMtime == null) copyMtime = st.mtimeMs ?? st.mtime.getTime()
                } catch {
                  // silent-fallback-allow: file might have been deleted or inaccessible
                }
              }

              const existing = getSession(db, key)
              if (existing) {
                updateSessionStatus(db, key, `stale-${status}`, {
                  jsonlPath: copyPath,
                  failureReason: reason,
                  failureTime: now,
                  sizeBytes: copySize,
                  mtimeMs: copyMtime,
                  lastEventAtMs: copyLastEvent,
                })
              } else {
                upsertSession(db, key, currentSession.cwd || "", copyPath, createdAtMs, Date.now(), 0, null, {
                  status: status,
                  failureReason: reason,
                  failureTime: now,
                  sizeBytes: copySize,
                  mtimeMs: copyMtime,
                  lastEventAtMs: copyLastEvent,
                  cwd: currentSession.cwd || null,
                })
              }
            }
            batchRetainedSessionIds.push(...keys)
          } else if (status === "complete" || status === "incomplete-tail") {
            // Check shrink condition (D1): a lower re-read row count on an unchanged head is a projector regression
            // (or file truncation without compaction) and is refused as shrunk; when the head fingerprint changed
            // on compaction, existing rows were preserved above and the union is committed.
            let isShrunk = false
            let shrinkOldCount = 0
            let shrinkNewCount = 0
            for (const key of keys) {
              const baselineCount = currentBaselineCounts.get(key) ?? currentExistingCounts.get(key) ?? 0
              const newCount = currentRowCounts.get(key) ?? 0
              const headChanged = currentHeadChanged.get(key) ?? false
              if (baselineCount > newCount && !options.force && !headChanged) {
                isShrunk = true
                shrinkOldCount = currentExistingCounts.get(key) ?? baselineCount
                shrinkNewCount = newCount
              }
            }

            if (isShrunk) {
              safeRollback(db)
              inTx = false
              const reason = "shrunk"
              reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1
              const now = Date.now()
              const shrinkReason = `shrunk: prior count ${shrinkOldCount} > new count ${shrinkNewCount}`
              failures.push({
                kind: "skipped",
                path: currentSession.path,
                nativeId: currentSession.nativeId,
                reason: shrinkReason,
                timestamp: now,
                oldRowCount: shrinkOldCount,
                newRowCount: shrinkNewCount,
              })
              const session = currentSession
              for (const key of keys) {
                const matchedCopy =
                  keys.length > 1
                    ? session?.copies?.find((c) => c.key === key)
                    : session?.copies?.find((c) => c.path === session?.path)
                const copyPath = matchedCopy?.path ?? session?.path ?? ""
                let copySize = matchedCopy?.sizeBytes ?? (copyPath === session?.path ? session?.sizeBytes : null)
                let copyMtime = matchedCopy?.mtimeMs ?? (copyPath === session?.path ? session?.mtimeMs : null)
                const copyLastEvent = matchedCopy?.lastEventAtMs ?? session?.lastEventAtMs ?? null

                if (copySize == null || copyMtime == null) {
                  try {
                    const st = fs.statSync(copyPath)
                    if (copySize == null) copySize = st.size
                    if (copyMtime == null) copyMtime = st.mtimeMs ?? st.mtime.getTime()
                  } catch {
                    // silent-fallback-allow: file might have been deleted or inaccessible
                  }
                }

                const headFp = currentHeadFingerprints.get(key) ?? computeTranscriptHeadFingerprint(copyPath)
                updateSessionStatus(db, key, "shrunk", {
                  failureReason: shrinkReason,
                  failureTime: now,
                  shrinkOldCount,
                  shrinkNewCount,
                  sizeBytes: copySize,
                  mtimeMs: copyMtime,
                  lastEventAtMs: copyLastEvent,
                  jsonlPath: copyPath,
                  headFingerprint: headFp,
                })
              }
              batchRetainedSessionIds.push(...keys)
            } else {
              try {
                const session = currentSession
                for (const key of keys) {
                  const rereadCount = currentRowCounts.get(key) ?? 0
                  const kept = currentKeepExisting.get(key) ?? false
                  const shortened = currentShortened.get(key) ?? false
                  if (kept && !shortened) {
                    // A whole file holds everything: a row it lacks was taken back or stored anew.
                    const drop = getCachedStatement(db, "DELETE FROM messages WHERE id = ?")
                    for (const ids of rowsNotSeen.get(key)?.values() ?? []) for (const id of ids) drop.run(id)
                  }
                  const count = kept
                    ? ((
                        db.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ?").get(key) as {
                          c: number
                        } | null
                      )?.c ?? rereadCount)
                    : rereadCount
                  // Stated rule: for ambiguous copies (multiple keys), the copy matching key; for single key, the copy matching session.path
                  const matchedCopy =
                    keys.length > 1
                      ? session.copies?.find((c) => c.key === key)
                      : session.copies?.find((c) => c.path === session.path)
                  const copyPath = matchedCopy?.path ?? session.path
                  const copySize = matchedCopy?.sizeBytes ?? session.sizeBytes
                  const copyMtime = matchedCopy?.mtimeMs ?? session.mtimeMs ?? Date.now()
                  const copyLastEvent = matchedCopy?.lastEventAtMs ?? session.lastEventAtMs ?? null
                  const headFp = currentHeadFingerprints.get(key) ?? computeTranscriptHeadFingerprint(copyPath)
                  const tailFp = shortened ? `compacted:${rereadCount}` : null

                  upsertSession(db, key, session.cwd || "", copyPath, createdAtMs, copyMtime, count, null, {
                    status: status,
                    sizeBytes: copySize,
                    mtimeMs: copyMtime,
                    lastEventAtMs: copyLastEvent,
                    cwd: session.cwd || null,
                    headFingerprint: headFp,
                    tailFingerprint: tailFp,
                  })
                }
                // The files laid aside come before the live one, and only its date says how old the conversation is.
                const listed = byLiveFile.get(session.path)
                if (listed !== undefined) {
                  const laidAside = wholeCopiesSince(undefined, listed.copies).map((copy) => copy.path)
                  for (const key of keys) keepOnlyWhatWasSaid(db, key, laidAside)
                }

                db.run("COMMIT")
                inTx = false
                batchRowCount += totalRowsThisSession
                batchToolCount += totalToolsThisSession
                batchSessionCount++
                batchIndexedSessionIds.push(...keys)
              } catch (err) {
                safeRollback(db)
                inTx = false
                reject(err)
                child.kill()
                return false
              }
            }
          } else {
            if (inTx) safeRollback(db)
            inTx = false
            reject(
              new Error(
                `Protocol error: unknown end record status "${status}" for session ${currentSession.nativeId || currentSession.path}`,
              ),
            )
            child.kill()
            return false
          }

          options.onProgress?.({
            sessionsProcessed: batchResult.sessions + batchSessionCount,
            messagesIndexed: batchResult.rows + batchRowCount,
            currentSession: nativeId,
          })

          currentSession = null
          currentExistingCounts.clear()
          currentRowCounts.clear()
          totalRowsThisSession = 0
        } else if (record.kind === "done") {
          doneRecord = record
        }
        return true
      }

      const decoder = new StringDecoder("utf8")
      child.stdout.on("data", (chunk: Buffer) => {
        if (options.signal?.aborted) return
        buffer += decoder.write(chunk)
        let idx: number
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          if (!handleLine(line)) return
        }
      })

      child.on("close", (code, signal) => {
        if (options.signal?.aborted) {
          if (inTx) safeRollback(db)
          inTx = false
          reject(options.signal.reason)
          return
        }
        buffer += decoder.end()
        if (buffer.trim()) {
          if (!handleLine(buffer)) return
        }
        if (inTx) {
          safeRollback(db)
          inTx = false
          reject(
            new Error(
              `ag transcript export stream ended abruptly during active transaction for session ${currentSession?.nativeId ?? "unknown"} (committed ${batchResult.sessions + batchSessionCount} sessions [${[...batchResult.indexedSessionIds, ...batchIndexedSessionIds].join(", ")}], ${batchResult.rows + batchRowCount} rows prior to interruption; exit code ${code}; signal ${signal ?? "none"}; stderr ${JSON.stringify(stderr.trim())})`,
            ),
          )
          return
        }
        if (!doneRecord) {
          const failureDetails =
            failures.length > 0
              ? ` (recorded ${failures.length} failures: ${failures.map((f) => `${f.kind}:${f.reason}${f.path ? ` [${f.path}]` : ""}${f.timestamp ? ` (at ${new Date(f.timestamp).toISOString()})` : ""}${f.oldRowCount !== undefined ? ` [rows: ${f.oldRowCount} -> ${f.newRowCount}]` : ""}`).join(", ")})`
              : ""
          const committedProgress = ` (committed ${batchResult.sessions + batchSessionCount} sessions [${[...batchResult.indexedSessionIds, ...batchIndexedSessionIds].join(", ")}], ${batchResult.rows + batchRowCount} rows prior to error)`
          const err = new Error(
            `ag transcript export ${code !== 0 ? `exited with code ${code}: ` : "stream ended without done record"}${stderr.trim()}${failureDetails}${committedProgress}`,
          )
          ;(err as any).failures = failures
          reject(err)
          return
        }
        const hasLedgeredIssues =
          failures.length > 0 || skippedRecordCount > 0 || batchUnreadableCount > 0 || batchErrorCount > 0
        if (code !== 0 && !(code === 1 && hasLedgeredIssues)) {
          const failureDetails =
            failures.length > 0
              ? ` (recorded ${failures.length} failures: ${failures.map((f) => `${f.kind}:${f.reason}${f.path ? ` [${f.path}]` : ""}${f.timestamp ? ` (at ${new Date(f.timestamp).toISOString()})` : ""}${f.oldRowCount !== undefined ? ` [rows: ${f.oldRowCount} -> ${f.newRowCount}]` : ""}`).join(", ")})`
              : ""
          const committedProgress = ` (committed ${batchResult.sessions + batchSessionCount} sessions [${[...batchResult.indexedSessionIds, ...batchIndexedSessionIds].join(", ")}], ${batchResult.rows + batchRowCount} rows prior to error)`
          const err = new Error(
            `ag transcript export exited with code ${code}: ${stderr.trim()}${failureDetails}${committedProgress}`,
          )
          ;(err as any).failures = failures
          reject(err)
          return
        }
        resolve({
          sessions: batchSessionCount,
          rows: batchRowCount,
          tools: batchToolCount,
          unreadable: batchUnreadableCount,
          errors: batchErrorCount,
          failures,
          reasonCounts,
          indexedSessionIds: batchIndexedSessionIds,
          retainedSessionIds: batchRetainedSessionIds,
        })
      })
    })

  let stoppedAtBudget: CodexIndexResult["stoppedAtBudget"]
  for (let batchIndex = 0; batchIndex < exportBatches.length; batchIndex++) {
    options.signal?.throwIfAborted()
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      let sessionsRemaining = 0
      for (let rest = batchIndex; rest < exportBatches.length; rest++) {
        sessionsRemaining += exportBatches[rest]!.groupCount
      }
      stoppedAtBudget = { sessionsRemaining }
      break
    }
    const result = await exportBatch(exportBatches[batchIndex]!.args)
    batchResult.sessions += result.sessions
    batchResult.rows += result.rows
    batchResult.tools += result.tools
    batchResult.unreadable += result.unreadable
    batchResult.errors += result.errors
    batchResult.indexedSessionIds.push(...result.indexedSessionIds)
    batchResult.retainedSessionIds.push(...result.retainedSessionIds)
    // failures/reasonCounts are shared with the existing wire consumer, not copied per batch.
  }

  return {
    discovered,
    canonical,
    ambiguous,
    sessions: batchResult.sessions,
    rows: batchResult.rows,
    tools: batchResult.tools,
    skipped,
    waiting,
    unreadable: batchResult.unreadable,
    errors: batchResult.errors,
    failures: batchResult.failures,
    reasonCounts: batchResult.reasonCounts,
    indexedSessionIds: [...skippedSessionIds, ...batchResult.indexedSessionIds],
    retainedSessionIds: [...protectedSessionIds, ...batchResult.retainedSessionIds],
    tooOld,
    ...(stoppedAtBudget === undefined ? {} : { stoppedAtBudget }),
  }
}
