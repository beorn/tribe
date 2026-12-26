import type { Database } from "bun:sqlite"
import { readdirSync, statSync } from "node:fs"
import * as path from "node:path"
import { getIndexMeta, setIndexMeta } from "./db"
import type { ProfileRoots, ProviderRoot } from "./profile-roots.ts"
import type { LeftOut } from "./recall-shared.ts"

const KEPT_AS = "left_out"
const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/
const HOLDS_NO_CONVERSATION = /^(?:\..+|node_modules|cache|plugins|skills|worktrees|pnpm|tmp)$/
const DIFFERS_PER_CONVERSATION = /^\d{4}$|^[-%]|[0-9a-f]{8}-[0-9a-f]{4}-/

/** Counts, under each program's folder, the conversations changed since `since` that the index doesn't hold. */
export function recordLeftOut(
  db: Database,
  {
    roots,
    failures,
  }: { roots: Pick<ProviderRoot, "provider" | "root" | "profiles">[]; failures: ProfileRoots["failures"] },
  { since = 0, begun }: { since: number | undefined; begun: number },
): LeftOut {
  const accountedFor = new Set(
    (db.prepare("SELECT id FROM sessions").all() as { id: string }[]).map(({ id }) => id.slice(id.indexOf(":") + 1)),
  )
  const found = new Map<string, number>()
  const unreadable = new Map(failures.map(({ provider, reason }) => [provider as string, reason]))

  const look = (dir: string, folder: string, named: boolean, accounts?: ReadonlySet<string>): void => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const at = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (HOLDS_NO_CONVERSATION.test(entry.name)) continue
          const differs = named || DIFFERS_PER_CONVERSATION.test(entry.name)
          look(at, differs ? folder : `${folder}/${accounts?.has(entry.name) ? "*" : entry.name}`, differs)
        } else if (/\.jsonl(?:\.\w+)?$/.test(entry.name)) {
          const id = (ID.exec(entry.name) ?? ID.exec(path.basename(dir)))?.[0]
          if (id === undefined || accountedFor.has(id)) continue
          const file = statSync(at, { throwIfNoEntry: false })
          if (file === undefined || file.mtimeMs < since || file.birthtimeMs > begun) continue
          accountedFor.add(id)
          found.set(folder, (found.get(folder) ?? 0) + 1)
        }
      }
    } catch (error) {
      const { code = String(error) } = error as NodeJS.ErrnoException
      if (code !== "ENOENT") unreadable.set(folder, code)
    }
  }
  for (const { provider, root, profiles } of roots)
    look(root, provider, false, new Set(profiles.map(({ dir }) => path.basename(dir))))

  const folders = [...found].map(([folder, conversations]) => ({ folder, conversations }))
  const leftOut: LeftOut = {
    conversations: folders.reduce((sum, one) => sum + one.conversations, 0),
    folders: folders.toSorted((a, b) => b.conversations - a.conversations),
    unreadable: [...unreadable].map(([folder, reason]) => ({ folder, reason })),
  }
  setIndexMeta(db, KEPT_AS, JSON.stringify(leftOut))
  return leftOut
}

/** What the last run left out, as a field for a verdict; no field when it left out nothing. */
export function leftOutOf(db: Database): { leftOut?: LeftOut } {
  const kept = getIndexMeta(db, KEPT_AS)
  const leftOut = kept === undefined ? undefined : (JSON.parse(kept) as LeftOut)
  return leftOut === undefined || leftOutLines(leftOut).length === 0 ? {} : { leftOut }
}

/** The lines that name what was left out, with the `most` biggest folders by name. */
export function leftOutLines({ conversations, folders, unreadable }: LeftOut, most = folders.length): string[] {
  const named = folders.slice(0, most).map((one) => `${one.folder} ${one.conversations}`)
  if (folders.length > most) named.push(`${folders.length - most} more folders`)
  return [
    ...(conversations === 0
      ? []
      : [`left out: ${conversations} conversations that aren't in this index: ${named.join(", ")}`]),
    ...unreadable.map(({ folder, reason }) => `left out: ${folder}, which can't be read (${reason})`),
  ]
}
