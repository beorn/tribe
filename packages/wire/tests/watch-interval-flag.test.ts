/**
 * @failure `tribe watch add` had no way to set a per-item poll cadence: the field the poller now reads
 *          (`pollIntervalMs`, #7ca594e8) could only be hand-edited into github-watchlist.json, and an
 *          owner re-running `watch add` had no way to clear it. The flag must parse durations, keep an
 *          existing cadence when it is omitted, and refuse a cadence the poller would refuse.
 * @level l1 — pure parser plus the same flock + atomic file the CLI writes, in a temp dir.
 * @consumer `tribe watch add --interval`; addGitHubWatchEntry callers.
 * @testonly none
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  addGitHubWatchEntry,
  formatWatchInterval,
  parseWatchIntervalDuration,
  readGitHubWatchlist,
} from "../src/lib/github-watchlist.ts"

let dir = ""

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tribe-watch-interval-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const target = "ahpio/ahpd#287"

describe("tribe watch add --interval", () => {
  it("parses durations, plain milliseconds, and the clear words", () => {
    expect(parseWatchIntervalDuration("24h")).toBe(86_400_000)
    expect(parseWatchIntervalDuration("1d")).toBe(86_400_000)
    expect(parseWatchIntervalDuration("90m")).toBe(5_400_000)
    expect(parseWatchIntervalDuration("60000")).toBe(60_000)
    expect(parseWatchIntervalDuration(" 1d ")).toBe(86_400_000)
    expect(parseWatchIntervalDuration("off")).toBeNull()
    expect(parseWatchIntervalDuration("none")).toBeNull()
    expect(parseWatchIntervalDuration("never")).toBeNull()
  })

  it("refuses a duration the poller would refuse", () => {
    expect(() => parseWatchIntervalDuration("30s")).toThrow(/--interval/u)
    expect(() => parseWatchIntervalDuration("0")).toThrow(/--interval/u)
    expect(() => parseWatchIntervalDuration("1.5h")).toThrow(/--interval/u)
    expect(() => parseWatchIntervalDuration("soon")).toThrow(/--interval/u)
  })

  it("sets a cadence, keeps it when a later add omits the flag, and clears it with off", () => {
    const path = join(dir, "github-watchlist.json")
    const added = addGitHubWatchEntry(path, {
      target,
      owner: "@chief/chat",
      pollIntervalMs: parseWatchIntervalDuration("1d") ?? undefined,
    })
    expect(added.entry.pollIntervalMs).toBe(86_400_000)

    const kept = addGitHubWatchEntry(path, { target, owner: "@chief/chat" })
    expect(kept.action).toBe("updated")
    expect(kept.entry.pollIntervalMs).toBe(86_400_000)

    const cleared = addGitHubWatchEntry(path, { target, owner: "@chief/chat", pollIntervalMs: null })
    expect(cleared.entry).not.toHaveProperty("pollIntervalMs")
    expect(readGitHubWatchlist(path).entries[0]?.pollIntervalMs).toBeUndefined()
  })

  it("refuses a cadence below one minute at the entry writer too", () => {
    const path = join(dir, "github-watchlist.json")
    expect(() => addGitHubWatchEntry(path, { target, owner: "@chief/chat", pollIntervalMs: 30_000 })).toThrow(
      /pollIntervalMs/u,
    )
    expect(readGitHubWatchlist(path).entries).toEqual([])
  })

  it("renders a cadence back the way the flag accepts it", () => {
    expect(formatWatchInterval(86_400_000)).toBe("1d")
    expect(formatWatchInterval(5_400_000)).toBe("90m")
    expect(formatWatchInterval(60_000)).toBe("1m")
    expect(formatWatchInterval(61_000)).toBe("61s")
  })
})
