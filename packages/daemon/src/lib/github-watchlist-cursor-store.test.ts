/**
 * @failure the watchlist cursor store creates machine-local state (a state dir, a flock and an empty
 *   cursor file) merely because a daemon started: when a test starts a real daemon, the test-home
 *   guard reports `~/.local/share/tribe/github-watchlist-cursor.json` as a home leak (#25231).
 * @level l1 — temp dirs only; no daemon and no network.
 * @consumer githubPlugin start/stop; openGitHubWatchlistCursorStore.
 * @testonly none
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { openGitHubWatchlistCursorStore } from "./github-watchlist-cursor-store.ts"

let dir = ""

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tribe-watchlist-cursor-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("github watchlist cursor store", () => {
  it("opens a missing store without creating the state dir, a lock or a file", () => {
    const stateDir = join(dir, "absent")
    const store = openGitHubWatchlistCursorStore({ stateDir })
    expect(store.state.items).toEqual({})
    expect(existsSync(stateDir)).toBe(false)
  })

  it("does not write an empty state that was never stored", () => {
    const stateDir = join(dir, "absent")
    const store = openGitHubWatchlistCursorStore({ stateDir })
    store.save({ items: {} })
    expect(existsSync(stateDir)).toBe(false)
  })

  it("persists a rate-limit pause with no item cursors and reopens it (#44339)", () => {
    const stateDir = join(dir, "paused")
    const store = openGitHubWatchlistCursorStore({ stateDir })
    store.save({ items: {}, rateLimitPausedUntilMs: 1_900_000_000_000 })
    expect(existsSync(join(stateDir, "github-watchlist-cursor.json"))).toBe(true)
    const reopened = openGitHubWatchlistCursorStore({ stateDir })
    expect(reopened.state.rateLimitPausedUntilMs).toBe(1_900_000_000_000)
    expect(reopened.state.items).toEqual({})
  })

  it("refuses a negative rate-limit pause loudly (#44339)", () => {
    const stateDir = join(dir, "bad-pause")
    const store = openGitHubWatchlistCursorStore({ stateDir })
    expect(() => store.save({ items: {}, rateLimitPausedUntilMs: -1 })).toThrow(/rateLimitPausedUntilMs/)
  })

  it("writes a non-empty state and creates the state dir", () => {
    const stateDir = join(dir, "nested")
    const store = openGitHubWatchlistCursorStore({ stateDir })
    store.save({
      items: {
        "repo#1": {
          state: "open",
          merged: false,
          closedAt: null,
          lastCommentId: 0,
          lastReviewId: 0,
          lastReviewCommentId: 0,
          lastPollAt: "2026-12-11T20:00:00.000Z",
        },
      },
    })
    expect(existsSync(join(stateDir, "github-watchlist-cursor.json"))).toBe(true)
  })
})
