/**
 * @failure #42503: the Tribe daemon restarted at 15:07:45 PST on 2026-12-08 and every seat reconnected under its same
 *          session id. upsertSession set started_at = now on that conflict, and started_at is the lower bound of the
 *          acted-since-delivery retirement ($sessionStartedAt). So every pushed row a seat had already acted on came
 *          back as unread, and coordination-watch paged inbox-stale for @dev/4, @dev/fixer and @dev/20 two minutes
 *          later, with a readAgeMs that was the reconnect, not a read.
 * @level l1
 * @consumer acted-after.ts readActedAfterBind (waking lag, attention projection, cursor advance); health-cadence
 *           tracking_since_ms (coordination-watch trackingSinceMs).
 * @testonly none: real SQLite statements from createStatements.
 */
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { readActedAfterBind } from "./acted-after.ts"
import { createStatements, openDatabase, type TribeStatements } from "./database.ts"

const BEFORE_RESTART = Date.parse("2026-12-08T22:30:00Z")
const AFTER_RESTART = Date.parse("2026-12-08T23:10:10Z")

describe("a reconnect of the same launch keeps its session start (#42503)", () => {
  let tmpDir: string
  let db: Database
  let stmts: TribeStatements

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tribe-restart-started-at-"))
    db = openDatabase(join(tmpDir, "tribe.db"))
    stmts = createStatements(db)
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function register(now: number, launch: { id: string | null; parentPid: number | null }) {
    stmts.upsertSession.run({
      $id: "sess-dev4",
      $name: "@dev/4",
      $role: "member",
      $domains: "[]",
      $pid: 4242,
      $cwd: "/hh/dev",
      $project_id: null,
      $claude_session_id: null,
      $claude_session_name: null,
      $identity_token: null,
      $mailbox_authority_hash: null,
      $launch_id: launch.id,
      $launch_parent_pid: launch.parentPid,
      $launch_parent_start_time: null,
      $now: now,
      $delivery: "push",
      $account: null,
      $provider: null,
    })
  }

  const startedAt = () =>
    (db.query("SELECT started_at FROM sessions WHERE id = 'sess-dev4'").get() as { started_at: number }).started_at

  it("the same launch reconnecting after a daemon restart keeps started_at, so rows it acted on stay retired", () => {
    const launch = { id: "0b3d763f-1ae8-4b77-a6b2-b4936aae1379@99", parentPid: 609719 }
    register(BEFORE_RESTART, launch)
    register(AFTER_RESTART, launch)
    expect(startedAt()).toBe(BEFORE_RESTART)
    // The bind every lag and attention reader shares: a row handed at 22:54 is still inside this session.
    expect(readActedAfterBind(db, "@dev/4").$sessionStartedAt).toBe(BEFORE_RESTART)
  })

  it("a new launch, another parent pid, or a launch with no identity starts a new session", () => {
    register(BEFORE_RESTART, { id: "launch-a@99", parentPid: 1 })
    register(AFTER_RESTART, { id: "launch-b@99", parentPid: 1 })
    expect(startedAt()).toBe(AFTER_RESTART)

    register(AFTER_RESTART + 1, { id: "launch-b@99", parentPid: 2 })
    expect(startedAt()).toBe(AFTER_RESTART + 1)

    register(AFTER_RESTART + 2, { id: null, parentPid: null })
    expect(startedAt()).toBe(AFTER_RESTART + 2)
  })
})
