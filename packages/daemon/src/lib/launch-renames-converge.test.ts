/**
 * @failure A Wire rename was stored twice: on the session row and in `launch_renames`, keyed by launch. The two could
 *   disagree, and a reconnect read the second copy (#43635). The second store is dropped, and its rows fold into the
 *   session rows once. A saved label that cannot be applied must be named, never silently lost or rolled back.
 * @level l1 — a real database file and the migration's own fold function.
 * @consumer openDatabase's migration 57 (launch-renames-converge).
 * @testonly none
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { convergeLaunchRenames, openDatabase } from "./database.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function databaseWithSavedRenames() {
  const dir = mkdtempSync(join(tmpdir(), "tribe-converge-"))
  dirs.push(dir)
  const db = openDatabase(join(dir, "tribe.db"))
  db.run(`CREATE TABLE launch_renames (
    launch_id TEXT NOT NULL, launch_parent_pid INTEGER NOT NULL, name TEXT NOT NULL, renamed_at INTEGER NOT NULL,
    PRIMARY KEY (launch_id, launch_parent_pid))`)
  const session = db.prepare(
    "INSERT INTO sessions (id, name, role, pid, started_at, updated_at, launch_id, launch_parent_pid) VALUES (?, ?, 'member', 0, 1, 1, ?, ?)",
  )
  const saved = db.prepare("INSERT INTO launch_renames VALUES (?, ?, ?, 1)")
  // applied: the row still carries the spawn label and nobody else holds the saved one
  session.run("s-applied", "@chief/next", "launch-a", 10)
  saved.run("launch-a", 10, "@chief")
  // kept: another row holds the saved label
  session.run("s-kept", "@dev/3", "launch-b", 11)
  session.run("s-holder", "@dev/4", "launch-c", 12)
  saved.run("launch-b", 11, "@dev/4")
  // already one label: nothing to say
  session.run("s-same", "@dev/5", "launch-d", 13)
  saved.run("launch-d", 13, "@dev/5")
  // no row for the launch any more
  saved.run("launch-gone", 14, "@dev/6")
  return db
}

describe("launch_renames converge (#43635)", () => {
  it("folds each saved label into its launch's row, names every one it cannot apply, and drops the table", () => {
    const db = databaseWithSavedRenames()
    const lines = convergeLaunchRenames(db)

    expect(db.prepare("SELECT id, name FROM sessions ORDER BY id").all()).toEqual([
      { id: "s-applied", name: "@chief" },
      { id: "s-holder", name: "@dev/4" },
      { id: "s-kept", name: "@dev/3" },
      { id: "s-same", name: "@dev/5" },
    ])
    expect(lines).toEqual([
      'launch_renames converge: launch launch-a parent 10 session s-applied "@chief/next" -> saved "@chief"',
      'launch_renames converge: kept "@dev/3" for launch launch-b parent 11, dropped saved "@dev/4": session s-holder holds that name',
      'launch_renames converge: dropped "@dev/6" for launch launch-gone parent 14: no session row holds that launch',
      "launch_renames converge: folded 4 saved renames and dropped the table",
    ])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'launch_renames'").get()).toBeNull()
  })

  it("is safe to run twice: the second run changes nothing and says so once", () => {
    const db = databaseWithSavedRenames()
    convergeLaunchRenames(db)
    const before = db.prepare("SELECT id, name FROM sessions ORDER BY id").all()
    expect(convergeLaunchRenames(db)).toEqual(["launch_renames converge: table already gone, nothing to fold"])
    expect(db.prepare("SELECT id, name FROM sessions ORDER BY id").all()).toEqual(before)
  })

  it("upgrades a legacy store that never had launch_renames without a console warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-converge-"))
    dirs.push(dir)
    const path = join(dir, "tribe.db")
    const legacy = openDatabase(path)
    const current = legacy.prepare("SELECT value FROM _schema_meta WHERE key = 'version'").get()
    legacy.run("UPDATE _schema_meta SET value = '56' WHERE key = 'version'")
    legacy.close()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const upgraded = openDatabase(path)
      expect(warn).not.toHaveBeenCalled()
      expect(upgraded.prepare("SELECT value FROM _schema_meta WHERE key = 'version'").get()).toEqual(current)
      upgraded.close()
    } finally {
      warn.mockRestore()
    }
  })

  it("drops an empty table silently: a fresh store folding nothing has nothing to report", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-converge-"))
    dirs.push(dir)
    const db = openDatabase(join(dir, "tribe.db"))
    db.run(`CREATE TABLE launch_renames (
    launch_id TEXT NOT NULL, launch_parent_pid INTEGER NOT NULL, name TEXT NOT NULL, renamed_at INTEGER NOT NULL,
    PRIMARY KEY (launch_id, launch_parent_pid))`)
    expect(convergeLaunchRenames(db)).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'launch_renames'").get()).toBeNull()
  })

  it("leaves a freshly migrated database with no launch_renames table", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-converge-"))
    dirs.push(dir)
    const db = openDatabase(join(dir, "tribe.db"))
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'launch_renames'").get()).toBeNull()
  })
})
