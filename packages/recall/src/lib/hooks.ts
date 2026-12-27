/**
 * Hook handlers for SessionStart, SessionEnd and PreCompact.
 * Called by Claude Code hooks, not directly by users.
 *
 * Diagnostic output goes through loggily, never `console.error` or `process.stderr.write`: Claude Code captures a
 * hook's output and can hand it to the model, where transcript-shaped text has made the model go on in the user's
 * role. The hook entry point in `packages/daemon/src/lib/hook-dispatch.ts` calls `setSuppressConsole(true)` and
 * installs a JSONL writer. See that file's docstring for the full mitigation.
 *
 * `console.log` is the only sanctioned stdout writer in this file: the pre-compact note, which the model is meant to
 * read, and `--json` answers of the manual command.
 */

import * as path from "path"
import * as os from "os"
import * as fs from "fs"
import { createLogger, drainOutput } from "loggily"
import { summarizeUnprocessedDays } from "./summarize-daily"
import { withDaemonCall, resolveSocketPath } from "tribe-wire/client"
import { mcpJsonContent } from "tribe-wire/cli/mcp-json-content"
import { readIdentityTokenFromEnvironment } from "tribe-wire/lib/identity-token"
import { TRIBE_NAME_ENV, TRIBE_SESSION_NAME_ENV } from "tribe-wire/lib/session-identity-env"
import { describeDaemonOutcome } from "tribe-wire/service-send"
import { getVaultIndex } from "../history/vault-fts.ts"
import { compactNote, openPromises, type Listed, type SentMessage } from "./compact-note.ts"

/** The call-line vault binding (`tribe hook <event> --vault-db`), for the dispatcher that loads this by path (25149 a3). */
export { bindVaultDb } from "../history/vault-fts.ts"

// Loggily namespaces — kept narrow so a reader can grep `producer` /
// namespace in the JSONL and attribute lines to the right hook event.
const sessionStartLog = createLogger("recall:hook:session-start")
const sessionEndLog = createLogger("recall:hook:session-end")
const rememberLog = createLogger("recall:hook:remember")
const preCompactLog = createLogger("recall:hook:pre-compact")

// ============================================================================
// Session sentinel (written by hook, read by `bun recall` subprocesses)
// ============================================================================

const SENTINEL_DIR = path.join(os.homedir(), ".claude", "bearly-sessions")

export interface SessionSentinel {
  claudePid: number
  sessionId: string
  transcriptPath?: string
  cwd: string
  ts: number
}

export function writeSessionSentinel(sentinel: Omit<SessionSentinel, "ts">): void {
  try {
    fs.mkdirSync(SENTINEL_DIR, { recursive: true })
    const payload: SessionSentinel = { ...sentinel, ts: Date.now() }
    const file = path.join(SENTINEL_DIR, `pid-${sentinel.claudePid}.json`)
    fs.writeFileSync(file, JSON.stringify(payload))

    // Opportunistic cleanup: drop sentinels older than 24h
    try {
      const entries = fs.readdirSync(SENTINEL_DIR)
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      for (const name of entries) {
        if (!name.startsWith("pid-") || !name.endsWith(".json")) continue
        const p = path.join(SENTINEL_DIR, name)
        const stat = fs.statSync(p)
        if (stat.mtimeMs < cutoff) fs.unlinkSync(p)
      }
    } catch {
      /* best effort */
    }
  } catch {
    // Sentinel writing is best-effort — must never block the hook.
  }
}

// ============================================================================
// SessionStart hook — writes the sentinel ONCE per session
// ============================================================================

/**
 * Claude Code fires SessionStart once when a session begins, with stdin JSON
 * including session_id, transcript_path, and cwd. We use it to write the
 * sentinel file that `bun recall` will read later, without needing to
 * piggyback on every UserPromptSubmit hook call.
 *
 * Install in .claude/settings.json:
 *   {
 *     "hooks": {
 *       "SessionStart": [{
 *         "matcher": "",
 *         "hooks": [{"type": "command", "command": "tribe hook session-start"}]
 *       }]
 *     }
 *   }
 */
export async function cmdSessionStart(): Promise<void> {
  const startTime = Date.now()
  try {
    const stdin = await readStdin()
    let input: { session_id?: string; transcript_path?: string; cwd?: string }
    try {
      input = JSON.parse(stdin) as typeof input
    } catch (e) {
      sessionStartLog.warn?.("invalid JSON", { error: String(e) })
      // oxlint-disable-next-line typescript/return-await -- drain failure must bypass this catch
      return drainOutput().then(() => process.exit(0)) // don't block session startup
    }

    if (!input.session_id || !input.cwd) {
      sessionStartLog.warn?.("missing session_id or cwd — skipping", {
        has_session_id: Boolean(input.session_id),
        has_cwd: Boolean(input.cwd),
      })
      // oxlint-disable-next-line typescript/return-await -- drain failure must bypass this catch
      return drainOutput().then(() => process.exit(0))
    }

    const claudePid = process.ppid
    const sessionId = input.session_id
    const transcriptPath = input.transcript_path
    const cwd = input.cwd

    // Write the sentinel for `bun recall` subprocesses (session-context.ts reads it).
    writeSessionSentinel({ claudePid, sessionId, transcriptPath, cwd })

    // No index refresh here (@ag/tribe/25071 row 4): indexing runs outside the hooks, never from a seat's session
    // lifecycle. A hook-spawned indexer was a second writer into the live index from every seat.

    sessionStartLog.info?.("ok", {
      claude_pid: claudePid,
      session: sessionId.slice(0, 8),
      sentinel: "ok",
      elapsed_ms: Date.now() - startTime,
    })
  } catch (e) {
    sessionStartLog.error?.(e instanceof Error ? e : new Error(String(e)), "session-start handler error")
    // Never fail — session startup must not be blocked
  }
}

// ============================================================================
// SessionEnd hook — drains stdin and logs; it never writes the index
// ============================================================================

/**
 * Claude Code fires SessionEnd when a session ends. The session's new JSONL
 * content reaches the index through indexing that runs outside the hooks,
 * never through this hook (@ag/tribe/25071 row 4).
 *
 * Install in .claude/settings.json:
 *   {
 *     "hooks": {
 *       "SessionEnd": [{
 *         "matcher": "",
 *         "hooks": [{"type": "command", "command": "tribe hook session-end"}]
 *       }]
 *     }
 *   }
 */
export async function cmdSessionEnd(): Promise<void> {
  const startTime = Date.now()
  try {
    // Drain stdin so Claude Code doesn't hang on the pipe, but we don't need it.
    try {
      await readStdin()
    } catch {
      /* best effort */
    }
    sessionEndLog.info?.("ok", {
      elapsed_ms: Date.now() - startTime,
    })
  } catch (e) {
    sessionEndLog.error?.(e instanceof Error ? e : new Error(String(e)), "session-end handler error")
  }
}

// ============================================================================
// Stdin reader
// ============================================================================

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

// ============================================================================
// Hook command — PreCompact
// ============================================================================

/** The agent's own open issues in the bound vault: in work first, then last changed first. */
async function ownOpenIssues(agent: string): Promise<string[]> {
  const idx = await getVaultIndex()
  if (idx === null) throw new Error("this hook line has no --vault-db")
  const open = ["wip", "todo", "blocked", "draft"].map((value) => ({ field: "status", op: "=" as const, value }))
  const mine = { and: [{ field: "owner", op: "=" as const, value: agent }, { or: open }] }
  return idx
    .rows(idx.read(mine, { limit: 10_000 }).ids)
    .filter((row) => !row.id.includes("#"))
    .map(({ id, title, fields: { status, updated } }) => ({
      line: `${/(\d+)-[^/]*$/u.exec(id)?.[1] ?? id} ${title.replace(/(?:\s+#[\w-]+)+$/u, "")}`,
      order: `${status?.[0] === "wip" ? 1 : 0} ${updated?.[0] ?? ""}`,
    }))
    .toSorted((x, y) => y.order.localeCompare(x.order))
    .map((issue) => issue.line)
}

/** What the agent promised and hasn't answered since, from its own last 500 messages. */
async function ownPromises(agent: string): Promise<string[]> {
  const idToken = readIdentityTokenFromEnvironment(process.env)
  if (idToken === null) throw new Error("this process has no launch identity")
  const outcome = await withDaemonCall(
    { socketPath: resolveSocketPath(), deadlineMs: 3_000, reading: "tribe.fetch" },
    (client) => client.call("cli_session_fetch_read_v1", { from: agent, limit: 500, idToken }),
  )
  if (outcome.kind !== "ok") throw new Error(describeDaemonOutcome(outcome))
  const answer = mcpJsonContent(outcome.value) as { events?: readonly SentMessage[]; error?: string } | null
  if (answer?.events === undefined) throw new Error(answer?.error ?? "the daemon's answer has no messages")
  return openPromises(answer.events, Date.now())
}

/** A list that can't be read is named in the note; it never costs the rest of it. */
async function listed(rows: Promise<string[]>): Promise<Listed> {
  try {
    return { rows: await rows }
  } catch (err) {
    return { unread: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * PreCompact hook (`tribe hook pre-compact`): prints what the summary must carry over the cut. stdout is the context
 * channel. A session without a seat name gets the general part alone. Exit is always 0: a cut is never blocked.
 */
export async function cmdPreCompact(): Promise<void> {
  const startTime = Date.now()
  const name = process.env[TRIBE_SESSION_NAME_ENV]?.trim() || process.env[TRIBE_NAME_ENV]?.trim() || null
  const agent =
    name === null
      ? null
      : { name, promises: await listed(ownPromises(name)), issues: await listed(ownOpenIssues(name)) }
  const note = compactNote(agent)
  console.log(note)
  preCompactLog.info?.("pre-compact note printed", {
    agent: name,
    chars: note.length,
    elapsed_ms: Date.now() - startTime,
  })
  // oxlint-disable-next-line typescript/return-await -- a failing drain must stay visible
  return drainOutput().then(() => process.exit(0))
}

// ============================================================================
// Remember command — manual daily summarization (NOT hook-dispatched)
// ============================================================================

/**
 * Daily summarization for any unprocessed past days (delegates to
 * `summarizeUnprocessedDays`). Despite the hook-shaped name and the
 * stdin-JSON protocol below, this is NOT dispatched by any Claude Code hook
 * today: `packages/daemon/src/lib/hook-dispatch.ts`'s `dispatchHook()`
 * routes `session-end` to `cmdSessionEnd` only (cheap, detached index
 * refresh) — it never references this function, and its `HookEngine` type
 * doesn't even name it.
 *
 * That's deliberate, not an oversight. `summarizeUnprocessedDays` can
 * perform a real synchronous LLM call, a `git log` spawn, and retro-bead
 * creation whenever a day is unprocessed, with no per-day lock — firing it
 * unconditionally on every SessionEnd would risk blocking the hook and
 * racing duplicate summarize/retro-bead work when multiple sessions end near
 * the same day boundary. Manual-only is the fix: reach this via `recall
 * remember` (hidden CLI subcommand — mirrors the SessionEnd stdin-JSON shape
 * for scripted/manual invocation) or the public `recall summarize` verb;
 * both call the same underlying engine. Full rationale + event flow:
 * /hh/docs/reference/tribe/recall.md § "Automatic injection — hook-driven,
 * not tool-driven".
 * Dispatch-table pin: `packages/daemon/src/lib/hook-dispatch.test.ts`.
 */
export async function cmdRemember(opts: { json?: boolean }): Promise<void> {
  const startTime = Date.now()
  try {
    // Read stdin (required by hook protocol, but we only need session_id for logging)
    const stdin = await readStdin()
    let sessionId = "unknown"
    try {
      const input = JSON.parse(stdin) as { session_id?: string }
      sessionId = input.session_id?.slice(0, 8) ?? "unknown"
    } catch {
      // Best-effort parse
    }

    // Summarize any unprocessed past days (not today — still in progress)
    const results = await summarizeUnprocessedDays({ limit: 3, verbose: false })
    const elapsed = Date.now() - startTime

    const summarized = results.filter((r) => !r.skipped)
    const skipped = results.filter((r) => r.skipped)
    if (results.length === 0) {
      // An empty result set is the ONE signal that no day was eligible.
      rememberLog.info?.("no unprocessed days", { elapsed_ms: elapsed, session: sessionId })
    } else {
      if (summarized.length > 0) {
        rememberLog.info?.("summarized", {
          days_count: summarized.length,
          days: summarized.map((r) => r.date),
          elapsed_ms: elapsed,
          session: sessionId,
        })
      }
      if (skipped.length > 0) {
        // Name the eligible days and their existing reasons: a skip is work the
        // day selector chose, never "no unprocessed days" (27702 §5).
        const detail = skipped.map((r) => `${r.date} (${r.reason ?? "skipped"})`).join(", ")
        rememberLog.info?.(`skipped ${skipped.length} eligible day(s): ${detail}`, {
          elapsed_ms: elapsed,
          session: sessionId,
        })
      }
    }

    if (opts.json) {
      // --json CLI mode: print structured output on stdout for the user.
      // Not invoked from the hook protocol path; safe to use console.log.
      console.log(JSON.stringify(results, null, 2))
    }
  } catch (e) {
    const elapsed = Date.now() - startTime
    rememberLog.error?.(e instanceof Error ? e : new Error(String(e)), "FATAL: unhandled error", {
      elapsed_ms: elapsed,
    })
    process.exit(1)
  }
}
