import type { Database } from "bun:sqlite"
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import * as path from "node:path"
import { getIndexMeta, setIndexMeta } from "./db"
import type { ProfileRoots } from "./profile-roots.ts"
import type { LeftOut } from "./recall-shared.ts"

const KEPT_AS = "left_out"
const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/
const HOLDS_NO_CONVERSATION = /^(?:\..+|node_modules|cache|plugins|skills|worktrees|pnpm|tmp)$/
const DIFFERS_PER_CONVERSATION = /^\d{4}$|^[-%]|[0-9a-f]{8}-[0-9a-f]{4}-/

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
  const found = new Map<string, number>()
  let onPurpose = 0
  const unreadable = new Map(
    failures.map(({ provider, reason }) => [provider === "*" ? "all programs" : provider, reason]),
  )
  const roots = places.flatMap(({ root }) => (existsSync(root) ? [realpathSync(root) + path.sep] : []))
  const leadsElsewhere = (link: string): boolean => {
    if (statSync(link, { throwIfNoEntry: false })?.isDirectory() !== true) return false
    const target = realpathSync(link) + path.sep
    return !roots.some((root) => target.startsWith(root))
  }

  const look = (dir: string, folder: string, named: boolean, holdsAccounts = false): void => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const at = path.join(dir, entry.name)
        const differs = named || DIFFERS_PER_CONVERSATION.test(entry.name)
        const label = differs ? folder : `${folder}/${holdsAccounts ? "*" : entry.name}`
        if (entry.isDirectory()) {
          if (!HOLDS_NO_CONVERSATION.test(entry.name)) look(at, label, differs)
        } else if (entry.isSymbolicLink() && !HOLDS_NO_CONVERSATION.test(entry.name) && leadsElsewhere(at)) {
          unreadable.set(label, "it leads to a folder nobody looks in")
        } else if (/\.jsonl(?:\.\w+)?$/.test(entry.name)) {
          const id = (ID.exec(entry.name) ?? ID.exec(path.basename(dir)))?.[0]
          if (id === undefined || accountedFor.has(id)) continue
          const file = statSync(at, { throwIfNoEntry: false })
          if (file === undefined || file.mtimeMs < since || Math.floor(file.birthtimeMs) > begun) continue
          accountedFor.add(id)
          if (ignored(at)) onPurpose++
          else found.set(folder, (found.get(folder) ?? 0) + 1)
        }
      }
    } catch (error) {
      const { code = String(error) } = error as NodeJS.ErrnoException
      if (code !== "ENOENT") unreadable.set(folder, code)
    }
  }
  for (const { provider, root, holdsAccounts } of places) look(root, provider, false, holdsAccounts)

  const programs = new Set(ids.flatMap((id) => /^[a-z]+(?=:)/.exec(id) ?? []))
  const named = new Set([...places, ...failures].map(({ provider }) => provider))
  const folders = [...found].map(([folder, conversations]) => ({ folder, conversations }))
  const leftOut: LeftOut = {
    conversations: folders.reduce((sum, one) => sum + one.conversations, 0),
    folders: folders.toSorted((a, b) => b.conversations - a.conversations),
    onPurpose,
    uncounted: named.has("*") ? [] : [...programs].filter((program) => !named.has(program)),
    unreadable: [...unreadable].map(([folder, reason]) => ({ folder, reason })),
  }
  setIndexMeta(db, KEPT_AS, JSON.stringify(leftOut))
  return leftOut
}

/** What the last run left out, as a field for a verdict; no field when nothing is missing that should be there. */
export function leftOutOf(db: Database): { leftOut?: LeftOut } {
  const kept = getIndexMeta(db, KEPT_AS)
  const leftOut = kept === undefined ? undefined : (JSON.parse(kept) as LeftOut)
  return leftOut === undefined || (leftOut.conversations === 0 && leftOut.unreadable.length === 0) ? {} : { leftOut }
}

/** The lines that name what was left out, with the `most` biggest folders by name. */
export function leftOutLines(
  { conversations, folders, onPurpose, uncounted, unreadable }: LeftOut,
  most = folders.length,
): string[] {
  const named = folders.slice(0, most).map((one) => `${one.folder} ${one.conversations}`)
  if (folders.length > most) named.push(`${folders.length - most} more folders`)
  return [
    ...(conversations === 0
      ? []
      : [`left out: ${conversations} conversations that aren't in this index: ${named.join(", ")}`]),
    ...unreadable.map(({ folder, reason }) => `left out: ${folder}, not read (${reason})`),
    ...(onPurpose === 0 ? [] : [`left out on purpose, by .recall-ignore: ${onPurpose}`]),
    ...uncounted.map((program) => `not counted: ${program}, ag names no folder for it`),
  ]
}
