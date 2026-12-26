import { hideKeys } from "./keys.ts"

/** The longest note. A longer one buries what is the agent's own (#45128). */
const COMPACT_NOTE_MAX = 3_000

/** One message of the agent, as the journal returns it; only these fields count here. */
export interface SentMessage {
  readonly id: string
  readonly type?: string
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

const TAKING = /^\s*TAKING\b[:\s]*(?:[\w-]{6,40}\s*·\s*)?(?:owner\s+\S+\s*·\s*)?/u

/** The longest row of each list: enough to know what is meant, short enough that all of them fit. */
const PROMISE_ROW = 100
const ISSUE_ROW = 76

const clip = (text: string, max: number): string => {
  const line = hideKeys(text).replace(/\s+/gu, " ").trim()
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`
}

const timeAfter = (word: string): RegExp =>
  new RegExp(
    String.raw`\b(?:${word})\b([^·\n.;]{0,30}?)\b(\d{1,2}:\d{2})((?:\s*P[SD]T)?(?:,?\s+(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat|[A-Z][a-z]{2}\s+\d{1,2})\b)*)`,
    "u",
  )
const DUE = timeAfter("ETA|by")
const NEW_ETA = timeAfter("ETA")
const HOUR = 60 * 60 * 1000

/** When a promise is due by its own words, NaN when it names no time. Without a date it is the next such time. */
function dueOf(said: string, sent: Date): number {
  const [, before = "", time, after = ""] = DUE.exec(said) ?? []
  if (time === undefined) return Number.NaN
  const words = `${before} ${after}`
  const date = /\b[A-Z][a-z]{2}\s+\d{1,2}\b/u.exec(words)?.[0]
  if (date !== undefined) {
    const inYear = (year: number): number => Date.parse(`${date} ${year} ${time}`)
    const due = inYear(sent.getFullYear())
    return due < sent.getTime() - 182 * 24 * HOUR ? inYear(sent.getFullYear() + 1) : due
  }
  const weekday = /\b(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\b/u.exec(words)?.[0] ?? ""
  for (let days = 0; days < 8; days += 1) {
    const on = new Date(sent.getTime() + days * 24 * HOUR).toDateString()
    const due = Date.parse(`${on} ${time}`)
    if (on.startsWith(weekday) && due > sent.getTime() - HOUR) return due
  }
  return Number.NaN
}

/**
 * Each TAKING that no later message of the agent answers. A second one replaces the first. A status only tells how it
 * goes; one with a new ETA moves the time and keeps the words. What is due next comes first; what is past comes last,
 * newest first, because most of that was delivered without naming its request.
 */
export function openPromises(sent: readonly SentMessage[], now: number): string[] {
  const open = new Map<string, { readonly to: string | null | undefined; readonly said: string; readonly at: string }>()
  for (const message of sent.toSorted((a, b) => a.ts.localeCompare(b.ts))) {
    const about = [message.reply, message.ref].filter((id) => typeof id === "string")
    const texts = [message.content, message.summary].filter((text) => typeof text === "string")
    const taking = texts.find((text) => TAKING.test(text))
    if (message.type === "status" && !taking) {
      const [eta] = texts.flatMap((text) => NEW_ETA.exec(text)?.[0] ?? [])
      if (eta === undefined) continue
      for (const id of about) {
        const held = open.get(id)
        if (!held) continue
        const said = DUE.test(held.said) ? held.said.replace(DUE, () => eta) : `${eta} · ${held.said}`
        open.set(id, { ...held, said, at: message.ts })
      }
      continue
    }
    for (const id of about) open.delete(id)
    if (!taking) continue
    const said = taking.replace(TAKING, "").replace(/·\s*todo:?\s*/u, "· ")
    open.set(about[0] ?? message.id, { to: message.to, said, at: message.ts })
  }
  const rank = (due: number): number => (due < now ? now - due + 1e15 : Number.isNaN(due) ? 1e14 : due - now)
  return [...open.values()]
    .map((promise) => ({ ...promise, due: dueOf(promise.said, new Date(promise.at)) }))
    .toSorted((a, b) => rank(a.due) - rank(b.due))
    .map(({ due, to, said }) => clip(`${due < now ? "past: " : ""}to ${to}, ${said}`, PROMISE_ROW))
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
