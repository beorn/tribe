/**
 * @failure #43526: at SQLite's 2 MiB default page cache, health's journal reads re-read a ~60 MB working set on
 *          every 60 s memo recompute (60.63 MB / 614 ms expiry on a 2.83 GB live copy). @cto 93a33334 ruled the
 *          daemon's connection keep 64 MiB, the measured knee (96 MiB gave no gain); this pins the setting on
 *          every open, because cache_size is per-connection state.
 * @level l1
 * @consumer openDatabase (every daemon and CLI connection)
 * @testonly none: real SQLite files, reopened through the real opener.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { openDatabase } from "./database.ts"

describe("the daemon connection keeps the 64 MiB page cache (#43526, @cto 93a33334)", () => {
  let tmpDir: string
  let path: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-43526-cache-"))
    path = join(tmpDir, "tribe.db")
  })

  afterEach(() => {
    safeRemoveSync(tmpDir, { within: realpathSync(tmpdir()), allowMissing: true })
  })

  const cacheSize = (db: Database) => (db.prepare("PRAGMA cache_size").get() as { cache_size: number }).cache_size

  it("applies -65536 KiB on a fresh database and restates it when the file is reopened", () => {
    const first = openDatabase(path)
    expect(cacheSize(first)).toBe(-65536)
    first.close()

    const reopened = openDatabase(path)
    expect(cacheSize(reopened)).toBe(-65536)
    reopened.close()
  })
})
