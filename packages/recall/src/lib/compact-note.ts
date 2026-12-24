/** The longest note. A longer one buries what is the agent's own (#45128). */
export const COMPACT_NOTE_MAX = 3_000

/** One message of the agent, as the journal returns it; only these fields count here. */
export interface SentMessage {
  readonly id: string
  readonly to?: string | null
  readonly ts: string
  readonly ref?: string | null
  readonly reply?: string | null
  readonly summary?: string | null
  readonly content?: string | null
}

/** The rows of one list, or why they couldn't be read: the note says so, a list is never silently missing. */
export type Listed = { readonly rows: readonly string[] } | { readonly unread: string }

const CARRY = `Carry these over word for word. Everything else can be read again.
- What was asked of you and isn't answered yet, and who asked.
- Each promise: what, to whom, by when.
- Each "never" and each limit on what you may do, and who set it.
- What proves something: commits, PASS and GO messages, file paths, numbers you measured.
- What you tried that failed, and why.
Leave out what a command prints again (commits, file lists, finished work) and the way you got here.`

const TAKING = /^\s*TAKING\b[:\s]*(?:[0-9a-f][0-9a-f-]{5,35}\s*·\s*)?(?:owner\s+\S+\s*·\s*)?/u

/** The longest row of each list: enough to know what is meant, short enough that all of them fit. */
const PROMISE_ROW = 100
const ISSUE_ROW = 76

const clip = (text: string, max: number): string => {
  const line = text.replace(/\s+/gu, " ").trim()
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`
}

const DUE = /\b(?:ETA|by)\s+(?:[A-Z][a-z]{2}\s+)?(?:([A-Z][a-z]{2}\s+\d{1,2})(?:,?\s+\d{4})?,?\s+)?(\d{1,2}:\d{2})/u
const HALF_A_YEAR = 182 * 24 * 60 * 60 * 1000

/** When a promise is due by its own words: the day it was sent, unless it names one; NaN when it names no time. */
function dueOf(said: string, sent: Date): number {
  const [, day, time] = DUE.exec(said) ?? []
  if (time === undefined) return Number.NaN
  const inYear = (year: number): number => Date.parse(`${day ? `${day} ${year}` : sent.toDateString()} ${time}`)
  const due = inYear(sent.getFullYear())
  return due < sent.getTime() - HALF_A_YEAR ? inYear(sent.getFullYear() + 1) : due
}

/**
 * Each TAKING that no later message of the agent answers; a second TAKING replaces the first. What is due next comes
 * first; what is past comes last, newest first, because most of that was delivered without naming its request.
 */
export function openPromises(sent: readonly SentMessage[], now: number): string[] {
  const open = new Map<string, { readonly due: number; readonly line: string }>()
  for (const message of sent.toSorted((a, b) => a.ts.localeCompare(b.ts))) {
    const about = [message.reply, message.ref].filter((id) => typeof id === "string")
    for (const id of about) open.delete(id)
    const said = [message.content, message.summary].find((text) => TAKING.test(text ?? ""))
    if (!said) continue
    const due = dueOf(said, new Date(message.ts)),
      past = due < now ? "past: " : ""
    open.set(about[0] ?? message.id, {
      due,
      line: clip(`${past}to ${message.to}, ${said.replace(TAKING, "").replace(/·\s*todo:?\s*/u, "· ")}`, PROMISE_ROW),
    })
  }
  const rank = ({ due }: { readonly due: number }): number =>
    due < now ? now - due + 1e15 : Number.isNaN(due) ? 1e14 : due - now
  return [...open.values()].toSorted((a, b) => rank(a) - rank(b)).map((promise) => promise.line)
}

function list(head: string, listed: Listed, room: number, width: number, all: string): string {
  if ("unread" in listed) return `${head}: not read, ${clip(listed.unread, 200)}`
  const rows: string[] = []
  let used = head.length
  for (const row of listed.rows.map((text) => clip(text, width))) {
    used += row.length + 3
    if (used > room) break
    rows.push(`- ${row}`)
  }
  const left = listed.rows.length - rows.length
  if (left > 0) rows.push(`- and ${left} more: ${all}`)
  return [`${head}:`, ...(rows.length === 0 ? ["- none"] : rows)].join("\n")
}

/** What a summary must carry over the cut, then what the agent still owes: at most {@link COMPACT_NOTE_MAX} characters. */
export function compactNote(
  agent: { readonly name: string; readonly promises: Listed; readonly issues: Listed } | null,
): string {
  if (agent === null) return CARRY
  return [
    CARRY,
    list(
      "Promises that none of your later messages answers (drop what you delivered)",
      agent.promises,
      1_600,
      PROMISE_ROW,
      `tribe fetch --from ${agent.name}`,
    ),
    list(
      "Your open issues, in work first",
      agent.issues,
      750,
      ISSUE_ROW,
      `km bd query 'owner:${agent.name}' 'status:open'`,
    ),
  ].join("\n\n")
}
