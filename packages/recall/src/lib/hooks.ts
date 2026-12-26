/**
 * Hook handlers for UserPromptSubmit and SessionEnd.
 * Called by Claude Code hooks, not directly by users.
 *
 * Diagnostic output goes through loggily — never `console.error` /
 * `process.stderr.write`. Hook stdout/stderr is captured by Claude Code
 * and surfaced to the model as `<system-reminder>UserPromptSubmit hook
 * success: <captured></system-reminder>`, and transcript-shaped captured
 * text triggers an autocatalytic role-prefix hallucination
 * (`Human: <system-reminder>…`). The hook entry point in
 * `tools/lib/tribe/hook-dispatch.ts` calls `setSuppressConsole(true)` and
 * installs a JSONL writer for `injection:*`, plus a generic writer for
 * `recall:*` here. See that file's docstring for the full mitigation.
 *
 * `console.log` is the *only* sanctioned stdout writer in this file —
 * it's the hook's JSON response channel, read by Claude Code via
 * `hookSpecificOutput`.
 *
 * The one exception to the stderr ban is `reportHookFailure`, called only
 * on a nonzero exit. Nothing is captured into the next turn when the hook
 * fails; Claude Code shows that stderr to the operator instead, and an
 * empty one reads as `Failed with non-blocking status code: No stderr
 * output`. See its docstring.
 */

import * as path from "path"
import * as os from "os"
import * as fs from "fs"
import { createLogger, drainOutput } from "loggily"
import { hookRecall, type HookResult } from "../history/recall"
import { summarizeUnprocessedDays } from "./summarize-daily"
import { roundSteps, timeStepAsync } from "./inject-core"
import { hideKeys } from "./keys.ts"
import { createDeadlineRecall } from "./recall-deadline.ts"
// Route every UserPromptSubmit emission through the envelope so the unified
// activity log catches it (km-tribe.activity-log phase 2).
import { emitHookJson as envelopeEmitHookJson } from "../../../injection-envelope/src/emit.ts"
import { flushInjectionFileWriters } from "../../../injection-envelope/src/debug.ts"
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
const hookLog = createLogger("recall:hook:prompt")
const rememberLog = createLogger("recall:hook:remember")
const preCompactLog = createLogger("recall:hook:pre-compact")

/**
 * The one sanctioned stderr writer in this file, for FAILING exits only.
 *
 * The muzzle described in the module docstring silences loggily's console
 * sink for the whole hook process, so a `hookLog.error` before a nonzero
 * exit reaches nobody: Claude Code reports the hook as
 * `UserPromptSubmit hook error — Failed with non-blocking status code: No
 * stderr output` and the reason is lost. NO SILENT ERRORS — name the hook
 * and the reason on the way out.
 *
 * Only the nonzero paths call this. On exit 0 the harness folds captured
 * hook output into the next turn as
 * `<system-reminder>UserPromptSubmit hook success: …</system-reminder>`,
 * which is the hallucination the muzzle exists to prevent; successful
 * skips stay on the loggily rail with the other skip reasons.
 *
 * `writeSync` rather than `process.stderr.write`: the caller exits as soon
 * as `drainOutput()` settles, and a queued async write can be discarded.
 */
function reportHookFailure(event: string, reason: unknown): void {
  const text = reason instanceof Error ? reason.message : String(reason)
  try {
    fs.writeSync(2, `tribe hook ${event}: ${text}\n`)
  } catch {
    // stderr is gone (closed pipe) — the exit status still carries the failure.
  }
}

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
// Hook command — UserPromptSubmit
// ============================================================================

/**
 * A step skipped rather than waited on is said out loud, never silent (@ag/tribe/25071): today the project-source
 * refresh, when the index writer or SQLite's write lock is held. Recall ran on the library path.
 */
/** The anchor and the two searches that share the prompt hook's wall budget. */
const WALL_CUT_STEPS = ["anchor", "recall_vault", "recall"] as const

// Leave time to format and report the result. In the #39760 cohort the largest gap between reported
// elapsed time and the timed steps was 40 ms.
const PROMPT_HOOK_OUTPUT_RESERVE_MS = 50

/**
 * What the hook's own row says about one decision (29480): why nothing was injected, what was searched in how long,
 * and which recall call the wall cut. This timed recall:hook:prompt row is the authoritative one; the envelope's
 * injection:skip event is its debug stream, untimed.
 */
export function hookDecisionFields(result: HookResult): Record<string, unknown> {
  const skippedSteps = result.skippedSteps ?? {}
  const wallCut = WALL_CUT_STEPS.filter((step) => skippedSteps[step] !== undefined)
  return {
    ...(result.emptyReason === undefined ? {} : { empty_reason: result.emptyReason }),
    ...(result.searched === undefined ? {} : { searched: result.searched }),
    ...(wallCut.length === 0 ? {} : { wall_cut: wallCut }),
    ...(Object.keys(skippedSteps).length === 0 ? {} : { skipped_steps: skippedSteps }),
  }
}

function warnSkippedSteps(
  skippedSteps: Record<string, string> | undefined,
  path: "library",
  startTime: number,
  steps: Record<string, number>,
): void {
  if (!skippedSteps || Object.keys(skippedSteps).length === 0) return
  hookLog.warn?.("step skipped rather than waited on", {
    path,
    skipped_steps: skippedSteps,
    elapsed_ms: Date.now() - startTime,
    steps: roundSteps(steps),
  })
}

export async function cmdHook(): Promise<void> {
  // Return drain promises so failures bypass the hook catch and remain nonzero.
  const startedAt = performance.now()
  const startTime = Date.now()
  // Each step's wall time, carried on every row below, so a slow run names its slow step (@ag/tribe/25071 row 1).
  const steps: Record<string, number> = {}
  let sessionId: string | undefined
  try {
    const stdin = await timeStepAsync(steps, "stdin", () => readStdin())
    let input: {
      prompt?: string
      session_id?: string
      transcript_path?: string
      cwd?: string
      hook_event_name?: string
    }
    try {
      input = JSON.parse(stdin) as {
        prompt?: string
        session_id?: string
        transcript_path?: string
        cwd?: string
        hook_event_name?: string
      }
    } catch (e) {
      hookLog.error?.(e instanceof Error ? e : new Error(String(e)), "FATAL: invalid JSON on stdin", {
        elapsed_ms: Date.now() - startTime,
        steps: roundSteps(steps),
        stdin_preview: hideKeys(stdin).slice(0, 200),
      })
      reportHookFailure("prompt", `invalid JSON on stdin: ${e instanceof Error ? e.message : String(e)}`)
      // oxlint-disable-next-line typescript/return-await -- drain failure must bypass this catch
      return drainOutput().then(() => process.exit(1))
    }

    sessionId = input.session_id

    // Log start immediately so that if Claude Code kills this hook at 30s timeout,
    // the run appears in the log as started and never finished (25304).
    hookLog.info?.("start", {
      session: sessionId,
      start_time: startTime,
    })
    flushInjectionFileWriters()

    // Write a sentinel file keyed by the parent Claude Code PID so that
    // subsequent `bun recall` invocations (from the same session) can look
    // up the current session_id reliably — without depending on env vars
    // Claude Code doesn't set, or mtime heuristics that break under
    // parallel sessions. Hook runs as a direct child of claude, so
    // process.ppid = claude PID.
    if (input.session_id && input.cwd) {
      writeSessionSentinel({
        claudePid: process.ppid,
        sessionId: input.session_id,
        transcriptPath: input.transcript_path,
        cwd: input.cwd,
      })
    }

    const prompt = input.prompt && hideKeys(input.prompt)
    if (!prompt) {
      // A hook must not block a user's prompt over its own input shape, so the exit stays 0 — but it is never a
      // silent exit 0 of nothing: the event the payload named is written to the daemon's log (@cto, 22967).
      hookLog.warn?.("cmdHook: no prompt in stdin — naming the event rather than exiting 0 silently", {
        event: input.hook_event_name ?? "unknown",
        session: sessionId,
        elapsed_ms: Date.now() - startTime,
        steps: roundSteps(steps),
      })
      // oxlint-disable-next-line typescript/return-await -- drain failure must bypass this catch
      return drainOutput().then(() => {
        // The diagnostic precedes drain and cannot close a started run (25304).
        hookLog.info?.("no prompt in stdin", {
          event: input.hook_event_name ?? "unknown",
          session: sessionId,
          elapsed_ms: Date.now() - startTime,
          steps: roundSteps(steps),
        })
        flushInjectionFileWriters()
        process.exit(0)
      })
    }

    // 25298: No daemon serves prompt hooks — a persistent wire loop must not
    // run synchronous bun:sqlite FTS, which would block the entire fleet's
    // message bus. Recall runs directly via the in-process Worker under
    // createDeadlineRecall below.

    // A hard wall clock on recall, run in a Worker this process leaves behind when it exits (@ag/tribe/25071 stopgap).
    const deadlineRecall = createDeadlineRecall({ startedAt, outputReserveMs: PROMPT_HOOK_OUTPUT_RESERVE_MS })
    let result: Awaited<ReturnType<typeof hookRecall>>
    try {
      result = await hookRecall(prompt, { steps, recall: deadlineRecall })
    } finally {
      deadlineRecall.close()
    }
    const elapsed = Date.now() - startTime
    warnSkippedSteps(result.skippedSteps, "library", startTime, steps)
    if (result.skipped) {
      hookLog.info?.("library skipped", {
        session: sessionId,
        reason: result.reason,
        ...hookDecisionFields(result),
        elapsed_ms: elapsed,
        steps: roundSteps(steps),
        prompt_preview: prompt.slice(0, 60),
      })
      // oxlint-disable-next-line typescript/return-await -- drain failure must bypass this catch
      return drainOutput().then(() => process.exit(0))
    }
    const additionalContext = result.hookOutput?.hookSpecificOutput.additionalContext ?? ""
    hookLog.info?.("library ok", {
      session: sessionId,
      context_len: additionalContext.length,
      ...hookDecisionFields(result),
      ...(result.vaultQuery === undefined ? {} : { vault_query: result.vaultQuery }),
      elapsed_ms: elapsed,
      steps: roundSteps(steps),
      prompt_preview: prompt.slice(0, 60),
    })
    // The hook's JSON response: console.log is the sanctioned channel.
    console.log(envelopeEmitHookJson("UserPromptSubmit", additionalContext, prompt))
    // Exit, never wait for the loop to drain: a recall Worker left behind at its deadline can sit in one native SQLite
    // call and would hold this process open past Claude Code's kill (@ag/tribe/25071 stopgap).
    // oxlint-disable-next-line typescript/return-await -- drain failure must bypass this catch
    return drainOutput().then(() => process.exit(0))
  } catch (e) {
    const elapsed = Date.now() - startTime
    hookLog.error?.(e instanceof Error ? e : new Error(String(e)), "FATAL: unhandled error", {
      session: sessionId,
      elapsed_ms: elapsed,
      steps: roundSteps(steps),
    })
    reportHookFailure("prompt", e)
    // oxlint-disable-next-line typescript/return-await -- drain failure must bypass this catch
    return drainOutput().then(() => process.exit(1))
  }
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
