/**
 * qmd transcript export adapter for the canonical Recall CLI.
 *
 * When RECALL_SESSIONS_DIR and RECALL_REJECTED_DIR are explicitly set,
 * exports Claude Code session JSONLs as plain markdown for qmd collections.
 * Interactive search, indexing, status, and session hooks belong to the
 * canonical FTS-backed CLI and `tribe hook`; this module must not grow a
 * second dispatcher for them.
 *
 * Design notes:
 *   - Session markdown is the source of truth for everything except the live
 *     JSONL files. qmd indexes it via its post-commit hook + `qmd update`.
 *   - Output filename: YYYY-MM-DDTHHMM-<slug>.md (per EPIC - Knowledge Infra plan).
 *   - Idempotent: existing output files are skipped unless --force.
 *   - SessionEnd hook mode emits the event's valid empty response after the
 *     export side effect.
 */
import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync, openSync, readSync, closeSync } from "node:fs"
import { StringDecoder } from "node:string_decoder"
import { join, resolve } from "node:path"
import { homedir } from "node:os"
import { spawn } from "node:child_process"
import { emitHookJson as envelopeEmitHookJson } from "../../injection-envelope/src/index.ts"
// Reject corrupted/decayed/stuck-loop exports before they reach qmd.
import { hideKeys } from "./lib/keys.ts"
import { analyzeQuality } from "./lib/quality-gate.ts"

export interface ExportOptions {
  session?: string
  all?: boolean
  force?: boolean
  catchup?: boolean
  hook?: boolean
}

export function cmdExport(options: ExportOptions): void {
  exportTranscripts(options)
}

const HOME = homedir()
const CLAUDE_PROJECTS_DIR = `${HOME}/.claude/projects`
const QMD = "qmd"

interface ExportDirs {
  sessionsDir: string
  rejectedDir: string
}

function explicitEnv(name: "RECALL_SESSIONS_DIR" | "RECALL_REJECTED_DIR"): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

function resolveExportDirs(isHook: boolean): ExportDirs | undefined {
  const sessionsDir = explicitEnv("RECALL_SESSIONS_DIR")
  const rejectedDir = explicitEnv("RECALL_REJECTED_DIR")
  const missing = [
    sessionsDir ? undefined : "RECALL_SESSIONS_DIR",
    rejectedDir ? undefined : "RECALL_REJECTED_DIR",
  ].filter((name): name is string => Boolean(name))

  if (sessionsDir && rejectedDir) return { sessionsDir, rejectedDir }

  const message = `recall export: ${missing.join(" and ")} required; no default export directory is used`
  if (isHook) {
    process.stderr.write(`${message}; skipping export\n`)
    return undefined
  }

  process.stderr.write(`${message}\n`)
  process.exit(2)
}

// ── JSONL session parsing ────────────────────────────────────────────────

interface ContentBlock {
  type: string
  text?: string
  name?: string
}

interface JsonlEntry {
  type?: string
  sessionId?: string
  timestamp?: string
  cwd?: string
  message?: {
    role?: "user" | "assistant" | "system"
    content?: string | ContentBlock[]
  }
}

function extractText(entry: JsonlEntry): string {
  const content = entry.message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n")
  }
  return ""
}

interface SessionMeta {
  sessionId: string
  jsonlPath: string
  startTime: Date
  project: string
  firstUserText: string
}

/**
 * Stream a jsonl file line-by-line through a bounded 256KB read buffer.
 * Blank lines are skipped. The callback may return `false` to stop the
 * scan early.
 *
 * This exists because `--catchup` runs on every Claude SessionStart over
 * EVERY transcript under ~/.claude/projects (multi-GB corpora are normal).
 * The previous whole-file `readFileSync` + `split("\n")` materialized ≥4x
 * each file's bytes in JS heap inside a tight sync loop — RSS climbed to
 * ~7GB and tripped Silver Code's ACP backend RSS watchdog, killing the
 * session right after `--resume` (km bead 19775).
 */
/**
 * The read chunk bounds the READ, never the RECORD: `carry` grew until a
 * newline, so one long record was still an unbounded allocation and a single
 * multi-megabyte record could exhaust Recall's memory (km bead 27785). This is
 * the reviewed finite raw-record budget — 4 MiB excluding the newline, a named
 * policy constant rather than a measured production maximum, and the same value
 * CTO approved for the shared reader. It is enforced on every call: only
 * `options.maxRecordBytes`, for a test, may lower it, and never by accident.
 * (hub/tribe/research/27702-bounded-summary-architecture.md:143).
 */
export const RECORD_BYTE_LIMIT = 4 * 1024 * 1024

/** A record that exceeded the raw-record budget; its bytes were not retained. */
export interface OversizedJsonlRecord {
  /** 1-based physical line in the file, counting blank lines. */
  physicalLine: number
  /** Byte length of the record, excluding its newline. */
  bytes: number
  /** The budget it exceeded. */
  limit: number
}

export interface JsonlRecordOptions {
  /**
   * Lower the reviewed per-record budget (tests only). The bound is
   * unconditional: this can shrink it, never raise it or switch it off
   * (@cto a5c75ab2 — an opt-in bound is how 28129 happened).
   */
  maxRecordBytes?: number
  /**
   * Named account of each over-budget record. Its bytes are dropped while the
   * scan continues to the next newline, so the record's position and every
   * later record survive; this callback is then the only account of them.
   * Absent, the reader writes one stderr line instead — never a silent drop.
   */
  onOversized?: (record: OversizedJsonlRecord) => void
}

/** The reader's default account of an elided record: path, physical line, bytes and limit. */
export function oversizedRecordDiagnostic(path: string, record: OversizedJsonlRecord): string {
  return (
    `recall: ${path} physical line ${record.physicalLine} holds a ${record.bytes}-byte jsonl ` +
    `record, over the ${record.limit}-byte raw-record limit; its bytes were not retained\n`
  )
}

export function forEachJsonlLine(
  path: string,
  onLine: (line: string) => boolean | undefined | void,
  options: JsonlRecordOptions = {},
): void {
  // The budget is unconditional in the owner: an opt-in bound is how 28129
  // happened, with most callers simply not opting in (@cto a5c75ab2). Callers
  // may lower it for a test; nothing can raise or disable it.
  const limit = Math.min(options.maxRecordBytes ?? RECORD_BYTE_LIMIT, RECORD_BYTE_LIMIT)
  const report =
    options.onOversized ??
    ((record: OversizedJsonlRecord) => process.stderr.write(oversizedRecordDiagnostic(path, record)))
  const fd = openSync(path, "r")
  try {
    // StringDecoder carries partial multi-byte UTF-8 sequences across
    // chunk boundaries — a bare toString() would emit U+FFFD there.
    let decoder = new StringDecoder("utf8")
    const chunk = Buffer.alloc(256 * 1024)
    let carry = ""
    let recordBytes = 0
    // Would the current record still trim to empty? Tracked across every byte,
    // decoded or dropped, so the trimmed-blank skip can never swallow a record
    // whose non-blank bytes all precede the budget (@cto 57a7222).
    let blank = true
    let physicalLine = 0
    let overflowed = false

    // Report the record that just ended. Returns false when onLine asked to stop.
    const endRecord = (): boolean | undefined | void => {
      physicalLine++
      const record = carry
      const bytes = recordBytes
      const oversized = overflowed
      const wasBlank = blank
      carry = ""
      recordBytes = 0
      blank = true
      overflowed = false
      if (oversized) {
        // A record that only ever held whitespace keeps the trimmed-blank skip
        // at any size; a record that lost real content is named, never dropped
        // silently.
        if (wasBlank) return
        return report({ physicalLine, bytes, limit })
      }
      if (record.trim().length === 0) return
      return onLine(record)
    }

    // Take one raw byte range of the current record: [from, to) ends at the
    // record's newline or at the end of the chunk. Only the bytes the budget
    // still allows are decoded — past the limit they are counted and dropped
    // undecoded, so an arbitrarily long record can never be retained. Counting
    // RAW bytes (not the decoded string) keeps `bytes` exact even when the
    // decoder holds a partial UTF-8 sequence at a chunk boundary.
    const consumeRange = (buf: Buffer, from: number, to: number): void => {
      const room = limit - recordBytes
      const decodedTo = Math.min(to, from + Math.max(room, 0))
      if (decodedTo > from) {
        const text = decoder.write(buf.subarray(from, decodedTo))
        if (blank && text.trim().length > 0) blank = false
        carry += text
      }
      recordBytes += to - from
      if (to <= decodedTo) return
      // Bytes past the budget. 0x0A never occurs inside a multibyte UTF-8
      // sequence, so a dropped range needs no decoder — only its blankness,
      // read from raw bytes (ASCII whitespace; anything else errs loud).
      if (blank) {
        for (let i = decodedTo; i < to; i++) {
          const b = buf[i] as number
          if (b === 0x20 || (b >= 0x09 && b <= 0x0d)) continue
          blank = false
          break
        }
      }
      overflowed = true
      carry = ""
    }

    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n <= 0) break
      const buf = chunk.subarray(0, n)
      let start = 0
      for (;;) {
        const nl = buf.indexOf(0x0a, start)
        consumeRange(buf, start, nl < 0 ? buf.length : nl)
        if (nl < 0) break
        start = nl + 1
        if (overflowed) {
          // Any partial sequence the decoder still held belongs to the dropped
          // bytes, so the next record starts from a fresh decoder state.
          decoder = new StringDecoder("utf8")
        } else {
          // The newline ended the record, so a truncated sequence the decoder
          // still holds belongs to THIS record — the whole-chunk reader
          // resolved it to U+FFFD here, and feeding those bytes to the next
          // record would tear a valid record that follows (@cto 0cca6f35e
          // review). `end()` returns the replacement character and resets the
          // decoder for the next record; its bytes are already counted.
          const tail = decoder.end()
          if (tail.length > 0) {
            if (blank && tail.trim().length > 0) blank = false
            carry += tail
          }
        }
        if (endRecord() === false) return
      }
    }
    if (!overflowed) {
      // The same for a final record with no trailing newline. Its held bytes
      // were already counted by consumeRange, so appending the flushed text
      // must not re-count them (a 1–3 byte partial re-encodes as 3).
      const tail = decoder.end()
      if (tail.length > 0) {
        if (blank && tail.trim().length > 0) blank = false
        carry += tail
      }
    }
    // A final record with no trailing newline. `carry` holds it while it fits;
    // once elided only recordBytes is left to say the record was there at all.
    if (carry.length > 0 || recordBytes > 0) endRecord()
  } finally {
    closeSync(fd)
  }
}

export function readSessionMeta(
  jsonlPath: string,
  report?: (record: OversizedJsonlRecord) => void,
): SessionMeta | undefined {
  let sessionId = ""
  let startTime: Date | undefined
  let project = ""
  let firstUserText = ""

  try {
    forEachJsonlLine(
      jsonlPath,
      (line) => {
        let entry: JsonlEntry
        try {
          entry = JSON.parse(line) as JsonlEntry
        } catch {
          return
        }
        if (!sessionId && entry.sessionId) sessionId = entry.sessionId
        if (!startTime && entry.timestamp) startTime = new Date(entry.timestamp)
        if (!project && entry.cwd) project = entry.cwd
        if (!firstUserText && entry.type === "user") {
          const txt = extractText(entry).trim()
          // Skip synthetic system-generated user turns (tool results, reminders)
          if (txt && !txt.startsWith("<") && !txt.startsWith("[")) {
            firstUserText = hideKeys(txt).slice(0, 200)
          }
        }
        // Every field is first-write-wins, so once all are known no later line
        // can change the result — stop reading. (messageCount, the one field
        // that needed a full scan, moved into renderSessionMarkdown, which only
        // runs for sessions that actually get exported.)
        if (sessionId && startTime && project && firstUserText) return false
        return
      },
      // No bound options: the reader's own budget applies to every call. An
      // elided record is named by `report` when the caller passed one, and by
      // the reader's loud default otherwise (@cto a5c75ab2).
      report ? { onOversized: report } : undefined,
    )
  } catch {
    // silent-fallback-allow: unreadable transcript cannot contribute qmd session metadata.
    return undefined
  }

  if (!sessionId || !startTime) return undefined
  return { sessionId, jsonlPath, startTime, project, firstUserText }
}

export function slugFromText(text: string): string {
  const clean = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  const words = clean.split(" ").slice(0, 8).join("-")
  return words.slice(0, 50) || "session"
}

function sessionFilename(meta: SessionMeta): string {
  const d = meta.startTime
  const pad = (n: number) => String(n).padStart(2, "0")
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}`
  const slug = slugFromText(meta.firstUserText)
  return `${date}T${time}-${slug}.md`
}

// ── markdown rendering ───────────────────────────────────────────────────

/**
 * The named account of ONE over-budget record, rendered in the export at the
 * record's own position. The bytes are deliberately not exported, so this line
 * is what keeps the elision visible instead of silent (27785 AC2).
 */
function oversizedRecordPlaceholder(record: OversizedJsonlRecord): string {
  return (
    `[oversized record elided: physical line ${record.physicalLine}, ` +
    `${record.bytes} bytes, limit ${record.limit} bytes]`
  )
}

export function renderSessionMarkdown(
  meta: SessionMeta,
  report: (record: OversizedJsonlRecord) => void = (record) =>
    process.stderr.write(oversizedRecordDiagnostic(meta.jsonlPath, record)),
): string {
  // One streamed pass: count user/assistant entries (frontmatter `messages:`)
  // and collect the visible body. Counting happens BEFORE the contamination /
  // empty-text / synthetic-turn filters — identical semantics to the legacy
  // whole-file readSessionMeta counter.
  let messageCount = 0
  const body: string[] = []
  forEachJsonlLine(
    meta.jsonlPath,
    (line) => {
      let entry: JsonlEntry
      try {
        entry = JSON.parse(line) as JsonlEntry
      } catch {
        return
      }
      if (entry.type === "user" || entry.type === "assistant") messageCount++
      if (entry.type !== "user" && entry.type !== "assistant" && entry.type !== "system") return
      // Cross-session contamination guard. Claude Code occasionally writes
      // entries from a different sessionId into a JSONL — when this happens,
      // the rendered markdown ends up with fragments from unrelated sessions
      // joined mid-conversation, which then gets indexed and surfaces as
      // jumbled "memory" hits. Filter to entries that match the file's primary
      // sessionId (set by the first-seen entry in readSessionMeta).
      if (entry.sessionId && entry.sessionId !== meta.sessionId) return
      const text = extractText(entry).trim()
      if (!text) return
      // Skip synthetic user turns that are just tool results wrapped as user
      if (entry.type === "user" && (text.startsWith("<") || text.startsWith("["))) return
      const heading = entry.type === "user" ? "## User" : entry.type === "assistant" ? "## Assistant" : "## System"
      body.push(heading)
      body.push("")
      body.push(text)
      body.push("")
    },
    {
      onOversized: (record) => {
        body.push(oversizedRecordPlaceholder(record))
        body.push("")
        // The placeholder names it inside the export; `report` names it outside
        // — the caller's handler, or the loud default above.
        report(record)
      },
    },
  )

  const out: string[] = []
  out.push("---")
  out.push(`session_id: ${meta.sessionId}`)
  out.push(`started: ${meta.startTime.toISOString()}`)
  out.push(`project: ${meta.project}`)
  out.push(`messages: ${messageCount}`)
  out.push(`source: ${meta.jsonlPath}`)
  out.push("---")
  out.push("")
  out.push(`# Session ${meta.startTime.toISOString().slice(0, 16).replace("T", " ")}`)
  out.push("")
  if (meta.firstUserText) {
    out.push(`> ${meta.firstUserText.replace(/\n/g, " ").slice(0, 160)}`)
    out.push("")
  }
  out.push(...body)
  return out.join("\n")
}

// ── commands ─────────────────────────────────────────────────────────────

function listAllJsonlPaths(): string[] {
  if (!existsSync(CLAUDE_PROJECTS_DIR)) return []
  const paths: string[] = []
  for (const entry of readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pdir = join(CLAUDE_PROJECTS_DIR, entry.name)
    try {
      for (const f of readdirSync(pdir)) {
        if (f.endsWith(".jsonl")) paths.push(join(pdir, f))
      }
    } catch {
      /* skip unreadable project dir */
    }
  }
  return paths
}

function findJsonlBySessionId(sessionId: string): string | undefined {
  if (!existsSync(CLAUDE_PROJECTS_DIR)) return undefined
  // Session IDs are UUIDs. Reject anything else to prevent path traversal via
  // sessionId containing slashes or "..".
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    return undefined
  }
  for (const entry of readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = join(CLAUDE_PROJECTS_DIR, entry.name, `${sessionId}.jsonl`)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Ask Bun's GC to run between large per-session renders. A backfill over many
 * multi-hundred-MB transcripts in one tight sync loop never yields to the
 * event loop, so freed render strings pile up and RSS ratchets toward the
 * silvercode ACP backend RSS watchdog limit (19775). No-op outside bun.
 */
function gcNudge(): void {
  const bun = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun
  if (typeof bun?.gc === "function") bun.gc(false)
}

function exportTranscripts(options: ExportOptions): void {
  const force = options.force ?? false
  const all = options.all ?? false
  const isHook = options.hook ?? false
  // --catchup: "export anything missing, silently".
  // Same filesystem scan as --all but:
  //   - stderr stays empty unless we actually wrote something (no spam on
  //     every SessionStart when there's nothing to do)
  //   - when combined with --hook, emits a valid empty hook response
  //   - fires a fire-and-forget `qmd update` at the end if new files were
  //     written, so the search index picks up fresh exports without the user
  //     having to remember to run `qmd update`
  // This is the "system always tries to complete stuff" path: wire it into
  // SessionStart and missing-export state self-heals over time.
  const isCatchup = options.catchup ?? false

  let jsonlPaths: string[] = []
  if (isCatchup) {
    jsonlPaths = listAllJsonlPaths()
  } else if (isHook) {
    // SessionEnd hook input shape: JSON on stdin with { session_id, ... }
    // We read it, find the matching JSONL, export it, then emit empty hook JSON.
    let raw = ""
    try {
      raw = readFileSync(0, "utf-8")
    } catch {
      /* no stdin */
    }
    let input: { session_id?: string } = {}
    try {
      input = JSON.parse(raw) as { session_id?: string }
    } catch {
      /* ignore */
    }
    const sid = input.session_id
    if (!sid) {
      // No session id — emit valid empty hook JSON and exit cleanly.
      process.stdout.write(envelopeEmitHookJson("SessionEnd"))
      return
    }
    const found = findJsonlBySessionId(sid)
    if (!found) {
      process.stdout.write(envelopeEmitHookJson("SessionEnd"))
      return
    }
    jsonlPaths = [found]
  } else if (all) {
    jsonlPaths = listAllJsonlPaths()
  } else {
    const positional = options.session
    if (!positional) {
      process.stderr.write("usage: recall export <session-id|jsonl-path> | --all [--force] | --hook\n")
      process.exit(2)
    }
    if (positional.includes("/") || positional.endsWith(".jsonl")) {
      // Restrict explicit paths to jsonl files under ~/.claude/projects/ so
      // users can't accidentally (or be tricked into) exporting arbitrary
      // filesystem content into the configured export directory.
      const abs = resolve(positional)
      if (!abs.startsWith(CLAUDE_PROJECTS_DIR + "/") || !abs.endsWith(".jsonl")) {
        process.stderr.write(
          `recall export: path "${positional}" must be a .jsonl file under ${CLAUDE_PROJECTS_DIR}/\n`,
        )
        process.exit(1)
      }
      jsonlPaths = [abs]
    } else {
      const found = findJsonlBySessionId(positional)
      if (!found) {
        process.stderr.write(`recall export: session "${positional}" not found under ${CLAUDE_PROJECTS_DIR}\n`)
        process.exit(1)
      }
      jsonlPaths = [found]
    }
  }

  const exportDirs = resolveExportDirs(isHook)
  if (!exportDirs) {
    if (isHook) process.stdout.write(envelopeEmitHookJson("SessionEnd"))
    return
  }
  const { sessionsDir, rejectedDir } = exportDirs
  if (!existsSync(sessionsDir)) mkdirSync(sessionsDir, { recursive: true })

  let written = 0
  let skipped = 0
  let empty = 0
  let rejected = 0
  // 27785: the shared reader bounds every record, so the export stays
  // memory-bounded. Name each elision so it is never silent content loss. This
  // handler is an explicit call-site decision, not a silent default: --all,
  // --hook and --catchup return early (SessionStart output), and the rendered
  // export still carries the placeholder. Both scans — meta and render — pass
  // it, so the rare record both of them reach is named twice (@cto a5c75ab2).
  const reportOversized =
    (jsonlPath: string) =>
    (record: OversizedJsonlRecord): void => {
      if (all || isHook || isCatchup) return
      process.stderr.write(
        `recall export: ${jsonlPath} physical line ${record.physicalLine} is ${record.bytes} bytes, ` +
          `over the ${record.limit}-byte raw-record limit; those bytes are not in the export\n`,
      )
    }
  for (const jsonlPath of jsonlPaths) {
    const report = reportOversized(jsonlPath)
    const meta = readSessionMeta(jsonlPath, report)
    if (!meta) {
      empty++
      continue
    }
    const filename = sessionFilename(meta)
    const outPath = join(sessionsDir, filename)
    const rejectedPath = join(rejectedDir, filename)
    // Skip existing files unless one of:
    //   --force         explicit rewrite
    //   SessionEnd hook (--hook alone, without --catchup) — we want the
    //                   freshest snapshot of the session that just ended
    // --catchup mode always skips existing files; its whole job is to backfill
    // missing exports, not rewrite ones already on disk.
    //
    // A copy in chats-rejected/ counts as existing (19775): without this,
    // every catchup re-rendered + re-quality-gated + re-rejected every
    // quarantined session forever. Rejected sessions are dominated by
    // stuck-loop monsters (hundreds of MB of jsonl each), so this was
    // ~1.3GB of re-rendering on EVERY Claude SessionStart. `--force`
    // still re-attempts a quarantined session deliberately.
    const sessionEndOverwrite = isHook && !isCatchup
    if ((existsSync(outPath) || existsSync(rejectedPath)) && !force && !sessionEndOverwrite) {
      skipped++
      continue
    }
    try {
      const md = hideKeys(renderSessionMarkdown(meta, report))
      // Quality gate: reject decayed / stuck-loop / corrupted exports BEFORE
      // they hit qmd's index. Bad docs go to chats-rejected/ with a sidecar
      // .reason so an operator can audit + restore. Reversible quarantine,
      // not deletion.
      const verdict = analyzeQuality(md)
      if (verdict.rejectReason) {
        if (!existsSync(rejectedDir)) mkdirSync(rejectedDir, { recursive: true })
        writeFileSync(rejectedPath, md, "utf-8")
        writeFileSync(
          `${rejectedPath}.reason`,
          JSON.stringify(
            {
              sessionId: meta.sessionId,
              jsonlPath,
              rejectedAt: new Date().toISOString(),
              reason: verdict.rejectReason,
              signals: verdict.signals,
            },
            null,
            2,
          ),
          "utf-8",
        )
        rejected++
        if (!all && !isHook && !isCatchup) {
          process.stderr.write(`rejected (${verdict.rejectReason}): ${rejectedPath}\n`)
        }
        gcNudge()
        continue
      }
      writeFileSync(outPath, md, "utf-8")
      written++
      if (!all && !isHook && !isCatchup) process.stderr.write(`exported: ${outPath}\n`)
      gcNudge()
    } catch (err) {
      // Don't crash the catchup / hook over one bad session — log and move on.
      process.stderr.write(`recall export: failed to write ${outPath}: ${(err as Error).message}\n`)
      empty++
    }
  }
  if (all) {
    process.stderr.write(
      `recall export: ${written} written, ${skipped} skipped (exists), ${rejected} rejected (quality gate), ${empty} unreadable (of ${jsonlPaths.length} total)\n`,
    )
    if (written > 0) {
      process.stderr.write(`run \`qmd update\` to refresh qmd's sessions collection\n`)
    }
  }
  // Catchup: stay silent unless we actually did work. When we did work, log
  // to stderr so SessionStart-hook output captures it in Claude Code's hook
  // log, and fire a background `qmd update` so the new exports become
  // searchable without user intervention.
  if (isCatchup) {
    if (written > 0) {
      process.stderr.write(`recall catchup: exported ${written} missing session(s); triggering qmd index\n`)
      // Fire-and-forget background reindex. We unref() + detach so catchup
      // returns immediately — the reindex may take seconds to minutes and
      // the user shouldn't wait on it.
      const child = spawn(QMD, ["update"], {
        stdio: "ignore",
        detached: true,
      })
      child.once("error", (error) => {
        process.stderr.write(
          `recall export: qmd update could not start: ${error.message}; run \`bun install\`, then \`qmd doctor\`\n`,
        )
      })
      child.unref()
    }
  }
  if (isHook) {
    // Claude Code's SessionEnd validator doesn't accept hookSpecificOutput
    // for this event. Plain {} is the correct no-op.
    process.stdout.write(envelopeEmitHookJson("SessionEnd"))
  }
}
