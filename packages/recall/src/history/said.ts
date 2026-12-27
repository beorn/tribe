import type { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { assertFtsDeleteMaintenance } from "./db-schema.ts"
import type { SessionRecord } from "./types.ts"

/** This many days after its last word a conversation stays whole in the index; from then on only what was said in it. */
export const WHOLE_FOR_DAYS = 42
export const WHOLE_FOR_MS = WHOLE_FOR_DAYS * 24 * 60 * 60 * 1000

/** `sessions.status` of a conversation of which the index holds only what was said. */
export const SAID_ONLY = "said-only"

/** For a hit's session `s`: where the whole of a conversation lies of which the index holds only what was said. */
export const WHOLE_AT_SQL = `CASE WHEN s.status = '${SAID_ONLY}' THEN s.jsonl_path END AS whole_at`

/**
 * Texts that programs write in a person's place, each known by its program's own opening words. It is a list and no
 * measure of likeness: what a person wrote twice was said twice. `lastOf` keeps the last text of each key it returns.
 */
const PROGRAM_TEXTS: readonly { opening: RegExp; lastOf?: (text: string) => string }[] = [
  // Claude Code sums up all that was said so far, whenever a conversation got too long.
  {
    opening:
      /^\s*(?:<artifact-content-authored-by-others\/>[^<]{0,900}?)?This session is being continued from a previous conversation/,
    lastOf: () => "summary",
  },
  // Codex repeats an agent's goal in every turn.
  {
    opening: /^\s*<codex_internal_context source="goal">/,
    lastOf: (text) => /<(untrusted_objective|objective)>[\s\S]*?<\/\1>/.exec(text)?.[0] ?? "goal",
  },
  // Claude Code loads a skill's text, loads it again or says that it did.
  { opening: /^\s*Base directory for this skill: / },
  { opening: /^\s*(?:\((?:Reload|Re-invocation) of \/|Skill \/[\w:-]+ was loaded earlier)/ },
  { opening: /^\s*# (?:\/loop — schedule a recurring|Workflow authoring reference)/ },
  // Codex hands over the project's instructions, and another agent's conversation to the one that checks it.
  { opening: /^\s*# AGENTS\.md instructions for / },
  { opening: /^\s*The following is the Codex agent history/ },
  // Claude Code repeats a goal in brackets whenever it isn't reached yet. Without brackets it hands on a hook's own words.
  {
    opening: /^\s*Stop hook feedback:\n\s*\[[\s\S]*?\]: /,
    lastOf: (text) => text.slice(0, text.indexOf("]: ")).trim(),
  },
  { opening: /^\s*Stop hook feedback:\n/ },
  { opening: /^\s*\[SYSTEM NOTIFICATION - NOT USER INPUT\]/ },
  { opening: /^\s*\[Image: original \d+x\d+, displayed at / },
  // Tribe and Hab wake an agent with one line. Someone typed whatever else stands behind it.
  {
    opening:
      /^\s*read your (?:tribe inbox|Hab mailbox) now: [\w:-]+(?:\s+\w+=\S+)*\s*(?:\((?:Coalesced actionable wake: |read it with )[^)]*\)\s*)?$/,
  },
]

const PROGRAM_TAGS: ReadonlySet<string> = new Set([
  "environment_context",
  "local-command-caveat",
  "local-command-stdout",
  "skill",
  "subagent_notification",
  "system-reminder",
  "task-notification",
  "turn_aborted",
])

function holdsOnlyProgramTags(text: string): boolean {
  let rest = text.trim()
  while (rest !== "") {
    const tag = /^<([a-z_-]+)[^>]*>/.exec(rest)?.[1]
    if (tag === undefined || !PROGRAM_TAGS.has(tag)) return false
    const end = rest.indexOf(`</${tag}>`)
    if (end === -1) return false
    rest = rest.slice(end + tag.length + 3).trimStart()
  }
  return true
}

/** Undefined for what was said. For a program's text: the key under which only the last one stays, if any does. */
function programText(text: string): { lastOf?: string } | undefined {
  const known = PROGRAM_TEXTS.find(({ opening }) => opening.test(text))
  if (known !== undefined) return known.lastOf === undefined ? {} : { lastOf: known.lastOf(text) }
  return holdsOnlyProgramTags(text) ? {} : undefined
}

function sizeIfReadable(file: string): number | undefined {
  try {
    fs.accessSync(file, fs.constants.R_OK)
    return fs.statSync(file).size
  } catch {
    // silent-fallback-allow: the conversation then stays whole, and the run names it with this as its reason.
    return undefined
  }
}

function onlyInTheIndex(session: SessionRecord, wholeCopies: readonly string[]): string | undefined {
  const { status, jsonl_path: file, size_bytes: sizeAsRead, tail_fingerprint: tail } = session
  if (status != null && status !== "complete" && status !== "incomplete-tail") return session.failure_reason ?? status
  const size = sizeIfReadable(file)
  if (size === undefined) return "its file is gone or can't be read"
  if (size < (sizeAsRead ?? 0)) return "its file got shorter"
  const everShortened = tail?.startsWith("compacted:") === true
  if (everShortened && (wholeCopies.length === 0 || wholeCopies.some((copy) => sizeIfReadable(copy) === undefined))) {
    return "its file was shortened, and a whole copy is missing"
  }
  return undefined
}

/**
 * Leaves only what was said of a conversation whose last word is older than `WHOLE_FOR_DAYS`, all or nothing. While no
 * file is known to hold the rest, it stays whole and `whole` says why. Undefined for a younger one and a second time.
 * `wholeCopies` are the files laid aside when its transcript was shortened.
 */
export function keepOnlyWhatWasSaid(
  db: Database,
  id: string,
  wholeCopies: readonly string[] = [],
): { rows: number } | { whole: string } | undefined {
  const session = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRecord | null
  if (session === null || session.status === SAID_ONLY || session.updated_at >= Date.now() - WHOLE_FOR_MS) {
    return undefined
  }
  const whole = onlyInTheIndex(session, wholeCopies)
  if (whole !== undefined) return { whole }

  assertFtsDeleteMaintenance(db)
  const count = db.prepare("SELECT COUNT(*) AS rows FROM messages WHERE session_id = ?")
  return db.transaction(() => {
    const { rows: before } = count.get(id) as { rows: number }
    db.prepare(
      "DELETE FROM messages WHERE session_id = ? AND (tool_name IS NOT NULL OR type NOT IN ('user', 'assistant'))",
    ).run(id)

    const last = new Map<string, { row: number; timestamp: number }>()
    const goes: number[] = []
    const inAPersonsPlace = db
      .prepare("SELECT id AS row, content, timestamp FROM messages WHERE session_id = ? AND type = 'user'")
      .iterate(id) as Iterable<{ row: number; content: string | null; timestamp: number }>
    for (const { row, content, timestamp } of inAPersonsPlace) {
      const known = programText(content ?? "")
      if (known === undefined) continue
      const earlier = known.lastOf === undefined ? undefined : last.get(known.lastOf)
      if (known.lastOf === undefined || (earlier !== undefined && earlier.timestamp > timestamp)) {
        goes.push(row)
        continue
      }
      if (earlier !== undefined) goes.push(earlier.row)
      last.set(known.lastOf, { row, timestamp })
    }
    const deleteRow = db.prepare("DELETE FROM messages WHERE id = ?")
    for (const row of goes) deleteRow.run(row)

    db.prepare("DELETE FROM writes WHERE session_id = ?").run(id)
    db.prepare("UPDATE sessions SET status = ? WHERE id = ?").run(SAID_ONLY, id)
    return { rows: before - (count.get(id) as { rows: number }).rows }
  })()
}

export interface OldSessions {
  /** Conversations of which this run left only what was said, and the rows that went. */
  thinned: number
  rows: number
  /** Old ones that stay whole, because the index may hold what no file does. */
  whole: { id: string; reason: string }[]
}

/** `keepOnlyWhatWasSaid` for every conversation that got old since the last run. `wholeCopies` goes by conversation. */
export function thinOldSessions(db: Database, wholeCopies: ReadonlyMap<string, readonly string[]>): OldSessions {
  const old = db
    .prepare("SELECT id FROM sessions WHERE updated_at < ? AND status IS NOT ?")
    .all(Date.now() - WHOLE_FOR_MS, SAID_ONLY) as { id: string }[]
  const result: OldSessions = { thinned: 0, rows: 0, whole: [] }
  for (const { id } of old) {
    const done = keepOnlyWhatWasSaid(db, id, wholeCopies.get(id))
    if (done === undefined) continue
    if ("whole" in done) {
      result.whole.push({ id, reason: done.whole })
    } else {
      result.thinned++
      result.rows += done.rows
    }
  }
  return result
}
