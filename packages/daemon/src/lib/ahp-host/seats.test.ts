/**
 * @failure #44360: a seat file that is missing or malformed is read as an empty seat list, or presence changes who is a seat instead of only who is awake.
 * @level l1
 * @consumer the ahp-host seat roster (seats.ts) behind session mapping and the agents read.
 * @testonly none
 *
 * #44360 lane 2: the seat file is the seat list, presence only sets wake, and a missing or bad file is said by name.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import { loadSeatRoster, parseSeatFile, SEAT_FILE_NAME } from "./seats.ts"

const dirs: string[] = []
function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tribe-ahp-seats-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  // A test that fails mid-way leaves its roster's interval behind; clear it before the real timers come back.
  vi.clearAllTimers()
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const file = (seats: { seat: string; memberId: string }[]) => JSON.stringify({ v: 1, workspaceId: "ws_hh", seats })

describe("parseSeatFile", () => {
  test("reads seats and their member ids", () => {
    expect(parseSeatFile(file([{ seat: "@dev/7", memberId: "mem_7" }]))).toEqual({
      ok: true,
      file: { v: 1, workspaceId: "ws_hh", seats: [{ seat: "@dev/7", memberId: "mem_7" }] },
    })
  })

  test.each([
    ["not JSON", "{", /not JSON/],
    ["a wrong version", JSON.stringify({ v: 2, workspaceId: "ws", seats: [] }), /v must be 1/],
    ["no workspace", JSON.stringify({ v: 1, seats: [] }), /workspaceId/],
    ["an unknown key", JSON.stringify({ v: 1, workspaceId: "ws", seats: [], extra: 1 }), /unknown keys: extra/],
    [
      "a seat twice",
      file([
        { seat: "@dev/7", memberId: "a" },
        { seat: "@dev/7", memberId: "b" },
      ]),
      /seat @dev\/7 is listed twice/,
    ],
    [
      "a member twice",
      file([
        { seat: "@dev/7", memberId: "a" },
        { seat: "@dev/8", memberId: "a" },
      ]),
      /member a is listed twice/,
    ],
    ["an empty member id", file([{ seat: "@dev/7", memberId: "" }]), /seats\[0\]\.memberId/],
    ["a padded seat name", file([{ seat: " @dev/7", memberId: "a" }]), /seats\[0\]\.seat/],
  ])("refuses %s by name", (_label, text, why) => {
    const read = parseSeatFile(text)
    expect(read.ok).toBe(false)
    if (!read.ok) {
      expect(read.code).toBe("SEAT_FILE_INVALID")
      expect(read.message).toMatch(why)
    }
  })
})

describe("loadSeatRoster", () => {
  test("a file that never read well in this run serves no seats and says unreadable, not missing", () => {
    const dir = stateDir()
    writeFileSync(join(dir, SEAT_FILE_NAME), JSON.stringify({ v: 1, seats: [] }))
    const roster = loadSeatRoster({ stateDir: dir, presence: () => [], log: () => {} })
    expect(roster.seats()).toEqual([])
    expect(roster.reading()).toMatchObject({
      state: "unreadable",
      keptLast: false,
      detail: expect.stringContaining("workspaceId"),
    })
    roster.close()
  })

  test("a missing file is no seats, said once by name", () => {
    const log = vi.fn()
    const roster = loadSeatRoster({ stateDir: stateDir(), presence: () => [], log })
    expect(roster.seats()).toEqual([])
    expect(roster.workspaceId()).toBeUndefined()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(
      "seat-file-refused",
      expect.stringMatching(/^SEAT_FILE_MISSING: no seat file at .*ahp-seats\.json$/),
    )
    roster.close()
  })

  test("the file lists the seats; a connected session that is not in the file never becomes a seat", () => {
    const dir = stateDir()
    writeFileSync(
      join(dir, SEAT_FILE_NAME),
      file([
        { seat: "@dev/7", memberId: "mem_7" },
        { seat: "@dev/8", memberId: "mem_8" },
      ]),
    )
    const roster = loadSeatRoster({ stateDir: dir, presence: () => ["@dev/7", "@chief", "@dev/9"], log: () => {} })
    expect(roster.seats()).toEqual([
      { seat: "@dev/7", memberId: "mem_7", nativeAgentId: "@dev/7" },
      { seat: "@dev/8", memberId: "mem_8", nativeAgentId: "@dev/8" },
    ])
    expect(roster.byMember("mem_8")?.seat).toBe("@dev/8")
    expect(roster.bySeat("@chief")).toBeUndefined()
    expect(roster.workspaceId()).toBe("ws_hh")
    roster.close()
  })

  test("connected is awake, not connected is unwakable, and a link that is down makes every seat unwakable", () => {
    const dir = stateDir()
    writeFileSync(
      join(dir, SEAT_FILE_NAME),
      file([
        { seat: "@dev/7", memberId: "mem_7" },
        { seat: "@dev/8", memberId: "mem_8" },
      ]),
    )
    const roster = loadSeatRoster({ stateDir: dir, presence: () => ["@dev/7"], log: () => {} })
    const [seven, eight] = roster.seats()
    expect(roster.wakeOf(seven!, true)).toBe("awake")
    expect(roster.wakeOf(eight!, true)).toBe("unwakable")
    expect(roster.wakeOf(seven!, false)).toBe("unwakable")
    roster.close()
  })

  test("onChange fires on a file edit and on a seat connecting, never on an unlisted session", () => {
    vi.useFakeTimers()
    const dir = stateDir()
    const path = join(dir, SEAT_FILE_NAME)
    writeFileSync(path, file([{ seat: "@dev/7", memberId: "mem_7" }]))
    let present: string[] = []
    const log = vi.fn()
    const roster = loadSeatRoster({ stateDir: dir, presence: () => present, log, pollMs: 100 })
    const changed = vi.fn()
    roster.onChange(changed)

    present = ["@chief"]
    vi.advanceTimersByTime(100)
    expect(changed).not.toHaveBeenCalled()

    present = ["@chief", "@dev/7"]
    vi.advanceTimersByTime(100)
    expect(changed).toHaveBeenCalledTimes(1)

    writeFileSync(
      path,
      file([
        { seat: "@dev/7", memberId: "mem_7" },
        { seat: "@dev/8", memberId: "mem_8" },
      ]),
    )
    vi.advanceTimersByTime(100)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(roster.seats().map((seat) => seat.seat)).toEqual(["@dev/7", "@dev/8"])
    expect(log).toHaveBeenLastCalledWith("seat-file-read", expect.stringContaining("read 2 seat(s) for ws_hh"))

    // F1: a typo keeps the last good roster from this run, says so, and changes nothing the Gateway sees.
    writeFileSync(path, "{ broken")
    vi.advanceTimersByTime(100)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(roster.seats().map((seat) => seat.seat)).toEqual(["@dev/7", "@dev/8"])
    expect(roster.reading()).toMatchObject({ state: "unreadable", keptLast: true })
    expect(log).toHaveBeenLastCalledWith(
      "seat-file-refused",
      expect.stringMatching(/^SEAT_FILE_INVALID: .*not JSON.*keeping the last good 2 seat\(s\)$/),
    )

    // A removed file is no seats, which is a change.
    rmSync(path)
    vi.advanceTimersByTime(100)
    expect(changed).toHaveBeenCalledTimes(3)
    expect(roster.seats()).toEqual([])
    expect(roster.reading()).toMatchObject({ state: "missing", keptLast: false })
    roster.close()
  })

  // #44360 P1 (@cto): the poll runs from a timer outside any caught chain, and the daemon has no uncaughtException
  // handler, so one throw there would end the message bus for every seat.
  test("a listener or presence that throws inside the poll is said AHP_SEATS_POLL_FAILED, and the poll goes on", () => {
    vi.useFakeTimers()
    const dir = stateDir()
    writeFileSync(join(dir, SEAT_FILE_NAME), file([{ seat: "@dev/7", memberId: "mem_7" }]))
    let present: string[] = []
    let presenceFails = false
    const log = vi.fn()
    const roster = loadSeatRoster({
      stateDir: dir,
      presence: () => {
        if (presenceFails) throw new Error("presence store closed")
        return present
      },
      log,
      pollMs: 100,
    })
    roster.onChange(() => {
      throw new Error("listener on fire")
    })
    const good = vi.fn()
    roster.onChange(good)

    present = ["@dev/7"]
    vi.advanceTimersByTime(100)
    expect(good).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenLastCalledWith(
      "seat-poll-failed",
      "AHP_SEATS_POLL_FAILED: a roster listener threw: listener on fire",
    )

    presenceFails = true
    vi.advanceTimersByTime(100)
    expect(log).toHaveBeenLastCalledWith(
      "seat-poll-failed",
      "AHP_SEATS_POLL_FAILED: the seat poll failed: presence store closed",
    )

    // The poll is still running: the next change reaches the good listener.
    presenceFails = false
    present = []
    vi.advanceTimersByTime(100)
    expect(good).toHaveBeenCalledTimes(2)
    roster.close()
  })
})
