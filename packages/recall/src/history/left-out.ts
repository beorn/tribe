import type { Database } from "bun:sqlite"
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs"
import * as path from "node:path"
import { getIndexMeta, setIndexMeta } from "./db"
import type { ProfileRoots } from "./profile-roots.ts"
import type { LeftOut } from "./recall-shared.ts"
import { OUTPUT_FOR_DAYS, OUTPUT_FOR_MS, WHOLE_FOR_DAYS, WHOLE_FOR_MS } from "./said.ts"

const KEPT_AS = "left_out"
const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/
const HOLDS_NO_CONVERSATION = /^(?:\..+|node_modules|cache|plugins|skills|worktrees|pnpm|tmp)$/
const DIFFERS_PER_CONVERSATION = /^\d{4}$|^[-%]|[0-9a-f]{8}-[0-9a-f]{4}-/
// Muse keeps a run per reminder below the conversation it watches: a copy of that conversation, written by no one.
const REMINDER_RUN = '"prompt":"You are a reminder observer for the main agent'
const ALL_PROGRAMS = "all programs"
const NEWER_CODEX_CALLS =
  "what newer Codex agents ran, changed and sent (calls of type custom_tool_call); of them only what they said is searched"
const ANSWERS_TO_CLAUDE = "what tools answered Claude agents, printed errors too; only --grep searches that"
const OUTPUT_OF_QUIET_ONES = `what commands of Codex agents printed, in conversations older than ${OUTPUT_FOR_DAYS} days`
const REST_OF_OLD_ONES = `commands and output of conversations older than ${WHOLE_FOR_DAYS} days; of them only what was said is searched`

function isReminderRun(file: string): boolean {
  if (path.basename(path.resolve(file, "../..")) !== "subagent") return false
  const beginning = Buffer.alloc(8_192)
  const opened = openSync(file, "r")
  try {
    return beginning.toString("utf8", 0, readSync(opened, beginning, 0, beginning.length, 0)).includes(REMINDER_RUN)
  } finally {
    closeSync(opened)
  }
}

/**
 * Counts, under each program's folder, the conversations on disk that the index doesn't hold; as `older` those whose
 * last change lies before `since`, or that are `tooOld` by their last word.
 */
export function recordLeftOut(
  db: Database,
  places: { provider: string; root: string; holdsAccounts: boolean }[],
  {
    since = 0,
    begun,
    failures,
    tooOld,
    ignored,
  }: {
    since: number | undefined
    begun: number
    failures: ProfileRoots["failures"]
    tooOld: readonly string[]
    ignored: (file: string) => boolean
  },
): LeftOut {
  const newestFirst = db.prepare("SELECT id, created_at AS first FROM sessions ORDER BY first DESC").all() as {
    id: string
    first: number
  }[]
  const held = new Set(newestFirst.map(({ id }) => id.slice(id.indexOf(":") + 1)))
  // Of several conversations of a program the last one put in stays: its oldest.
  const oldest = new Map(newestFirst.map(({ id, first }) => [/^[a-z]+(?=:)/.exec(id)?.[0] ?? "claude", first]))
  const oldByLastWord = new Set(tooOld)
  const missing = new Map<string, { folder: string; onPurpose: boolean; old: boolean }>()
  const unreadable = new Map(
    failures.map(({ provider, reason }) => [provider === "*" ? ALL_PROGRAMS : provider, reason]),
  )
  const orNameIt = <T>(folder: string, read: () => T): T | undefined => {
    try {
      return read()
    } catch (error) {
      // silent-fallback-allow: a folder that can't be read is named with its reason in the line about what is left out.
      const { code = String(error) } = error as NodeJS.ErrnoException
      if (code !== "ENOENT") unreadable.set(folder, code)
      return undefined
    }
  }
  const roots = places.flatMap(({ root }) => (existsSync(root) ? [realpathSync(root) + path.sep] : []))
  const leadsElsewhere = (link: string): boolean => {
    if (statSync(link, { throwIfNoEntry: false })?.isDirectory() !== true) return false
    const target = realpathSync(link) + path.sep
    return !roots.some((root) => target.startsWith(root))
  }

  const look = (dir: string, folder: string, named: boolean, holdsAccounts = false): void => {
    for (const entry of orNameIt(folder, () => readdirSync(dir, { withFileTypes: true })) ?? []) {
      const at = path.join(dir, entry.name)
      const differs = named || DIFFERS_PER_CONVERSATION.test(entry.name)
      const label = differs ? folder : `${folder}/${holdsAccounts ? "*" : entry.name.replace(/\.\d+$/, ".*")}`
      if (entry.isDirectory()) {
        if (!HOLDS_NO_CONVERSATION.test(entry.name)) look(at, label, differs)
        continue
      }
      orNameIt(label, () => {
        if (entry.isSymbolicLink() && !HOLDS_NO_CONVERSATION.test(entry.name) && leadsElsewhere(at)) {
          unreadable.set(label, "it leads to a folder nobody looks in")
          return
        }
        if (!/\.jsonl(?:\.\w+)?$/.test(entry.name)) return
        const id = (ID.exec(entry.name) ?? ID.exec(path.basename(dir)))?.[0]
        if (id === undefined || held.has(id)) return
        const before = missing.get(id)
        if (before?.onPurpose === false && !before.old) return
        const file = statSync(at, { throwIfNoEntry: false })
        if (file === undefined || Math.floor(file.birthtimeMs) > begun) return
        if (isReminderRun(at)) return
        const old = file.mtimeMs < since || oldByLastWord.has(id)
        missing.set(id, {
          folder,
          onPurpose: ignored(at) && before?.onPurpose !== false,
          old: old && before?.old !== false,
        })
      })
    }
  }
  for (const { provider, root, holdsAccounts } of places) look(root, provider, false, holdsAccounts)

  const byFolder = (wanted: boolean): LeftOut["folders"] => {
    const found = new Map<string, number>()
    for (const { folder, onPurpose, old } of missing.values()) {
      if (!onPurpose && old === wanted) found.set(folder, (found.get(folder) ?? 0) + 1)
    }
    return [...found]
      .map(([folder, conversations]) => ({ folder, conversations }))
      .toSorted((a, b) => b.conversations - a.conversations)
  }
  const named = new Set([...places, ...failures].map(({ provider }) => provider))
  const folders = byFolder(false)
  const leftOut: LeftOut = {
    conversations: sumOf(folders),
    folders,
    older: byFolder(true),
    onPurpose: [...missing.values()].filter(({ onPurpose }) => onPurpose).length,
    uncounted: named.has("*")
      ? []
      : [...oldest.keys()].filter((program) => program !== "claude" && !named.has(program)),
    unreadable: [...unreadable].map(([folder, reason]) => ({ folder, reason })),
    goesBackTo: Object.fromEntries([...oldest].map(([program, first]) => [program, new Date(first).toISOString()])),
  }
  setIndexMeta(db, KEPT_AS, JSON.stringify(leftOut))
  return leftOut
}

function sumOf(folders: LeftOut["folders"]): number {
  return folders.reduce((sum, one) => sum + one.conversations, 0)
}

/**
 * What the last run left out, as a field for a verdict; no field when nothing is missing. What is missing of old
 * conversations only a question hears of whose window reaches back to where the index holds only what was said; a
 * window without `sinceTime` has no limit.
 */
export function leftOutOf(db: Database, asked?: { sinceTime: number | undefined }): { leftOut?: LeftOut } {
  const since = asked === undefined ? Date.now() : (asked.sinceTime ?? 0)
  const asksForOld = since < Date.now() - WHOLE_FOR_MS
  const holdsCodex = db.prepare("SELECT 1 FROM sessions WHERE id LIKE 'codex:%' LIMIT 1").get() !== null
  const holdsClaude = db.prepare("SELECT 1 FROM sessions WHERE id NOT LIKE '%:%' LIMIT 1").get() !== null
  const asksForQuiet = since < Date.now() - OUTPUT_FOR_MS
  const partsNotRead = [
    ...(holdsClaude ? [ANSWERS_TO_CLAUDE] : []),
    ...(holdsCodex ? [NEWER_CODEX_CALLS] : []),
    ...(holdsCodex && asksForQuiet ? [OUTPUT_OF_QUIET_ONES] : []),
    ...(asksForOld ? [REST_OF_OLD_ONES] : []),
  ]
  const { older = [], goesBackTo = {}, ...recorded } = JSON.parse(getIndexMeta(db, KEPT_AS) ?? "{}") as Partial<LeftOut>
  const beganLater = Object.entries(goesBackTo).filter(([, first]) => Date.parse(first) > since)
  const leftOut: LeftOut = {
    conversations: 0,
    folders: [],
    onPurpose: 0,
    uncounted: [],
    unreadable: [],
    ...recorded,
    ...(asksForOld && older.length > 0 ? { older } : {}),
    ...(asksForOld && beganLater.length > 0 ? { goesBackTo: Object.fromEntries(beganLater) } : {}),
    ...(partsNotRead.length === 0 ? {} : { partsNotRead }),
  }
  return leftOut.conversations === 0 && leftOut.unreadable.length === 0 && partsNotRead.length === 0 ? {} : { leftOut }
}

/** The lines that name what was left out, with the `most` biggest folders by name. */
export function leftOutLines(
  { conversations, folders, older = [], onPurpose, uncounted, unreadable, partsNotRead = [], goesBackTo = {} }: LeftOut,
  most = Number.POSITIVE_INFINITY,
): string[] {
  const names = (all: LeftOut["folders"]): string => {
    const named = all.slice(0, most).map((one) => `${one.folder} ${one.conversations}`)
    if (all.length > most) named.push(`${all.length - most} more folders`)
    return named.join(", ")
  }
  const firstDays = Object.entries(goesBackTo).map(
    ([program, first]) => `${program} ${new Date(first).toLocaleDateString("sv-SE")}`,
  )
  const notRead = (all: boolean): string[] =>
    unreadable
      .filter(({ folder }) => (folder === ALL_PROGRAMS) === all)
      .map(({ folder, reason }) => `left out: ${folder}, not read (${reason})`)
  return [
    ...notRead(true),
    ...(conversations === 0
      ? []
      : [`left out: ${conversations} conversations that aren't in this index: ${names(folders)}`]),
    ...(older.length === 0
      ? []
      : [
          `left out: ${sumOf(older)} conversations older than ${WHOLE_FOR_DAYS} days that aren't in this index yet: ${names(older)}`,
        ]),
    ...notRead(false),
    ...partsNotRead.map((part) => `left out: ${part}`),
    ...(firstDays.length === 0 ? [] : [`this index goes back to: ${firstDays.join(", ")}`]),
    ...(onPurpose === 0 ? [] : [`left out on purpose, by .recall-ignore: ${onPurpose}`]),
    ...uncounted.map((program) => `not counted: ${program}, ag names no folder for it`),
  ]
}
