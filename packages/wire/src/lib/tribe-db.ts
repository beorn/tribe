/**
 * The ONE read-only tribe.db path resolver (X11). Tools that only read the journal — never the daemon or
 * `tribe send` — import this instead of re-deriving `TRIBE_DB > XDG_DATA_HOME > ~/.local/share/tribe/tribe.db`
 * each time, so a location change lands in one place. It creates nothing and migrates nothing; a reader that
 * finds no file there reports that, never a new empty journal.
 */
import { join } from "node:path"
import { homedir } from "node:os"

export function resolveTribeDbPathReadonly(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TRIBE_DB !== undefined && env.TRIBE_DB !== "") return env.TRIBE_DB
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir()
  const xdgData = env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== "" ? env.XDG_DATA_HOME : join(home, ".local", "share")
  return join(xdgData, "tribe", "tribe.db")
}
