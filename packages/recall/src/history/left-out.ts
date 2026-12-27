import type { Database } from "bun:sqlite"
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs"
import * as path from "node:path"
import { getIndexMeta, setIndexMeta } from "./db"
import type { ProfileRoots } from "./profile-roots.ts"
import type { LeftOut } from "./recall-shared.ts"

const KEPT_AS = "left_out"
const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/
const HOLDS_NO_CONVERSATION = /^(?:\..+|node_modules|cache|plugins|skills|worktrees|pnpm|tmp)$/
const DIFFERS_PER_CONVERSATION = /^\d{4}$|^[-%]|[0-9a-f]{8}-[0-9a-f]{4}-/
// Muse keeps a run per reminder below the conversation it watches: a copy of that conversation, written by no one.
const REMINDER_RUN = '"prompt":"You are a reminder observer for the main agent'
const NEWER_CODEX_CALLS =
  "what newer Codex agents ran, changed and sent (calls of type custom_tool_call); of them only what they said is searched"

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

/** Counts, under each program's folder, the conversations changed since `since` that the index doesn't hold. */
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
  const ids = (db.prepare("SELECT id FROM sessions").all() as { id: string }[]).map(({ id }) => id)
  const accountedFor = new Set([...ids.map((id) => id.slice(id.indexOf(":") + 1)), ...tooOld])
  const missing = new Map<string, { folder: string; onPurpose: boolean }>()
  const unreadable = new Map(
    failures.map(({ provider, reason }) => [provider === "*" ? "all programs" : provider, reason]),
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
      const label = differs ? folder : `${folder}/${holdsAccounts ? "*" : entry.name}`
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
        if (id === undefined || accountedFor.has(id) || missing.get(id)?.onPurpose === false) return
        const file = statSync(at, { throwIfNoEntry: false })
        if (file === undefined || file.mtimeMs < since || Math.floor(file.birthtimeMs) > begun) return
        if (isReminderRun(at)) return
        missing.set(id, { folder, onPurpose: ignored(at) })
      })
    }
  }
  for (const { provider, root, holdsAccounts } of places) look(root, provider, false, holdsAccounts)

  const found = new Map<string, number>()
  for (const { folder, onPurpose } of missing.values()) if (!onPurpose) found.set(folder, (found.get(folder) ?? 0) + 1)
  const programs = new Set(ids.flatMap((id) => /^[a-z]+(?=:)/.exec(id) ?? []))
  const named = new Set([...places, ...failures].map(({ provider }) => provider))
  const folders = [...found].map(([folder, conversations]) => ({ folder, conversations }))
  const conversations = folders.reduce((sum, one) => sum + one.conversations, 0)
  const leftOut: LeftOut = {
    conversations,
    folders: folders.toSorted((a, b) => b.conversations - a.conversations),
    onPurpose: missing.size - conversations,
    uncounted: named.has("*") ? [] : [...programs].filter((program) => !named.has(program)),
    unreadable: [...unreadable].map(([folder, reason]) => ({ folder, reason })),
  }
  setIndexMeta(db, KEPT_AS, JSON.stringify(leftOut))
  return leftOut
}

/** What the last run left out and this question misses, as a field for a verdict; no field when nothing is missing. */
export function leftOutOf(db: Database, missedByTheQuestion: string[] = []): { leftOut?: LeftOut } {
  const holdsCodex = db.prepare("SELECT 1 FROM sessions WHERE id LIKE 'codex:%' LIMIT 1").get() !== null
  const partsNotRead = [...(holdsCodex ? [NEWER_CODEX_CALLS] : []), ...missedByTheQuestion]
  const leftOut: LeftOut = {
    conversations: 0,
    folders: [],
    onPurpose: 0,
    uncounted: [],
    unreadable: [],
    ...(JSON.parse(getIndexMeta(db, KEPT_AS) ?? "{}") as Partial<LeftOut>),
    ...(partsNotRead.length === 0 ? {} : { partsNotRead }),
  }
  return leftOut.conversations === 0 && leftOut.unreadable.length === 0 && partsNotRead.length === 0 ? {} : { leftOut }
}

/** The lines that name what was left out, with the `most` biggest folders by name. */
export function leftOutLines(
  { conversations, folders, onPurpose, uncounted, unreadable, partsNotRead = [] }: LeftOut,
  most = folders.length,
): string[] {
  const named = folders.slice(0, most).map((one) => `${one.folder} ${one.conversations}`)
  if (folders.length > most) named.push(`${folders.length - most} more folders`)
  return [
    ...(conversations === 0
      ? []
      : [`left out: ${conversations} conversations that aren't in this index: ${named.join(", ")}`]),
    ...unreadable.map(({ folder, reason }) => `left out: ${folder}, not read (${reason})`),
    ...partsNotRead.map((part) => `left out: ${part}`),
    ...(onPurpose === 0 ? [] : [`left out on purpose, by .recall-ignore: ${onPurpose}`]),
    ...uncounted.map((program) => `not counted: ${program}, ag names no folder for it`),
  ]
}
